import { afterEach, describe, expect, it, vi } from "vitest";
import {
	allowedRealm,
	BudgetExhausted,
	LOG_BODY_CHARS,
	MAX_BODY_BYTES,
	parseChallenge,
	RegistryClient,
	RegistryError,
	selectPlatform,
} from "../src/worker/registry/client";
import { dg, FakeRegistry, INDEX } from "./fake-registry";

async function kind(p: Promise<unknown>): Promise<string> {
	try {
		await p;
		return "ok";
	} catch (e) {
		if (e instanceof RegistryError) return e.kind;
		if (e instanceof BudgetExhausted) return "budget";
		throw e;
	}
}

describe("RegistryClient", () => {
	it("匿名の HEAD → 401 → token → HEAD。challenge と token を使い回す", async () => {
		const r = new FakeRegistry();
		r.tag("registry-1.docker.io", "library/nginx", "latest", dg("a"));
		r.index(dg("a"), [["arm64", dg("b")]]);
		const c = new RegistryClient(r.fetch, 10);
		const h = await c.manifest("docker.io", "library/nginx", "latest", "HEAD");
		expect(h).toEqual({ digest: dg("a"), mediaType: INDEX, body: undefined });
		expect(r.log).toEqual([
			"HEAD https://registry-1.docker.io/v2/library/nginx/manifests/latest",
			"GET https://auth.docker.io/token?service=registry-1.docker.io&scope=repository%3Alibrary%2Fnginx%3Apull",
			"HEAD https://registry-1.docker.io/v2/library/nginx/manifests/latest",
		]);
		const g = await c.manifest("docker.io", "library/nginx", dg("a"), "GET");
		expect(selectPlatform(g.body, "arm64")).toEqual({ digest: dg("b") });
		expect(r.log).toHaveLength(4); // token を使い回す
		expect(c.used).toBe(4);
	});

	it("lscr.io は ghcr.io の token を使う", async () => {
		const r = new FakeRegistry();
		r.tag("lscr.io", "linuxserver/app", "latest", dg("a"));
		r.index(dg("a"), []);
		const c = new RegistryClient(r.fetch, 10);
		await c.manifest("lscr.io", "linuxserver/app", "latest", "HEAD");
		expect(r.count("https://ghcr.io/token")).toBe(1);
	});

	const badRealms: [string, string][] = [
		["一覧に無いホスト", "https://evil.example/token"],
		["http", "http://auth.docker.io/token"],
		["ポート付き", "https://auth.docker.io:8443/token"],
		["userinfo", "https://user@auth.docker.io/token"],
		["別のレジストリの発行元", "https://ghcr.io/token"],
		["URL でない", "not a url"],
	];
	for (const [name, realm] of badRealms) {
		it(`realm が${name}なら token を取りに行かない`, async () => {
			const r = new FakeRegistry();
			r.realm["registry-1.docker.io"] = realm;
			const c = new RegistryClient(r.fetch, 10);
			expect(
				await kind(c.manifest("docker.io", "library/nginx", "latest", "HEAD")),
			).toBe("realm_not_allowed");
			expect(r.log).toHaveLength(1);
		});
	}

	it("状態ごとの失敗の区分", async () => {
		for (const [status, want] of [
			[404, "not_found"],
			[429, "rate_limited"],
			[403, "unauthorized"],
			[500, "http"],
			[302, "http"], // 転送には従わない
		] as const) {
			const r = new FakeRegistry();
			r.failures.push({ match: "/manifests/", status, method: "HEAD" });
			const c = new RegistryClient(r.fetch, 10);
			expect(
				await kind(c.manifest("ghcr.io", "a/b", "latest", "HEAD")),
				String(status),
			).toBe(want);
		}
	});

	it("token を付けても 401 なら unauthorized", async () => {
		const r = new FakeRegistry();
		r.fetch = async (req) => {
			r.log.push(req.url);
			if (req.url.includes("/token")) return Response.json({ token: "x" });
			return new Response(null, {
				status: 401,
				headers: { "WWW-Authenticate": 'Bearer realm="https://ghcr.io/token"' },
			});
		};
		const c2 = new RegistryClient(r.fetch, 10);
		expect(await kind(c2.manifest("ghcr.io", "a/b", "latest", "HEAD"))).toBe(
			"unauthorized",
		);
		expect(r.log).toHaveLength(3);
	});

	it("届かなければ network", async () => {
		const c = new RegistryClient(async () => {
			throw new Error("boom");
		}, 10);
		expect(await kind(c.manifest("ghcr.io", "a/b", "latest", "HEAD"))).toBe(
			"network",
		);
	});

	it("本文の上限を超えたら読まない", async () => {
		const big = "x".repeat(MAX_BODY_BYTES + 1);
		const c = new RegistryClient(
			async () =>
				new Response(big, {
					headers: { "Docker-Content-Digest": dg("a"), "Content-Type": INDEX },
				}),
			10,
		);
		expect(await kind(c.manifest("ghcr.io", "a/b", "latest", "GET"))).toBe(
			"http",
		);
	});

	it("予算を超えて送らない", async () => {
		const r = new FakeRegistry();
		const c = new RegistryClient(r.fetch, 2);
		expect(await kind(c.manifest("ghcr.io", "a/b", "latest", "HEAD"))).toBe(
			"budget",
		);
		expect(r.log).toHaveLength(2);
	});
});

