/** テスト用の、Distribution API のふり。匿名の要求には 401 と challenge を返し、token で通す。 */
import type { Fetcher } from "../src/worker/registry/client";

export const INDEX = "application/vnd.oci.image.index.v1+json";
export const MANIFEST = "application/vnd.oci.image.manifest.v1+json";

/** 64 桁の hex の digest。c は 1 文字。 */
export const dg = (c: string) => `sha256:${c.repeat(64)}`;

type Stored = { mediaType: string; body: unknown };

export class FakeRegistry {
	/** host → repo → tag → digest */
	tags = new Map<string, Map<string, Map<string, string>>>();
	/** digest → 中身(リポジトリをまたいで共有してよい) */
	blobs = new Map<string, Stored>();
	/** "host/repo" → タグの一覧。返す順に並べる。 */
	lists = new Map<string, string[]>();
	/** 1 ページの件数の上限(n より優先)。 */
	pageSize = 1000;
	/** 最後のページがちょうど満杯でも Link を付ける(2026-12 に Docker Hub で観測)。 */
	linkOnFullPage = false;
	/** 返したタグの一覧のページの、last の値(先頭からなら null)。 */
	pages: (string | null)[] = [];
	/** 要求の記録: "METHOD URL" */
	log: string[] = [];
	/** URL の一部が一致したら、この状態を返す(失敗を起こす)。 */
	failures: { match: string; status: number; method?: string }[] = [];
	/** challenge の realm を差し替える。 */
	realm: Record<string, string> = {
		"registry-1.docker.io": "https://auth.docker.io/token",
		"ghcr.io": "https://ghcr.io/token",
		"lscr.io": "https://ghcr.io/token",
	};

	tag(host: string, repo: string, tag: string, digest: string) {
		const r = this.tags.get(host) ?? new Map<string, Map<string, string>>();
		this.tags.set(host, r);
		const t = r.get(repo) ?? new Map<string, string>();
		r.set(repo, t);
		t.set(tag, digest);
	}

	/** index を置く。platforms は [arch, manifest の digest] */
	index(digest: string, platforms: [string, string, string?][]) {
		this.blobs.set(digest, {
			mediaType: INDEX,
			body: {
				mediaType: INDEX,
				manifests: platforms.map(([arch, d, variant]) => ({
					digest: d,
					mediaType: MANIFEST,
					platform: { os: "linux", architecture: arch, variant },
				})),
			},
		});
	}

	manifest(digest: string, config: string) {
		this.blobs.set(digest, {
			mediaType: MANIFEST,
			body: { mediaType: MANIFEST, config: { digest: config } },
		});
	}

	/** Content-Type を返さないレジストリのふり。 */
	noContentType = false;

	count(part: string) {
		return this.log.filter((l) => l.includes(part)).length;
	}

	/**
	 * docker.io は名前の順で、last が一覧に無くてもその次から返す。ほかは並べた順(作られた順)で、
	 * last が無ければ空を返す(どちらも 2026-12 に実物で確かめた)。Link の URL は、従うと気づけるよう別のホストにする。
	 */
	private tagList(u: URL, repo: string): Response {
		const list = this.lists.get(`${u.hostname}/${repo}`);
		if (!list) return new Response(null, { status: 404 });
		const last = u.searchParams.get("last");
		this.pages.push(last);
		let from = 0;
		if (last !== null && u.hostname === "registry-1.docker.io") {
			from = list.findIndex((t) => t > last);
			if (from < 0) from = list.length;
		} else if (last !== null) {
			from = list.indexOf(last) + 1;
			if (from === 0) from = list.length;
		}
		const tags = list.slice(from, from + this.pageSize);
		const headers: Record<string, string> = {};
		const full = this.linkOnFullPage && tags.length === this.pageSize;
		if (full || from + tags.length < list.length) {
			headers.Link = `<https://evil.example/v2/${repo}/tags/list?last=x>; rel="next"`;
		}
		return Response.json(
			{ name: repo, tags: tags.length > 0 ? tags : null },
			{ headers },
		);
	}

	fetch: Fetcher = async (req) => {
		const u = new URL(req.url);
		this.log.push(`${req.method} ${req.url}`);
		// 転送に従わず、締め切りを付けて送ること(docs/spec/ingest-api.md)。
		if (req.redirect !== "manual") throw new Error("redirect が manual でない");
		if (!req.signal) throw new Error("締め切りが無い");
		for (const f of this.failures) {
			if (req.url.includes(f.match) && (!f.method || f.method === req.method)) {
				return new Response(null, { status: f.status });
			}
		}
		if (u.pathname === "/token") {
			const scope = u.searchParams.get("scope") ?? "";
			return Response.json({ token: `tok:${scope}` });
		}
		const m = u.pathname.match(
			/^\/v2\/(.+)\/(?:manifests\/([^/]+)|tags\/list)$/,
		);
		if (!m?.[1]) return new Response(null, { status: 404 });
		const [, repo, reference] = m;
		const auth = req.headers.get("Authorization");
		if (auth !== `Bearer tok:repository:${repo}:pull`) {
			return new Response(null, {
				status: 401,
				headers: {
					"WWW-Authenticate": `Bearer realm="${this.realm[u.hostname]}",service="${u.hostname}"`,
				},
			});
		}
		if (reference === undefined) return this.tagList(u, repo);
		const digest = reference.startsWith("sha256:")
			? reference
			: this.tags.get(u.hostname)?.get(repo)?.get(reference);
		const stored = digest ? this.blobs.get(digest) : undefined;
		if (!digest || !stored) return new Response(null, { status: 404 });
		const headers: Record<string, string> = {
			"Docker-Content-Digest": digest,
		};
		if (!this.noContentType) headers["Content-Type"] = stored.mediaType;
		return req.method === "HEAD"
			? new Response(null, { headers })
			: new Response(JSON.stringify(stored.body), { headers });
	};
}
