import type { z } from "zod";
import { LIMITS, containers as schema } from "./schema";

type Containers = z.infer<typeof schema>;
type Item = Containers["items"][number];

/** エージェントが、イメージの digest を取れなかったコンテナ。 */
const lost = (i: Item) => i.incomplete === true && i.repo_digests.length === 0;

export const needsCarry = (c: Containers | null | undefined): c is Containers =>
	c?.items.some(lost) ?? false;

/**
 * digest を取れなかったコンテナに、同じサーバーの前回の値から、同じイメージ(image_id)の digest を引き継ぐ。
 * イメージ ID が同じなら中身も同じなので、前回の digest で更新を判定できる。引き継がないと、詳細を取れない間、
 * 分かっていた更新が画面から消える(docs/spec/ingest-api.md)。状態や health は引き継がない。
 */
export function carryDigests(
	now: Containers,
	previous: string | null,
): Containers {
	const before = parse(previous);
	if (!before) return now;
	const digests = new Map<string, string[]>();
	const images = new Map<string, string>();
	const key = (i: Item) => JSON.stringify([i.name, i.image_id]);
	for (const i of before.items) {
		if (i.repo_digests.length > 0) digests.set(i.image_id, i.repo_digests);
		images.set(key(i), i.image);
	}
	const items = now.items.map((i) => {
		if (!lost(i)) return i;
		// 一覧の image は、タグが別のイメージに移っていると、イメージ ID になる。作ったときの参照は、前回の値にある。
		const image =
			i.image === i.image_id ? (images.get(key(i)) ?? i.image) : i.image;
		return {
			...i,
			image,
			repo_digests: digests.get(i.image_id) ?? i.repo_digests,
		};
	});
	const merged = { ...now, items } as Containers;
	// 同じ digest を多くのコンテナに写すと、本文の上限を超えて膨らみうる(D1 の 1 行の上限は 2 MB)。
	const bytes = new TextEncoder().encode(JSON.stringify(merged)).byteLength;
	return bytes > LIMITS.maxBodyBytes ? now : merged;
}

function parse(json: string | null): Containers | null {
	if (json === null) return null;
	try {
		const r = schema.safeParse(JSON.parse(json));
		return r.success ? r.data : null;
	} catch {
		return null;
	}
}