describe("selectPlatform", () => {
	it("attestation(unknown)を除き、arch が 1 つなら選ぶ", () => {
		const body = {
			manifests: [
				{ digest: dg("1"), platform: { os: "linux", architecture: "amd64" } },
				{ digest: dg("2"), platform: { os: "linux", architecture: "arm64" } },
				{
					digest: dg("3"),
					platform: { os: "unknown", architecture: "unknown" },
				},
			],
		};
		expect(selectPlatform(body, "arm64")).toEqual({ digest: dg("2") });
		expect(selectPlatform(body, "riscv64")).toEqual({ error: "no_platform" });
	});
	it("同じ arch が複数(variant)なら決めない", () => {
		const body = {
			manifests: [
				{
					digest: dg("1"),
					platform: { os: "linux", architecture: "arm", variant: "v6" },
				},
				{
					digest: dg("2"),
					platform: { os: "linux", architecture: "arm", variant: "v7" },
				},
			],
		};
		expect(selectPlatform(body, "arm")).toEqual({
			error: "ambiguous_platform",
		});
	});
});

describe("parseChallenge と allowedRealm", () => {
	it("realm と service を読む", () => {
		expect(
			parseChallenge(
				'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="x"',
			),
		).toEqual({
			realm: "https://auth.docker.io/token",
			service: "registry.docker.io",
		});
		expect(parseChallenge('Basic realm="x"')).toBeNull();
	});
	it("組で絞る", () => {
		expect(
			allowedRealm("docker.io", "https://auth.docker.io/token"),
		).not.toBeNull();
		expect(allowedRealm("lscr.io", "https://ghcr.io/token")).not.toBeNull();
		expect(allowedRealm("ghcr.io", "https://auth.docker.io/token")).toBeNull();
	});
});

describe("429 のログ", () => {
	afterEach(() => vi.restoreAllMocks());

	const limited = (body: string) =>
		new Response(body, {
			status: 429,
			headers: {
				"ratelimit-limit": "100;w=21600",
				"ratelimit-remaining": "0;w=21600",
			},
		});

	it("manifest の GET の 429 は、段階、本文の先頭、回数のヘッダーを出す", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const r = new FakeRegistry();
		r.tag("registry-1.docker.io", "library/nginx", "latest", dg("a"));
		r.index(dg("a"), [["arm64", dg("b")]]);
		const inner = r.fetch;
		r.fetch = async (req) => {
			if (req.method === "GET" && req.url.includes("/manifests/")) {
				return limited(
					`You have reached your pull rate limit.\n${"x".repeat(500)}`,
				);
			}
			return inner(req);
		};
		const c = new RegistryClient(r.fetch, 10);
		await c.manifest("docker.io", "library/nginx", "latest", "HEAD");
		expect(
			await kind(c.manifest("docker.io", "library/nginx", dg("a"), "GET")),
		).toBe("rate_limited");
		expect(warn).toHaveBeenCalledTimes(1);
		const [, detail] = warn.mock.calls[0] as [string, Record<string, unknown>];
		expect(detail).toMatchObject({
			registry: "docker.io",
			step: "manifest GET",
			ratelimit_limit: "100;w=21600",
			ratelimit_remaining: "0;w=21600",
			retry_after: null,
		});
		const body = detail.body as string;
		expect(body.startsWith("You have reached your pull rate limit. x")).toBe(
			true,
		);
		expect(body).toHaveLength(LOG_BODY_CHARS);
		// token の値を出さない
		expect(JSON.stringify(warn.mock.calls)).not.toMatch(/Bearer|tok:/);
	});

	it("token の 429 は step が token。429 でなければ出さない", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const r = new FakeRegistry();
		const inner = r.fetch;
		r.fetch = async (req) =>
			req.url.includes("/token") ? limited("Too Many Requests") : inner(req);
		const c = new RegistryClient(r.fetch, 10);
		expect(
			await kind(c.manifest("docker.io", "library/nginx", "latest", "HEAD")),
		).toBe("rate_limited");
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0]?.[1]).toMatchObject({
			step: "token",
			body: "Too Many Requests",
		});

		const r2 = new FakeRegistry();
		r2.failures.push({ match: "/manifests/", status: 500, method: "HEAD" });
		await kind(
			new RegistryClient(r2.fetch, 10).manifest(
				"ghcr.io",
				"a/b",
				"latest",
				"HEAD",
			),
		);
		expect(warn).toHaveBeenCalledTimes(1);
	});
});

