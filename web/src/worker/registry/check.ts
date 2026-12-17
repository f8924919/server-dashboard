/**
 * Cron で、使われているイメージの参照をレジストリと照らし、image_checks と manifest_platforms に書く
 * (docs/spec/ingest-api.md の「確認(Cron、毎時)」)。判定そのものは API で読むときに行う(judge.ts)。
 */
import { and, asc, eq, lt } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import {
	type CheckError,
	type ImageCheck,
	imageChecks,
	type ManifestPlatform,
	manifestPlatforms,
} from "../db/schema";
import {
	BudgetExhausted,
	configDigestOf,
	type Fetcher,
	isIndex,
	RegistryClient,
	RegistryError,
	selectPlatform,
} from "./client";
import { checkKey, manifestKey } from "./judge";
import { parseRef, type Registry, sameRepoDigests } from "./ref";

/** 1 回の Cron の外への要求の上限。Workers の無料プランの上限(50)に収める。 */
export const REQUEST_BUDGET = 40;
/** 確かめ直すまでの間隔。毎時の Cron で毎回選ばれるよう、1 時間より短くする。 */
export const RECHECK_MS = 50 * 60 * 1000;
/** 非公開か存在しない参照は、確かめ直す間隔を長くする。 */
export const SLOW_RECHECK_MS = 24 * 60 * 60 * 1000;
/** 使われなくなってから消すまで。 */
export const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** 1 つの参照で、1 回の Cron に調べる手元の digest の数。残りは次の回。 */
export const MAX_LOCAL_PER_REF = 3;

type Local = { digests: Set<string>; imageId: string };

export type Group = {
	ref: string;
	registry: Registry;
	repo: string;
	tag: string;
	arch: string;
	locals: Local[];
};

const repoKey = (g: Group) => `${g.registry}/${g.repo}`;

/**
 * 有効なサーバーのコンテナから、(参照, arch)の組と、それぞれの手元の digest を集める。
 * 大きな JSON を JS で読まないよう、D1 の json_each で必要な値だけを取り出す。
 */
export async function gatherGroups(d1: D1Database): Promise<Group[]> {
	const { results } = await d1
		.prepare(
			`SELECT DISTINCT s.arch AS arch,
				json_extract(i.value, '$.image') AS image,
				json_extract(i.value, '$.image_id') AS image_id,
				json_extract(i.value, '$.repo_digests') AS digests
			FROM snapshots s
			JOIN servers v ON v.id = s.server_id AND v.enabled = 1,
			json_each(CASE WHEN json_valid(s.containers) THEN s.containers ELSE '{}' END, '$.items') i
			WHERE s.containers IS NOT NULL
				AND json_type(i.value, '$.image') = 'text'
				AND json_type(i.value, '$.repo_digests') = 'array'
				AND json_array_length(i.value, '$.repo_digests') > 0`,
		)
		.all<{ arch: string; image: string; image_id: unknown; digests: string }>();

	const groups = new Map<string, Group>();
	for (const r of results) {
		const p = parseRef(r.image);
		if (!p.ok) continue;
		let digests: unknown;
		try {
			digests = JSON.parse(r.digests);
		} catch {
			continue;
		}
		if (!Array.isArray(digests)) continue;
		const local = sameRepoDigests(
			digests.filter((d): d is string => typeof d === "string"),
			p.registry,
			p.repo,
		);
		if (local.size === 0) continue;
		const key = checkKey(p.ref, r.arch);
		let g = groups.get(key);
		if (!g) {
			g = {
				ref: p.ref,
				registry: p.registry,
				repo: p.repo,
				tag: p.tag,
				arch: r.arch,
				locals: [],
			};
			groups.set(key, g);
		}
		g.locals.push({
			digests: local,
			imageId: typeof r.image_id === "string" ? r.image_id : "",
		});
	}
	return [...groups.values()];
}

/** 確かめる時期が来ているか。 */
export function isDue(row: ImageCheck | undefined, now: Date): boolean {
	if (!row?.checkedAt) return true;
	const interval =
		row.error === "unauthorized" || row.error === "not_found"
			? SLOW_RECHECK_MS
			: RECHECK_MS;
	return now.getTime() - Date.parse(row.checkedAt) >= interval;
}

