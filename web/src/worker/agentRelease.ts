import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { z } from "zod";
import type { AgentReleaseError, AgentReleaseInfo } from "../shared/api";
import { type AgentRelease, agentRelease } from "./db/schema";
import type { Fetcher } from "./registry/client";

/** エージェントを出しているリポジトリ(パブリック)。フォークで動かしても、ここのリリースと比べる。 */
export const AGENT_REPO = "f8924919/server-dashboard";
export const RELEASES_URL = `https://api.github.com/repos/${AGENT_REPO}/releases?per_page=10`;
/** 成功してから取り直すまでの間隔。失敗の後は次の Cron(1 時間後)で取り直す。 */
export const RECHECK_MS = 6 * 60 * 60 * 1000;
/** この時間より長く成功していなければ、画面に「確認できていない」と出す。 */
export const STALE_MS = 24 * 60 * 60 * 1000;
/** 応答の本文の上限。1 件で十数 KB なので、10 件には十分。 */
export const MAX_BODY_BYTES = 1024 * 1024;
/** 要求の締め切り。応答が止まっても、毎時の Cron の残りを止めないため。 */
export const REQUEST_TIMEOUT_MS = 10_000;
const LOG_BODY_CHARS = 200;
const ROW_ID = 1;

export type Version = readonly [number, number, number];

/** 先頭 0 の無い x.y.z だけを版として読む。それ以外(dev、v0.1.0、01.0.0 など)は null。 */
export function parseVersion(s: string): Version | null {
	const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(s);
	if (!m) return null;
	const v = [Number(m[1]), Number(m[2]), Number(m[3])] as const;
	return v.every(Number.isSafeInteger) ? v : null;
}

export function compareVersions(a: Version, b: Version): number {
	return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** サーバーの版より新しいリリースがあれば、その版。判定できなければ null。 */
export function agentUpdate(
	current: string,
	latest: string | null,
): string | null {
	if (latest === null) return null;
	const c = parseVersion(current);
	const l = parseVersion(latest);
	if (!c || !l) return null;
	return compareVersions(l, c) > 0 ? latest : null;
}

export function releasePageUrl(version: string): string {
	return `https://github.com/${AGENT_REPO}/releases/tag/agent/v${version}`;
}

const TAG = /^agent\/v(.+)$/;

const releaseSchema = z.object({
	tag_name: z.string(),
	draft: z.boolean(),
	prerelease: z.boolean(),
	published_at: z.string().nullable(),
});

/** Release の一覧から、draft と prerelease を除いた agent/vX.Y.Z の最大の版。合わない要素は読み飛ばす。 */
export function pickLatest(
	list: unknown[],
): { version: string; publishedAt: string | null } | null {
	let best: { v: Version; version: string; publishedAt: string | null } | null =
		null;
	for (const item of list) {
		const r = releaseSchema.safeParse(item);
		if (!r.success || r.data.draft || r.data.prerelease) continue;
		const version = TAG.exec(r.data.tag_name)?.[1];
		const v = version === undefined ? null : parseVersion(version);
		if (version === undefined || !v) continue;
		if (!best || compareVersions(v, best.v) > 0) {
			best = { v, version, publishedAt: r.data.published_at };
		}
	}
	return best && { version: best.version, publishedAt: best.publishedAt };
}

class FetchError extends Error {
	constructor(
		readonly kind: AgentReleaseError,
		message: string,
	) {
		super(message);
	}
}

async function readLimited(res: Response): Promise<string> {
	if (!res.body) return "";
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		let chunk: ReadableStreamReadResult<Uint8Array>;
		try {
			chunk = await reader.read();
		} catch (e) {
			throw new FetchError("network", `本文の途中で切れた: ${String(e)}`);
		}
		const { done, value } = chunk;
		if (done) break;
		total += value.byteLength;
		if (total > MAX_BODY_BYTES) {
			await reader.cancel();
			throw new FetchError(
				"too_large",
				`応答が ${MAX_BODY_BYTES} バイトを超える`,
			);
		}
		chunks.push(value);
	}
	const all = new Uint8Array(total);
	let off = 0;
	for (const c of chunks) {
		all.set(c, off);
		off += c.byteLength;
	}
	return new TextDecoder().decode(all);
}

// GitHub のトークンに使われる文字だけ。改行など、ヘッダーに入れられない値を送らない。
const TOKEN_RE = /^[A-Za-z0-9_]{1,255}$/;

/**
 * 任意の Secret GH_RELEASES_TOKEN を読む。空か空白だけなら匿名(null)。
 * 形が不正なら失敗にする。匿名で送ると、回数制限の失敗に見えて原因を取り違えるため。値はログに出さない。
 */
function readToken(raw: string | undefined): string | null {
	const token = (raw ?? "").trim();
	if (token === "") return null;
	if (!TOKEN_RE.test(token)) {
		throw new FetchError("token_invalid", "GH_RELEASES_TOKEN の形が不正");
	}
	return token;
}