describe("ログイン", () => {
	afterEach(() => vi.restoreAllMocks());

	function recording(r: FakeRegistry) {
		const seen: string[] = [];
		const inner = r.fetch;
		r.fetch = (req) => {
			seen.push(
				`${req.method} ${new URL(req.url).hostname} ${req.headers.get("Authorization") ?? "-"}`,
			);
			return inner(req);
		};
		return seen;
	}
	const basic = `Basic ${btoa("me:pat-1")}`;
	const creds = { "docker.io": { username: "me", password: "pat-1" } };

	it("docker.io の token の要求にだけ Basic で付け、manifest とほかのレジストリには付けない", async () => {
		const r = new FakeRegistry();
		r.tag("registry-1.docker.io", "library/nginx", "latest", dg("a"));
		r.tag("ghcr.io", "a/b", "latest", dg("a"));
		r.index(dg("a"), [["arm64", dg("b")]]);
		const seen = recording(r);
		const c = new RegistryClient(r.fetch, 20, creds);
		await c.manifest("docker.io", "library/nginx", "latest", "HEAD");
		await c.manifest("ghcr.io", "a/b", "latest", "HEAD");
		expect(seen).toEqual([
			"HEAD registry-1.docker.io -",
			`GET auth.docker.io ${basic}`,
			"HEAD registry-1.docker.io Bearer tok:repository:library/nginx:pull",
			"HEAD ghcr.io -",
			"GET ghcr.io -",
			"HEAD ghcr.io Bearer tok:repository:a/b:pull",
		]);
	});

	it("ログインを拒まれたら警告し、その回は匿名で取る", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const r = new FakeRegistry();
		r.tag("registry-1.docker.io", "library/nginx", "latest", dg("a"));
		r.tag("registry-1.docker.io", "library/redis", "latest", dg("a"));
		r.index(dg("a"), [["arm64", dg("b")]]);
		const inner = r.fetch;
		r.fetch = async (req) =>
			req.headers.get("Authorization")?.startsWith("Basic ")
				? new Response(null, { status: 401 })
				: inner(req);
		const seen = recording(r);
		const c = new RegistryClient(r.fetch, 20, creds);
		const h = await c.manifest("docker.io", "library/nginx", "latest", "HEAD");
		expect(h.digest).toBe(dg("a"));
		await c.manifest("docker.io", "library/redis", "latest", "HEAD");
		expect(seen.filter((l) => l.includes("Basic"))).toEqual([
			`GET auth.docker.io ${basic}`,
		]);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0]?.[1]).toEqual({
			registry: "docker.io",
			status: 401,
		});
		expect(JSON.stringify(warn.mock.calls)).not.toContain("pat-1");
	});
});

describe("RegistryClient.tags", () => {
	const client = (body: BodyInit | null, headers: HeadersInit = {}) =>
		new RegistryClient(async () => new Response(body, { headers }), 10);

	it("文法に合わない要素を捨てる(続きの位置として送り返さない)", async () => {
		const body = JSON.stringify({ tags: ["1.0", 1, "a&n=1", "../x", "b\n"] });
		expect(await client(body).tags("ghcr.io", "ex/app", null)).toEqual({
			tags: ["1.0"],
			more: false,
		});
	});
	it("本文が途中で切れたら http にする", async () => {
		const stream = new ReadableStream({
			pull(c) {
				c.error(new Error("切れた"));
			},
		});
		expect(await kind(client(stream).tags("ghcr.io", "ex/app", null))).toBe(
			"http",
		);
	});
	it("本文が大きすぎれば http にする", async () => {
		const big = JSON.stringify({ tags: ["a".repeat(MAX_BODY_BYTES)] });
		expect(await kind(client(big).tags("ghcr.io", "ex/app", null))).toBe(
			"http",
		);
	});
});
