/**
 * コンテナレジストリ(Distribution API)を読む。GET と HEAD だけ。匿名で読み、ログインの情報があるレジストリ
 * (docker.io)だけ、token の発行元に Basic 認証で送る。
 * 外への要求は予算で数え、転送には従わず、本文の大きさと時間に上限を設ける。
 */
import type { CheckError } from "../db/schema";
import { DIGEST_RE, REGISTRIES, type Registry, TAG_RE } from "./ref";

/** 1 つの要求の締め切り。 */
export const REQUEST_TIMEOUT_MS = 10_000;
/** 応答の本文の上限。manifest、index、タグの一覧の 1 ページには足りる。 */
export const MAX_BODY_BYTES = 256 * 1024;
/** タグの一覧の 1 ページの件数。ghcr.io は 1000 件までしか返さない。 */
export const TAGS_PAGE = 2000;
/** ログに出す 429 の本文の長さの上限(文字)。 */
export const LOG_BODY_CHARS = 200;

const ACCEPT = [
	"application/vnd.oci.image.index.v1+json",
	"application/vnd.docker.distribution.manifest.list.v2+json",
	"application/vnd.oci.image.manifest.v1+json",
	"application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

export class RegistryError extends Error {
	constructor(
		readonly kind: CheckError,
		message: string,
	) {
		super(message);
	}
}

/** 予算が尽きた。参照の確認を途中でやめたことを示し、失敗としては記録しない。 */
export class BudgetExhausted extends Error {}

export type Fetcher = (input: Request) => Promise<Response>;

type Challenge = { realm: string; service: string | null };

export type ManifestResponse = {
	digest: string;
	mediaType: string;
	body?: unknown;
};

export function isIndex(mediaType: string): boolean {
	return mediaType.includes("index") || mediaType.includes("manifest.list");
}

/** `Bearer realm="...",service="..."` を読む。 */
export function parseChallenge(header: string): Challenge | null {
	if (!/^bearer\s/i.test(header)) return null;
	const params = new Map<string, string>();
	for (const [, k, v] of header.matchAll(/(\w+)="([^"]*)"/g)) {
		if (k !== undefined && v !== undefined) params.set(k.toLowerCase(), v);
	}
	const realm = params.get("realm");
	return realm ? { realm, service: params.get("service") ?? null } : null;
}

/** realm が、そのレジストリの token の発行元として認めたホストの https の URL かを確かめる。 */
export function allowedRealm(registry: Registry, realm: string): URL | null {
	let u: URL;
	try {
		u = new URL(realm);
	} catch {
		return null;
	}
	if (
		u.protocol !== "https:" ||
		u.port !== "" ||
		u.username !== "" ||
		u.password !== "" ||
		u.hostname !== REGISTRIES[registry].tokenHost
	) {
		return null;
	}
	return u;
}

