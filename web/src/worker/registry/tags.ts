/**
 * Cron で、版を固定したタグの参照について、レジストリのタグの一覧からより新しい版を探し、
 * image_tags に書く(docs/spec/ingest-api.md の「新しい版のタグ」)。
 */
import { and, gte, isNotNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import {
	type ImageTag,
	imageChecks,
	imageTags,
	type TagCheckError,
} from "../db/schema";
import { gatherGroups } from "./check";
import {
	BudgetExhausted,
	type Credentials,
	type Fetcher,
	RegistryClient,
	RegistryError,
} from "./client";
import { fairOrder } from "./fair";
import { parseRef, type Registry } from "./ref";
import { parseVersionTag, pickNewer } from "./version";

/** 1 回の Cron の、タグの一覧への要求の上限。照合の 40 回、GitHub の 1 回と合わせて 50 以下にする。 */
export const TAG_REQUEST_BUDGET = 8;
/** 1 つの参照で、1 回の Cron に読むページの数。残りは次の回に続きから読む。 */
export const MAX_TAG_PAGES = 3;
/** 1 つの参照の要求の最大の数: 匿名の 1 回、token、ログインを拒まれた後の匿名の token、ページ。 */
const MAX_REQUESTS = 3 + MAX_TAG_PAGES;

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
/** 確かめ直すまでの間隔。毎時の Cron の時刻のずれで 1 回遅れないよう、少し短くする。 */
export const TAG_RECHECK_MS = 23.5 * HOUR;
export const TAG_RETRY_MS = 5.5 * HOUR;
export const TAG_CONTINUE_MS = 50 * MIN;
/** これより前から使われていない参照は調べない。 */
const IN_USE_MS = 24 * HOUR;

export type Target = {
	ref: string;
	registry: Registry;
	repo: string;
	tag: string;
	/** 先頭の v。無ければ空。 */
	prefix: string;
};

function intervalOf(error: TagCheckError | null): number {
	// ghcr.io の 429 には一瞬だけのものがあるので、次の回に続ける。
	if (error === "incomplete" || error === "rate_limited")
		return TAG_CONTINUE_MS;
	if (error === null || error === "unauthorized" || error === "not_found")
		return TAG_RECHECK_MS;
	return TAG_RETRY_MS;
}

export function isTagDue(row: ImageTag | undefined, now: Date): boolean {
	return (
		!row || now.getTime() - Date.parse(row.checkedAt) >= intervalOf(row.error)
	);
}

/** current より新しい 2 つの版(どちらも current と同じ形か null)の、新しい方。 */
function newest(
	a: string | null,
	b: string | null,
	current: string,
): string | null {
	return pickNewer(
		[a, b].filter((t) => t !== null),
		current,
	).newer;
}

/**
 * 1 つの参照のタグの一覧を、前回の続きから読む。失敗しても、それまでに読めた分は残す。
 */
export async function checkTags(
	client: RegistryClient,
	t: Target,
	row: ImageTag | undefined,
	nowIso: string,
): Promise<ImageTag> {
	// docker.io は名前の順、ほか(ghcr.io)は作られた順に返す。
	const byName = t.registry === "docker.io";
	// 名前の順なら、版の形のタグがある範囲(数字、または v と数字で始まるもの)だけを読めば足りる。
	const rangeStart = byName && t.prefix !== "" ? t.prefix : null;
	const rangeEnd = `${t.prefix}:`; // ":" は "9" の次の文字

	const start = row?.cursor ?? null;
	let cursor = start;
	let found: string | null = null;
	let comparable = false;
	let pages = 0;
	let error: TagCheckError | null = "incomplete";
	try {
		while (pages < MAX_TAG_PAGES) {
			const page = await client.tags(t.registry, t.repo, cursor ?? rangeStart);
			pages++;
			const last = page.tags.at(-1);
			if (last === undefined) {
				if (page.more) {
					error = "http"; // 空なのに続きがあるという応答。進めないのでやめる
				} else {
					// 名前の順なら、読み終えた(最後のページがちょうど満杯でも Link が付く)。
					// 作られた順で続きが空なら、目印のタグが消えた。どちらも、次は先頭から読み直す。
					if (cursor === null || byName) error = null;
					cursor = null;
				}
				break;
			}
			const r = pickNewer(page.tags, t.tag);
			comparable ||= r.comparable;
			found = newest(found, r.newer, t.tag);
			// 作られた順では最後の 1 つ前を目印にする。続きが必ず 1 件以上返り、目印が消えたことが分かる。
			const next = byName ? last : (page.tags.at(-2) ?? cursor ?? last);
			if (!page.more || (byName && last >= rangeEnd)) {
				error = null;
				// 名前の順では新しい版が途中に入るので、次は先頭から。1 ページに収まるときも全体を読み直す。
				cursor = byName || (start === null && pages === 1) ? null : next;
				break;
			}
			if (next === cursor) {
				error = "http"; // 同じ位置を返し続ける応答
				break;
			}
			cursor = next;
		}
	} catch (e) {
		if (e instanceof BudgetExhausted) throw e;
		if (e instanceof RegistryError) {
			error = e.kind;
		} else {
			// 想定外の例外でも記録を進め、同じ参照が毎回先頭に来てほかを止めないようにする。
			console.error("タグの一覧の確認が失敗した", e);
			error = "http";
		}
	}

	const whole = start === null && error === null;
	return {
		ref: t.ref,
		newer: whole ? found : newest(row?.newer ?? null, found, t.tag),
		comparable: whole ? comparable : comparable || (row?.comparable ?? false),
		cursor,
		okAt: error === null ? nowIso : (row?.okAt ?? null),
		checkedAt: nowIso,
		error,
	};
}

/** 今はどのサーバーも使っていない参照は、まとめて 1 台分と数える。 */
const NO_SERVER: ReadonlySet<string> = new Set([""]);

/** 参照ごとの、使っているサーバー(arch によらない)。 */
async function serversByRef(d1: D1Database): Promise<Map<string, Set<string>>> {
	const out = new Map<string, Set<string>>();
	for (const g of await gatherGroups(d1)) {
		const s = out.get(g.ref) ?? new Set<string>();
		for (const id of g.servers) s.add(id);
		out.set(g.ref, s);
	}
	return out;
}

/** 調べる参照。レジストリにあることを照合が確かめ、最近まで使われていた、版の形のタグ。 */
async function gatherTargets(d1: D1Database, now: Date): Promise<Target[]> {
	const rows = await drizzle(d1)
		.select({ ref: imageChecks.ref, error: imageChecks.error })
		.from(imageChecks)
		.where(
			and(
				isNotNull(imageChecks.headDigest),
				gte(
					imageChecks.seenAt,
					new Date(now.getTime() - IN_USE_MS).toISOString(),
				),
			),
		);
	const targets = new Map<string, Target>();
	for (const r of rows) {
		if (r.error === "unauthorized" || r.error === "not_found") continue;
		const p = parseRef(r.ref);
		if (!p.ok) continue;
		const v = parseVersionTag(p.tag);
		if (!v) continue;
		targets.set(p.ref, {
			ref: p.ref,
			registry: p.registry,
			repo: p.repo,
			tag: p.tag,
			prefix: v.prefix,
		});
	}
	return [...targets.values()];
}

async function save(d1: D1Database, r: ImageTag): Promise<void> {
	await drizzle(d1)
		.insert(imageTags)
		.values(r)
		.onConflictDoUpdate({ target: imageTags.ref, set: r });
}

/** 1 回の Cron の処理。外への要求は fetcher だけを通す。 */
export async function runTagChecks(
	d1: D1Database,
	fetcher: Fetcher,
	now: Date,
	budget = TAG_REQUEST_BUDGET,
	credentials: Partial<Record<Registry, Credentials>> = {},
): Promise<{ checked: number; due: number; used: number }> {
	const nowIso = now.toISOString();
	await d1
		.prepare(
			"DELETE FROM image_tags WHERE ref NOT IN (SELECT ref FROM image_checks)",
		)
		.run();
	const [targets, stored] = await Promise.all([
		gatherTargets(d1, now),
		drizzle(d1).select().from(imageTags),
	]);
	const rows = new Map(stored.map((r) => [r.ref, r]));
	const checkedAt = (t: Target) => rows.get(t.ref)?.checkedAt ?? "";
	const due = targets
		.filter((t) => isTagDue(rows.get(t.ref), now))
		.sort((a, b) => {
			const x = checkedAt(a);
			const y = checkedAt(b);
			return x < y ? -1 : x > y ? 1 : 0;
		});

	const client = new RegistryClient(fetcher, budget, credentials);
	/** 回数制限(429)を返したレジストリには、この回はもう送らない。 */
	const limited = new Set<Registry>();
	let checked = 0;
	const servers = due.length > 0 ? await serversByRef(d1) : null;
	const order = fairOrder(
		due.map((target) => ({
			target,
			servers: servers?.get(target.ref) ?? NO_SERVER,
		})),
		now,
		() => client.used,
		(x) => limited.has(x.target.registry),
	);
	for (const { target: t } of order) {
		const saved =
			(client.knowsChallenge(t.registry) ? 1 : 0) +
			(client.mayRetryLogin(t.registry) ? 0 : 1);
		if (client.remaining < MAX_REQUESTS - saved) break;
		let r: ImageTag;
		try {
			r = await checkTags(client, t, rows.get(t.ref), nowIso);
		} catch (e) {
			if (e instanceof BudgetExhausted) break;
			throw e;
		}
		if (r.error === "rate_limited") limited.add(t.registry);
		await save(d1, r); // 途中で止められても進むよう、参照ごとに書く
		checked++;
	}

	return { checked: checked, due: due.length, used: client.used };
}