/** 未確認を先に、次に確かめた時刻の古い順。 */
function dueOrder(a: ImageCheck | undefined, b: ImageCheck | undefined) {
	const ta = a?.checkedAt ?? "";
	const tb = b?.checkedAt ?? "";
	return ta < tb ? -1 : ta > tb ? 1 : 0;
}

/** 1 つの参照の確認に要る、外への要求の最大の数。 */
function maxRequests(client: RegistryClient, g: Group): number {
	const auth = client.knowsChallenge(g.registry) ? 1 : 2; // 匿名の HEAD と token
	// HEAD、index、手元の digest、config
	return auth + 1 + 1 + MAX_LOCAL_PER_REF + 1;
}

type Outcome = {
	check: Omit<ImageCheck, "ref" | "arch" | "seenAt">;
	manifests: ManifestPlatform[];
};

/** 1 つの参照を確かめる。RegistryError は error の区分として記録し、それまでに分かった値は残す。 */
export async function checkOne(
	client: RegistryClient,
	g: Group,
	row: ImageCheck | undefined,
	known: Map<string, ManifestPlatform>,
	nowIso: string,
): Promise<Outcome> {
	const check: Outcome["check"] = {
		headDigest: row?.headDigest ?? null,
		headAt: row?.headAt ?? null,
		platformDigest: row?.platformDigest ?? null,
		platformOf: row?.platformOf ?? null,
		configDigest: row?.configDigest ?? null,
		checkedAt: nowIso,
		error: null,
	};
	const manifests: ManifestPlatform[] = [];
	const fail = (kind: CheckError): Outcome => {
		check.error = kind;
		return { check, manifests };
	};

	try {
		const head = await client.manifest(g.registry, g.repo, g.tag, "HEAD");
		// タグの digest は必ず書く。arch の値が別の digest のものなら捨てる(B1)。
		check.headDigest = head.digest;
		check.headAt = nowIso;
		if (check.platformOf !== head.digest) {
			check.platformDigest = null;
			check.platformOf = null;
			check.configDigest = null;
		}
		const unmatched = g.locals.filter((l) => !l.digests.has(head.digest));
		if (unmatched.length === 0) return { check, manifests };

		if (check.platformOf !== head.digest) {
			if (isIndex(head.mediaType)) {
				const idx = await client.manifest(
					g.registry,
					g.repo,
					head.digest,
					"GET",
				);
				const sel = selectPlatform(idx.body, g.arch);
				if ("error" in sel) return fail(sel.error);
				check.platformDigest = sel.digest;
			} else {
				check.platformDigest = head.digest;
			}
			check.platformOf = head.digest;
		}
		const platform = check.platformDigest;
		if (!platform) return { check, manifests };

		// 手元の digest の、同じ arch の manifest の digest(digest で取った中身は変わらない)。
		const pending = [
			...new Set(unmatched.flatMap((l) => [...l.digests])),
		].filter(
			(d) => d !== platform && !known.has(manifestKey(repoKey(g), d, g.arch)),
		);
		for (const d of pending.slice(0, MAX_LOCAL_PER_REF)) {
			const m: ManifestPlatform = {
				repo: repoKey(g),
				digest: d,
				arch: g.arch,
				status: "ok",
				platformDigest: null,
				fetchedAt: nowIso,
				seenAt: nowIso,
			};
			try {
				const r = await client.manifest(g.registry, g.repo, d, "GET");
				const indexBody =
					isIndex(r.mediaType) ||
					(typeof r.body === "object" &&
						r.body !== null &&
						"manifests" in r.body);
				if (indexBody) {
					const sel = selectPlatform(r.body, g.arch);
					if ("error" in sel) m.status = sel.error;
					else m.platformDigest = sel.digest;
				} else {
					m.platformDigest = d;
				}
			} catch (e) {
				if (!(e instanceof RegistryError) || e.kind !== "not_found") throw e;
				m.status = "not_found";
			}
			manifests.push(m);
			known.set(manifestKey(m.repo, m.digest, m.arch), m);
		}

		// 手元の digest がどれもレジストリに無く、image_id が config の digest(従来の保存方式)なら、config を取る。
		const needConfig = unmatched.some(
			(l) =>
				!l.digests.has(platform) &&
				!l.digests.has(l.imageId) &&
				[...l.digests].every(
					(d) =>
						known.get(manifestKey(repoKey(g), d, g.arch))?.status ===
						"not_found",
				),
		);
		if (needConfig && !check.configDigest) {
			const m = await client.manifest(g.registry, g.repo, platform, "GET");
			check.configDigest = configDigestOf(m.body);
		}
		return { check, manifests };
	} catch (e) {
		if (e instanceof RegistryError) return fail(e.kind);
		throw e;
	}
}

