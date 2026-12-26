import type { z } from "zod";
import { LIMITS, containers as schema } from "./schema";

type Containers = z.infer<typeof schema>;
type Item = Containers["items"][number];

/** エージェントが、イメージの digest を取れなかったコンテナ。 */
const lost = (i: Item) => i.incomplete === true && i.repo_digests.length === 0;

export const needsCarry = (c: Containers | null | undefined): c is Containers =>
	c?.items.some(lost) ?? false;

/**
 * 作ったときの参照が、前回と同じか。コンテナの詳細を取れないと(restart_count が無い)、image は一覧の値で、
 * タグが別のイメージに移っていればイメージ ID になる。
 */
const sameRef = (i: Item, previous: Item) =>
	i.image === previous.image ||
	(i.restart_count === undefined && i.image === i.image_id);

/**
 * digest を取れなかったコンテナに、同じサーバーの前回の値の、同じコンテナ(名前、イメージ ID、参照が同じ)から、
 * digest と参照を引き継ぐ。イメージ ID が同じなら中身も同じなので、前回の digest で更新を判定できる。
 * 引き継がないと、詳細を取れない間、分かっていた更新が画面から消える(docs/spec/ingest-api.md)。
 * 状態や health は引き継がない。
 */
export function carryDigests(
	now: Containers,
	previous: string | null,
): Containers {
	const before = parse(previous);
	if (!before) return now;
	const key = (i: Item) => JSON.stringify([i.name, i.image_id]);
	const known = new Map(
		before.items
			.filter((i) => i.repo_digests.length > 0)
			.map((i) => [key(i), i] as const),
	);
	const items = now.items.map((i) => {
		const p = lost(i) ? known.get(key(i)) : undefined;
		return p && sameRef(i, p)
			? { ...i, image: p.image, repo_digests: p.repo_digests }
			: i;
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