async function readLimited(res: Response): Promise<string> {
	if (!res.body) return "";
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > MAX_BODY_BYTES) {
			await reader.cancel();
			throw new RegistryError(
				"http",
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

/** 応答の本文を JSON として読む。途中で切れた場合も含め、読めなければ RegistryError にする。 */
async function readJson(res: Response, what: string): Promise<unknown> {
	try {
		return JSON.parse(await readLimited(res));
	} catch (e) {
		if (e instanceof RegistryError) throw e;
		throw new RegistryError("http", `${what} を読めない`);
	}
}

function statusError(status: number, what: string): RegistryError {
	if (status === 401 || status === 403)
		return new RegistryError("unauthorized", `${what}: HTTP ${status}`);
	if (status === 404)
		return new RegistryError("not_found", `${what}: HTTP 404`);
	if (status === 429)
		return new RegistryError("rate_limited", `${what}: HTTP 429`);
	return new RegistryError("http", `${what}: HTTP ${status}`);
}

/**
 * 429 の中身を Worker のログに出す。Docker Hub では、pull の回数制限は文書へのリンクを含む長い本文、
 * 乱用対策の制限は短い本文を返すので、どちらに当たったかを見分けられる。秘密は含めない。
 */
async function log429(
	res: Response,
	registry: Registry,
	step: string,
): Promise<void> {
	let body = "";
	try {
		body = (await readLimited(res)).slice(0, LOG_BODY_CHARS);
	} catch {
		// 読めない本文は省く
	}
	console.warn("レジストリが回数制限(429)を返した", {
		registry,
		step,
		body: body.replace(/\p{Cc}+/gu, " "),
		ratelimit_limit: res.headers.get("ratelimit-limit"),
		ratelimit_remaining: res.headers.get("ratelimit-remaining"),
		retry_after: res.headers.get("retry-after"),
	});
}

/** レジストリへのログイン。token を取る要求にだけ、Basic 認証で付ける。 */
export type Credentials = { username: string; password: string };

/**
 * 1 回の Cron の間だけ使う。challenge(レジストリごと)と token(リポジトリごと)を使い回す。
 */
export class RegistryClient {
	private readonly challenges = new Map<Registry, Challenge>();
	private readonly tokens = new Map<string, string | null>();
	/** 1 回の Cron の中での結果。digest で取った中身は変わらず、タグの HEAD も同じ回の中では使い回してよい。 */
	private readonly memo = new Map<string, ManifestResponse>();
	used = 0;

	/** ログインを拒まれたレジストリ。この回は匿名で取る。 */
	private readonly rejected = new Set<Registry>();

	constructor(
		private readonly fetcher: Fetcher,
		readonly budget: number,
		private readonly credentials: Partial<Record<Registry, Credentials>> = {},
	) {}

	get remaining(): number {
		return this.budget - this.used;
	}

	private async send(req: Request): Promise<Response> {
		if (this.used >= this.budget) throw new BudgetExhausted();
		this.used++;
		try {
			return await this.fetcher(req);
		} catch (e) {
			throw new RegistryError(
				"network",
				`${new URL(req.url).hostname} に届かない: ${e instanceof Error ? e.message : String(e)}`,
			);
		}
	}

	private request(
		url: string,
		method: "GET" | "HEAD",
		headers: Record<string, string>,
	): Request {
		return new Request(url, {
			method,
			headers,
			redirect: "manual",
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
	}

	private async token(
		registry: Registry,
		repo: string,
	): Promise<string | null> {
		const key = `${registry}/${repo}`;
		if (this.tokens.has(key)) return this.tokens.get(key) ?? null;
		const ch = this.challenges.get(registry);
		if (!ch) return null;
		const u = allowedRealm(registry, ch.realm);
		if (!u) {
			throw new RegistryError(
				"realm_not_allowed",
				"token の発行元が一覧に無い",
			);
		}
		const q = new URLSearchParams();
		if (ch.service) q.set("service", ch.service);
		q.set("scope", `repository:${repo}:pull`);
		const cred = this.rejected.has(registry)
			? undefined
			: this.credentials[registry];
		const headers: Record<string, string> = {};
		if (cred) {
			headers.Authorization = `Basic ${btoa(`${cred.username}:${cred.password}`)}`;
		}
		const res = await this.send(
			this.request(`${u.origin}${u.pathname}?${q}`, "GET", headers),
		);
		if (cred && (res.status === 401 || res.status === 403)) {
			// 誤った Secret で、すべてのイメージを unauthorized にしない。
			await res.body?.cancel();
			this.rejected.add(registry);
			console.warn("レジストリがログインを拒んだ。この回は匿名で取る", {
				registry,
				status: res.status,
			});
			return this.token(registry, repo);
		}
		if (res.status !== 200) {
			if (res.status === 429) await log429(res, registry, "token");
			else await res.body?.cancel();
			throw statusError(res.status, "token の取得");
		}
		let tok: string | null = null;
		try {
			const j = JSON.parse(await readLimited(res)) as Record<string, unknown>;
			const t = j.token ?? j.access_token;
			tok = typeof t === "string" ? t : null;
		} catch (e) {
			if (e instanceof RegistryError) throw e;
			throw new RegistryError("http", "token の応答を読めない");
		}
		this.tokens.set(key, tok);
		return tok;
	}

	/**
	 * `/v2/<repo>/manifests/<reference>` を読む。reference はタグか digest。
	 */
	async manifest(
		registry: Registry,
		repo: string,
		reference: string,
		method: "GET" | "HEAD",
	): Promise<ManifestResponse> {
		const key = `${method} ${registry}/${repo} ${reference}`;
		const hit = this.memo.get(key);
		if (hit) return hit;
		const res = await this.fetchManifest(registry, repo, reference, method);
		this.memo.set(key, res);
		return res;
	}

	/**
	 * `/v2/<repo>/<path>` に送り、200 の応答を返す。401 なら challenge を覚えて token を取り、
	 * 1 度だけやり直す。ほかの状態は RegistryError にする。
	 */
	private async authorized(
		registry: Registry,
		repo: string,
		path: string,
		method: "GET" | "HEAD",
		accept: Record<string, string>,
		what: string,
	): Promise<Response> {
		const url = `https://${REGISTRIES[registry].api}/v2/${repo}/${path}`;
		for (let attempt = 0; attempt < 2; attempt++) {
			const headers = { ...accept };
			const tok = await this.token(registry, repo);
			if (tok) headers.Authorization = `Bearer ${tok}`;
			const res = await this.send(this.request(url, method, headers));
			if (res.status === 200) return res;
			if (res.status === 401 && attempt === 0 && !tok) {
				await res.body?.cancel();
				const ch = parseChallenge(res.headers.get("WWW-Authenticate") ?? "");
				if (!ch) throw statusError(401, what);
				this.challenges.set(registry, ch);
				continue;
			}
			if (res.status >= 300 && res.status < 400) {
				await res.body?.cancel();
				throw new RegistryError("http", `${what}: 転送(HTTP ${res.status})`);
			}
			if (res.status === 429) await log429(res, registry, `${what} ${method}`);
			else await res.body?.cancel();
			throw statusError(res.status, what);
		}
		throw statusError(401, what);
	}

	private async fetchManifest(
		registry: Registry,
		repo: string,
		reference: string,
		method: "GET" | "HEAD",
	): Promise<ManifestResponse> {
		const res = await this.authorized(
			registry,
			repo,
			`manifests/${reference}`,
			method,
			{ Accept: ACCEPT },
			"manifest",
		);
		const mediaType = (res.headers.get("Content-Type") ?? "")
			.split(";", 1)
			.join("")
			.trim();
		let digest = res.headers.get("Docker-Content-Digest") ?? "";
		let body: unknown;
		if (method === "GET") {
			body = await readJson(res, "manifest");
		} else {
			await res.body?.cancel();
		}
		if (!digest && DIGEST_RE.test(reference)) digest = reference;
		if (!DIGEST_RE.test(digest)) {
			throw new RegistryError("http", "manifest の digest が無い");
		}
		return { digest, mediaType, body };
	}

	/**
	 * `/v2/<repo>/tags/list` の 1 ページを読む。last のタグの次から返る。
	 * 続きの有無は Link の有無だけで見て、Link の URL には従わない(送り先を応答に決めさせない)。
	 */
	async tags(
		registry: Registry,
		repo: string,
		last: string | null,
	): Promise<{ tags: string[]; more: boolean }> {
		const q = new URLSearchParams({ n: String(TAGS_PAGE) });
		if (last !== null) q.set("last", last);
		const res = await this.authorized(
			registry,
			repo,
			`tags/list?${q}`,
			"GET",
			{},
			"tags",
		);
		const more = /;\s*rel="?next"?/i.test(res.headers.get("Link") ?? "");
		const body = await readJson(res, "tags");
		const list =
			body && typeof body === "object" && "tags" in body
				? body.tags
				: undefined;
		// タグが無いときに null を返すレジストリがある。
		if (list !== null && !Array.isArray(list)) {
			throw new RegistryError("http", "tags の応答の形が違う");
		}
		const tags = (list ?? []).filter(
			(t): t is string => typeof t === "string" && TAG_RE.test(t),
		);
		return { tags, more };
	}

	/** challenge が分かっていれば、token の分だけ匿名の HEAD を省ける。最大の回数の見積もりに使う。 */
	knowsChallenge(registry: Registry): boolean {
		return this.challenges.has(registry);
	}

	/** ログインがまだ拒まれていなければ、拒まれたときに匿名の token の要求が 1 回増え得る。 */
	mayRetryLogin(registry: Registry): boolean {
		return !!this.credentials[registry] && !this.rejected.has(registry);
	}
}

type IndexEntry = {
	digest?: unknown;
	platform?: { os?: unknown; architecture?: unknown } | null;
} | null;

/**
 * index から、linux のその arch の manifest の digest を選ぶ。
 * 無ければ no_platform、複数(variant など)なら ambiguous_platform。
 */
export function selectPlatform(
	body: unknown,
	arch: string,
): { digest: string } | { error: "no_platform" | "ambiguous_platform" } {
	const manifests =
		body && typeof body === "object" && "manifests" in body
			? (body as { manifests: unknown }).manifests
			: null;
	if (!Array.isArray(manifests)) return { error: "no_platform" };
	const found = (manifests as IndexEntry[]).filter(
		(m) =>
			m?.platform?.os === "linux" &&
			m.platform.architecture === arch &&
			typeof m.digest === "string" &&
			DIGEST_RE.test(m.digest),
	);
	const [first, ...rest] = found;
	if (!first) return { error: "no_platform" };
	if (rest.length > 0) return { error: "ambiguous_platform" };
	return { digest: first.digest as string };
}

/** manifest の config の digest。 */
export function configDigestOf(body: unknown): string | null {
	const c =
		body && typeof body === "object" && "config" in body
			? (body as { config: { digest?: unknown } }).config
			: null;
	const d = c?.digest;
	return typeof d === "string" && DIGEST_RE.test(d) ? d : null;
}