/** 1 回の Cron の処理。外への要求は fetcher だけを通す。 */
export async function runImageChecks(
	d1: D1Database,
	fetcher: Fetcher,
	now: Date,
	budget = REQUEST_BUDGET,
): Promise<{ checked: number; due: number; used: number }> {
	const db = drizzle(d1);
	const nowIso = now.toISOString();
	const groups = await gatherGroups(d1);

	// 使われている参照と手元の digest の seen_at を今にし、使われなくなって久しい行を消す。
	const writes: Parameters<typeof db.batch>[0][number][] = [];
	for (const g of groups) {
		writes.push(
			db
				.insert(imageChecks)
				.values({ ref: g.ref, arch: g.arch, seenAt: nowIso })
				.onConflictDoUpdate({
					target: [imageChecks.ref, imageChecks.arch],
					set: { seenAt: nowIso },
				}),
		);
		for (const d of new Set(g.locals.flatMap((l) => [...l.digests]))) {
			writes.push(
				db
					.update(manifestPlatforms)
					.set({ seenAt: nowIso })
					.where(
						and(
							eq(manifestPlatforms.repo, repoKey(g)),
							eq(manifestPlatforms.digest, d),
							eq(manifestPlatforms.arch, g.arch),
						),
					),
			);
		}
	}
	const cutoff = new Date(now.getTime() - RETENTION_MS).toISOString();
	writes.push(db.delete(imageChecks).where(lt(imageChecks.seenAt, cutoff)));
	writes.push(
		db.delete(manifestPlatforms).where(lt(manifestPlatforms.seenAt, cutoff)),
	);
	const [first, ...rest] = writes;
	if (first) await db.batch([first, ...rest]);

	const rows = new Map(
		(
			await db.select().from(imageChecks).orderBy(asc(imageChecks.checkedAt))
		).map((r) => [checkKey(r.ref, r.arch), r]),
	);
	const known = new Map(
		(await db.select().from(manifestPlatforms)).map((m) => [
			manifestKey(m.repo, m.digest, m.arch),
			m,
		]),
	);
	const due = groups
		.filter((g) => isDue(rows.get(checkKey(g.ref, g.arch)), now))
		.sort((a, b) =>
			dueOrder(
				rows.get(checkKey(a.ref, a.arch)),
				rows.get(checkKey(b.ref, b.arch)),
			),
		);

	const client = new RegistryClient(fetcher, budget);
	let checked = 0;
	for (const g of due) {
		if (client.remaining < maxRequests(client, g)) break;
		let out: Outcome;
		try {
			out = await checkOne(
				client,
				g,
				rows.get(checkKey(g.ref, g.arch)),
				known,
				nowIso,
			);
		} catch (e) {
			if (e instanceof BudgetExhausted) break;
			throw e;
		}
		const stmts: Parameters<typeof db.batch>[0][number][] = [
			db
				.update(imageChecks)
				.set(out.check)
				.where(and(eq(imageChecks.ref, g.ref), eq(imageChecks.arch, g.arch))),
			...out.manifests.map((m) =>
				db.insert(manifestPlatforms).values(m).onConflictDoNothing(),
			),
		];
		const [s0, ...sr] = stmts;
		if (s0) await db.batch([s0, ...sr]);
		checked++;
	}
	return { checked, due: due.length, used: client.used };
}