/** 失敗の応答をログに出し、読めた本文を返す。 */
async function logFailure(res: Response, auth: boolean): Promise<string> {
	let body = "";
	try {
		body = await readLimited(res);
	} catch {
		// 読めない本文は省く
	}
	console.warn("GitHub の Release の一覧を取れなかった", {
		status: res.status,
		auth,
		body: body.slice(0, LOG_BODY_CHARS).replace(/\p{Cc}+/gu, " "),
		ratelimit_limit: res.headers.get("x-ratelimit-limit"),
		ratelimit_remaining: res.headers.get("x-ratelimit-remaining"),
		ratelimit_reset: res.headers.get("x-ratelimit-reset"),
		retry_after: res.headers.get("retry-after"),
	});
	return body;
}

async function fetchLatest(
	fetcher: Fetcher,
	token: string | null,
): Promise<{ version: string; publishedAt: string | null } | null> {
	let res: Response;
	try {
		res = await fetcher(
			new Request(RELEASES_URL, {
				headers: {
					accept: "application/vnd.github+json",
					"x-github-api-version": "2022-11-28",
					"user-agent": "server-dashboard",
					...(token === null ? {} : { authorization: `Bearer ${token}` }),
				},
				// 転送には従わない。トークンをほかの宛先に送らないためでもある。
				redirect: "manual",
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			}),
		);
	} catch (e) {
		throw new FetchError("network", String(e));
	}
	if (res.status >= 300 && res.status < 400) {
		await res.body?.cancel();
		throw new FetchError("redirect", `HTTP ${res.status}`);
	}
	if (res.status !== 200) {
		const body = await logFailure(res, token !== null);
		// 二次の回数制限には、どちらのヘッダーも無いものがある。本文でも見分け、トークンの拒否と取り違えない。
		const limited =
			res.status === 429 ||
			(res.status === 403 &&
				(res.headers.get("x-ratelimit-remaining") === "0" ||
					res.headers.has("retry-after") ||
					/rate limit/i.test(body)));
		const refused =
			token !== null && (res.status === 401 || res.status === 403);
		throw new FetchError(
			limited ? "rate_limited" : refused ? "auth" : "http",
			`HTTP ${res.status}`,
		);
	}
	const text = await readLimited(res);
	console.log(
		`GitHub の Release の一覧を取れた(auth: ${token !== null}, ratelimit_limit: ${res.headers.get("x-ratelimit-limit")})`,
	);
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new FetchError("invalid", "JSON として読めない");
	}
	if (!Array.isArray(parsed)) throw new FetchError("invalid", "配列でない");
	if (
		parsed.length > 0 &&
		!parsed.some((x) => releaseSchema.safeParse(x).success)
	) {
		throw new FetchError("invalid", "どの要素も Release の形に合わない");
	}
	return pickLatest(parsed);
}

export async function loadAgentRelease(
	d1: D1Database,
): Promise<AgentRelease | null> {
	const [row] = await drizzle(d1)
		.select()
		.from(agentRelease)
		.where(eq(agentRelease.id, ROW_ID))
		.limit(1);
	return row ?? null;
}

/** API で返す形。一度も確かめていなければ null。 */
export function toInfo(
	row: AgentRelease | null,
	now: Date,
): AgentReleaseInfo | null {
	if (!row) return null;
	// 一度も成功していないときは、画面が「まだ取れていない」と理由を出すので、stale にしない。
	const stale =
		row.okAt !== null && now.getTime() - Date.parse(row.okAt) > STALE_MS;
	return {
		version: row.version,
		url: row.version === null ? null : releasePageUrl(row.version),
		ok_at: row.okAt,
		checked_at: row.checkedAt,
		error: row.error,
		stale,
	};
}

/**
 * 最後の成功から RECHECK_MS たっていれば、Release の一覧を 1 回だけ取る。
 * 失敗しても前の版を残し、ok_at を変えない(次の Cron で取り直す)。
 */
export async function checkAgentRelease(
	d1: D1Database,
	fetcher: Fetcher,
	now: Date,
	releaseToken?: string,
): Promise<{
	requested: boolean;
	version: string | null;
	error: AgentReleaseError | null;
}> {
	const prev = await loadAgentRelease(d1);
	if (prev?.okAt && now.getTime() - Date.parse(prev.okAt) < RECHECK_MS) {
		return { requested: false, version: prev.version, error: null };
	}
	const at = now.toISOString();
	const db = drizzle(d1);
	let latest: Awaited<ReturnType<typeof fetchLatest>>;
	try {
		const token = readToken(releaseToken);
		latest = await fetchLatest(fetcher, token);
	} catch (e) {
		if (!(e instanceof FetchError)) throw e;
		console.warn(
			`agent release: ${e.kind}: ${e.message.replace(/\p{Cc}+/gu, " ")}`,
		);
		await db
			.insert(agentRelease)
			.values({ id: ROW_ID, checkedAt: at, error: e.kind })
			.onConflictDoUpdate({
				target: agentRelease.id,
				set: { checkedAt: at, error: e.kind },
			});
		return { requested: true, version: prev?.version ?? null, error: e.kind };
	}
	const values = {
		version: latest?.version ?? null,
		publishedAt: latest?.publishedAt ?? null,
		okAt: at,
		checkedAt: at,
		error: null,
	};
	await db
		.insert(agentRelease)
		.values({ id: ROW_ID, ...values })
		.onConflictDoUpdate({ target: agentRelease.id, set: values });
	return { requested: true, version: values.version, error: null };
}
