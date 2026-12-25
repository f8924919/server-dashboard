/**
 * Cron で、使われているイメージの参照をレジストリと照らし、image_checks と manifest_platforms に書く
 * (docs/spec/ingest-api.md の「確認(Cron、毎時)」)。判定そのものは API で読むときに行う(judge.ts)。
 */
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
	type Credentials,
	configDigestOf,
	type Fetcher,
	isIndex,
	RegistryClient,
	RegistryError,
	selectPlatform,
} from "./client";
import { fairOrder, interleave } from "./fair";
import { checkKey, manifestKey } from "./judge";
import { parseRef, type Registry, sameRepoDigests } from "./ref";

/** 1 回の Cron のレジストリへの要求の上限。同じ Cron の GitHub の 1 回(hourly.ts)と合わせて、Workers の無料プランの上限(50)に収める。 */
export const REQUEST_BUDGET = 40;
/** 確かめ直すまでの間隔。毎時の Cron で毎回選ばれるよう、1 時間より短くする。 */
export const RECHECK_MS = 50 * 60 * 1000;
/** 非公開か存在しない参照は、確かめ直す間隔を長くする。 */
export const SLOW_RECHECK_MS = 24 * 60 * 60 * 1000;
/** レジストリに無かった手元の digest を、確かめ直すまでの間隔(一時的な 404 を覚え続けないため)。 */
export const MISSING_RECHECK_MS = 24 * 60 * 60 * 1000;
/** 使われなくなってから消すまで。 */
export const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** 使われている行の seen_at を書き直す間隔。毎時すべての行を書かないため。RETENTION_MS と tags.ts の IN_USE_MS より十分短くする。 */
export const SEEN_REFRESH_MS = 12 * 60 * 60 * 1000;
/** 1 つの参照で、1 回の Cron に調べる手元の digest の数。残りは次の回。 */
export const MAX_LOCAL_PER_REF = 3;

type Local = { server: string; digests: Set<string>; imageId: string };

export type Group = {
	ref: string;
	registry: Registry;
	repo: string;
	tag: string;
	arch: string;
	locals: Local[];
	/** この参照を使っているサーバー。 */
	servers: Set<string>;
};

const repoKey = (g: Group) => `${g.registry}/${g.repo}`;

/** Content-Type か本文の manifests で、index かを見分ける。 */
function looksLikeIndex(r: { mediaType: string; body?: unknown }): boolean {
	return (
		isIndex(r.mediaType) ||
		(typeof r.body === "object" && r.body !== null && "manifests" in r.body)
	);
}

/**
 * 有効なサーバーのコンテナから、(参照, arch)の組と、それぞれの手元の digest を集める。
 * 大きな JSON を JS で読まないよう、D1 の json_each で必要な値だけを取り出す。
 */
export async function gatherGroups(d1: D1Database): Promise<Group[]> {
	const { results } = await d1
		.prepare(
			`SELECT DISTINCT s.server_id AS server, s.arch AS arch,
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
		.all<{
			server: string;
			arch: string;
			image: string;
			image_id: unknown;
			digests: string;
		}>();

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
				servers: new Set(),
			};
			groups.set(key, g);
		}
		g.servers.add(r.server);
		g.locals.push({
			server: r.server,
			digests: local,
			imageId: typeof r.image_id === "string" ? r.image_id : "",
		});
	}
	return [...groups.values()];
}

/** 確かめる時期が来ているか。 */
export function isDue(row: ImageCheck | undefined, now: Date): boolean {
	if (!row?.checkedAt) return true;
	const interval = isSlow(row) ? SLOW_RECHECK_MS : RECHECK_MS;
	return now.getTime() - Date.parse(row.checkedAt) >= interval;
}

const isSlow = (r: ImageCheck | undefined) =>
	r?.error === "unauthorized" || r?.error === "not_found";

/**
 * 1 台の中での順。未確認を先に、次に確かめた時刻の古い順。非公開か存在しない参照は最後に回す
 * (存在しない参照が多くても、同じサーバーのほかの参照の確認を止めないため)。サーバーの間は fairOrder。
 */
function dueOrder(a: ImageCheck | undefined, b: ImageCheck | undefined) {
	const sa = isSlow(a) ? 1 : 0;
	const sb = isSlow(b) ? 1 : 0;
	if (sa !== sb) return sa - sb;
	const ta = a?.checkedAt ?? "";
	const tb = b?.checkedAt ?? "";
	return ta < tb ? -1 : ta > tb ? 1 : 0;
}

/** 1 つの参照の確認に要る、外への要求の最大の数。 */
function maxRequests(client: RegistryClient, g: Group): number {
	const auth =
		(client.knowsChallenge(g.registry) ? 1 : 2) + // 匿名の HEAD と token
		(client.mayRetryLogin(g.registry) ? 1 : 0); // ログインを拒まれた後の匿名の token
	// HEAD、index、手元の digest、config
	return auth + 1 + 1 + MAX_LOCAL_PER_REF + 1;
}

type Outcome = {
	check: Omit<ImageCheck, "ref" | "arch" | "seenAt">;
	manifests: ManifestPlatform[];
};

/** 手元の digest を調べる要があるか。digest で取った中身は変わらないが、「無い」は変わり得る。 */
function needsFetch(m: ManifestPlatform | undefined, nowIso: string): boolean {
	if (!m) return true;
	return (
		m.status === "not_found" &&
		Date.parse(nowIso) - Date.parse(m.fetchedAt) >= MISSING_RECHECK_MS
	);
}

/** 1 つの参照を確かめる。失敗は error の区分として記録し、それまでに分かった値は残す。 */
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
			// Content-Type が無ければ、本文で index かを見分ける。
			const maybeIndex = head.mediaType === "" || isIndex(head.mediaType);
			const idx = maybeIndex
				? await client.manifest(g.registry, g.repo, head.digest, "GET")
				: null;
			if (idx && looksLikeIndex(idx)) {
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

		// 手元の digest の、同じ arch の manifest の digest。まだ調べていないものを先にする。
		// 1 台が架空の digest を大量に送っても、ほかのサーバーの digest を調べられるよう、サーバーごとに 1 つずつ取る。
		const knownOf = (d: string) =>
			known.get(manifestKey(repoKey(g), d, g.arch));
		const pending = interleave(
			[...g.servers].map((id) =>
				unmatched
					.filter((l) => l.server === id)
					.flatMap((l) => [...l.digests])
					.filter((d) => d !== platform && needsFetch(knownOf(d), nowIso))
					.sort((a, b) => Number(!!knownOf(a)) - Number(!!knownOf(b))),
			),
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
				if (looksLikeIndex(r)) {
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

		// 従来の保存方式(image_id が config の digest)で、手元の arch の manifest が一致しないなら、
		// config を取って中身で比べる(manifest の形だけが変わった場合と、手元の digest が消えた場合)。
		const needConfig = unmatched.some(
			(l) =>
				!l.digests.has(platform) &&
				!l.digests.has(l.imageId) &&
				![...l.digests].some((d) => knownOf(d)?.platformDigest === platform),
		);
		if (needConfig && !check.configDigest) {
			const m = await client.manifest(g.registry, g.repo, platform, "GET");
			check.configDigest = configDigestOf(m.body);
		}
		return { check, manifests };
	} catch (e) {
		if (e instanceof RegistryError) return fail(e.kind);
		if (e instanceof BudgetExhausted) throw e;
		// 想定外の例外でも記録を進め、同じ参照が毎回先頭に来てほかを止めないようにする。
		console.error("イメージの確認が失敗した", e);
		return fail("http");
	}
}

/** 1 回の Cron の処理。外への要求は fetcher だけを通す。 */
export async function runImageChecks(
	d1: D1Database,
	fetcher: Fetcher,
	now: Date,
	budget = REQUEST_BUDGET,
	credentials: Partial<Record<Registry, Credentials>> = {},
): Promise<{ checked: number; due: number; used: number }> {
	const nowIso = now.toISOString();
	const groups = await gatherGroups(d1);

	// D1 の 1 回の起動あたりのクエリの数を抑えるため、行ごとではなく json_each で 1 文にまとめる。
	// 使われている行の seen_at を今にし、使われなくなって久しい行を消す。まだ確かめていない参照の行は
	// 作らない(架空の参照を大量に送られたときに、表と書き込みが増えないため)。
	const seenChecks = groups.map((g) => checkKey(g.ref, g.arch));
	const seenManifests = [
		...new Set(
			groups.flatMap((g) =>
				g.locals.flatMap((l) =>
					[...l.digests].map((d) => manifestKey(repoKey(g), d, g.arch)),
				),
			),
		),
	];
	const cutoff = new Date(now.getTime() - RETENTION_MS).toISOString();
	const refreshBefore = new Date(now.getTime() - SEEN_REFRESH_MS).toISOString();
	await d1.batch([
		d1
			.prepare(
				`UPDATE image_checks SET seen_at = ?2
				WHERE seen_at < ?3 AND (ref || char(10) || arch) IN (SELECT value FROM json_each(?1))`,
			)
			.bind(JSON.stringify(seenChecks), nowIso, refreshBefore),
		d1
			.prepare(
				`UPDATE manifest_platforms SET seen_at = ?2
				WHERE seen_at < ?3 AND (repo || char(10) || digest || char(10) || arch) IN (SELECT value FROM json_each(?1))`,
			)
			.bind(JSON.stringify(seenManifests), nowIso, refreshBefore),
		d1.prepare("DELETE FROM image_checks WHERE seen_at < ?1").bind(cutoff),
		d1
			.prepare("DELETE FROM manifest_platforms WHERE seen_at < ?1")
			.bind(cutoff),
	]);

	const db = drizzle(d1);
	const rows = new Map(
		(await db.select().from(imageChecks)).map((r) => [
			checkKey(r.ref, r.arch),
			r,
		]),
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

	const client = new RegistryClient(fetcher, budget, credentials);
	/** 回数制限(429)を返したレジストリには、この回はもう送らない。 */
	const limited = new Set<Registry>();
	const checks: (Outcome["check"] & { ref: string; arch: string })[] = [];
	const newManifests: ManifestPlatform[] = [];
	const order = fairOrder(
		due,
		now,
		() => client.used,
		(g) => limited.has(g.registry),
	);
	for (const g of order) {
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
		if (out.check.error === "rate_limited") limited.add(g.registry);
		checks.push({ ...out.check, ref: g.ref, arch: g.arch });
		newManifests.push(...out.manifests);
	}

	if (checks.length > 0) {
		await d1.batch([
			d1
				.prepare(
					`INSERT INTO image_checks (ref, arch, head_digest, head_at, platform_digest, platform_of, config_digest, checked_at, error, seen_at)
					SELECT json_extract(value, '$.ref'), json_extract(value, '$.arch'),
						json_extract(value, '$.headDigest'), json_extract(value, '$.headAt'),
						json_extract(value, '$.platformDigest'), json_extract(value, '$.platformOf'),
						json_extract(value, '$.configDigest'), json_extract(value, '$.checkedAt'),
						json_extract(value, '$.error'), ?2
					FROM json_each(?1) WHERE true
					ON CONFLICT (ref, arch) DO UPDATE SET
						head_digest = excluded.head_digest, head_at = excluded.head_at,
						platform_digest = excluded.platform_digest, platform_of = excluded.platform_of,
						config_digest = excluded.config_digest, checked_at = excluded.checked_at,
						error = excluded.error`,
				)
				.bind(JSON.stringify(checks), nowIso),
			d1
				.prepare(
					`INSERT INTO manifest_platforms (repo, digest, arch, status, platform_digest, fetched_at, seen_at)
					SELECT json_extract(value, '$.repo'), json_extract(value, '$.digest'), json_extract(value, '$.arch'),
						json_extract(value, '$.status'), json_extract(value, '$.platformDigest'),
						json_extract(value, '$.fetchedAt'), json_extract(value, '$.seenAt')
					FROM json_each(?1) WHERE true
					ON CONFLICT (repo, digest, arch) DO UPDATE SET
						status = excluded.status, platform_digest = excluded.platform_digest,
						fetched_at = excluded.fetched_at`,
				)
				.bind(JSON.stringify(newManifests)),
		]);
	}
	return { checked: checks.length, due: due.length, used: client.used };
}
