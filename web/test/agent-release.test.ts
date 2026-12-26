import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	ServerDetailResponse,
	ServerListResponse,
} from "../src/shared/api";
import {
	agentUpdate,
	checkAgentRelease,
	MAX_BODY_BYTES,
	parseVersion,
	pickLatest,
	RELEASES_URL,
	toInfo,
} from "../src/worker/agentRelease";
import { runHourly } from "../src/worker/hourly";
import type { Fetcher } from "../src/worker/registry/client";
import {
	insertServer,
	type Keys,
	makeKeys,
	sign,
	testApp,
	userClaims,
} from "./helpers";

const rel = (tag: string, over: Record<string, unknown> = {}) => ({
	tag_name: tag,
	draft: false,
	prerelease: false,
	published_at: "2026-12-19T15:00:00Z",
	html_url: `https://github.com/f8924919/server-dashboard/releases/tag/${tag}`,
	assets: [],
	...over,
});

/** GitHub の API のふり。要求を記録し、決めた応答を返す。 */
function github(respond: () => Response | Promise<Response>) {
	const log: Request[] = [];
	const fetcher: Fetcher = async (req) => {
		log.push(req);
		return respond();
	};
	return { log, fetcher };
}

const json = (body: unknown, init: ResponseInit = {}) =>
	new Response(JSON.stringify(body), {
		status: 200,
		headers: { "content-type": "application/json" },
		...init,
	});

async function row() {
	return env.DB.prepare("SELECT * FROM agent_release WHERE id = 1").first<{
		version: string | null;
		published_at: string | null;
		ok_at: string | null;
		checked_at: string;
		error: string | null;
	}>();
}

beforeEach(async () => {
	await env.DB.batch([
		env.DB.prepare("DELETE FROM agent_release"),
		env.DB.prepare("DELETE FROM snapshots"),
		env.DB.prepare("DELETE FROM servers"),
		env.DB.prepare("DELETE FROM image_checks"),
	]);
});

describe("版の読み方と比べ方", () => {
	it("先頭 0 の無い x.y.z だけを版として読む", () => {
		expect(parseVersion("0.1.0")).toEqual([0, 1, 0]);
		expect(parseVersion("10.20.30")).toEqual([10, 20, 30]);
		for (const s of [
			"dev",
			"0.1",
			"v0.1.0",
			"01.0.0",
			"0.01.0",
			"0.1.0-rc.1",
			"0.1.0 ",
			" 0.1.0",
			"0.1.0\n",
			"99999999999999999999.0.0",
		]) {
			expect(parseVersion(s), s).toBeNull();
		}
	});

	it("数として比べる(文字列の比べ方では誤る例を含む)", () => {
		expect(agentUpdate("0.1.0", "0.1.1")).toBe("0.1.1");
		expect(agentUpdate("0.9.0", "0.10.0")).toBe("0.10.0");
		expect(agentUpdate("0.10.0", "0.9.0")).toBeNull();
		expect(agentUpdate("0.99.99", "1.0.0")).toBe("1.0.0");
		expect(agentUpdate("1.0.0", "0.99.99")).toBeNull();
		expect(agentUpdate("0.1.1", "0.1.1")).toBeNull();
	});

	it("判定できなければ null", () => {
		expect(agentUpdate("dev", "0.1.1")).toBeNull();
		expect(agentUpdate("0.1.0", null)).toBeNull();
		expect(agentUpdate("0.1.0", "x")).toBeNull();
	});
});

describe("Release の選び方", () => {
	it("draft と prerelease を除いた agent/vX.Y.Z の最大の版を、並びによらず選ぶ", () => {
		expect(
			pickLatest([
				rel("agent/v0.9.0"),
				rel("agent/v0.10.0", { published_at: "2026-12-01T00:00:00Z" }),
				rel("agent/v0.11.0", { draft: true, published_at: null }),
				rel("agent/v0.12.0", { prerelease: true }),
				rel("agent/v0.2.0"),
			]),
		).toEqual({ version: "0.10.0", publishedAt: "2026-12-01T00:00:00Z" });
	});

	it("ほかのタグと、形の合わない要素は読み飛ばす", () => {
		expect(
			pickLatest([
				rel("v9.0.0"),
				rel("web/v9.0.0"),
				rel("agent/v9.0.0-rc.1"),
				rel("agent/v09.0.0"),
				rel("xagent/v9.0.0"),
				rel("agent/v9.0.0/x"),
				{ tag_name: "agent/v9.0.0" },
				null,
				"agent/v9.0.0",
				rel("agent/v0.1.0"),
			]),
		).toEqual({ version: "0.1.0", publishedAt: "2026-12-19T15:00:00Z" });
	});

	it("合うものが無ければ null", () => {
		expect(pickLatest([])).toBeNull();
		expect(pickLatest([rel("agent/v1.0.0", { draft: true })])).toBeNull();
	});
});

describe("checkAgentRelease", () => {
	const now = new Date("2026-12-20T12:00:00.000Z");
	const hoursAgo = (h: number) =>
		new Date(now.getTime() - h * 3600_000).toISOString();

	it("一覧を 1 回だけ取り、最新の版を書く。要求の形", async () => {
		const gh = github(() => json([rel("agent/v0.1.1"), rel("agent/v0.1.0")]));
		const r = await checkAgentRelease(env.DB, gh.fetcher, now);
		expect(r).toEqual({ requested: true, version: "0.1.1", error: null });
		expect(gh.log).toHaveLength(1);
		const req = gh.log[0] as Request;
		expect(req.url).toBe(RELEASES_URL);
		expect(req.url).toContain("per_page=10");
		expect(req.method).toBe("GET");
		expect(req.redirect).toBe("manual");
		expect(req.headers.get("user-agent")).toBeTruthy();
		expect(req.headers.get("authorization")).toBeNull();
		expect(await row()).toEqual({
			id: 1,
			version: "0.1.1",
			published_at: "2026-12-19T15:00:00Z",
			ok_at: now.toISOString(),
			checked_at: now.toISOString(),
			error: null,
		});
	});

	it("リリースが無ければ version を NULL にする(成功として扱う)", async () => {
		const gh = github(() => json([]));
		await checkAgentRelease(env.DB, gh.fetcher, now);
		expect(await row()).toMatchObject({
			version: null,
			ok_at: now.toISOString(),
			error: null,
		});
	});

	it("最後の成功から 6 時間たつまでは取らない", async () => {
		await checkAgentRelease(
			env.DB,
			github(() => json([rel("agent/v0.1.0")])).fetcher,
			new Date(hoursAgo(5.9)),
		);
		const gh = github(() => json([rel("agent/v0.1.1")]));
		expect(await checkAgentRelease(env.DB, gh.fetcher, now)).toEqual({
			requested: false,
			version: "0.1.0",
			error: null,
		});
		expect(gh.log).toHaveLength(0);

		const later = new Date(now.getTime() + 0.2 * 3600_000);
		expect((await checkAgentRelease(env.DB, gh.fetcher, later)).version).toBe(
			"0.1.1",
		);
		expect(gh.log).toHaveLength(1);
	});

	const failures: [string, () => Response | Promise<Response>, string][] = [
		[
			"403(回数制限)",
			() =>
				new Response("API rate limit exceeded", {
					status: 403,
					headers: { "x-ratelimit-remaining": "0" },
				}),
			"rate_limited",
		],
		["429", () => new Response("slow down", { status: 429 }), "rate_limited"],
		["500", () => new Response("oops", { status: 500 }), "http"],
		["404", () => new Response("Not Found", { status: 404 }), "http"],
		[
			"301(リダイレクト)",
			() =>
				new Response(null, {
					status: 301,
					headers: {
						location: "https://api.github.com/repositories/1/releases",
					},
				}),
			"redirect",
		],
		[
			"ネットワークの失敗",
			() => Promise.reject(new TypeError("network down")),
			"network",
		],
		[
			"403(二次の回数制限、retry-after)",
			() =>
				new Response("secondary rate limit", {
					status: 403,
					headers: { "retry-after": "60", "x-ratelimit-remaining": "42" },
				}),
			"rate_limited",
		],
		[
			"本文の途中で切れる",
			() =>
				new Response(
					new ReadableStream({
						start(c) {
							c.enqueue(new TextEncoder().encode("[{"));
							c.error(new TypeError("connection reset"));
						},
					}),
				),
			"network",
		],
		[
			"どの要素も Release の形に合わない",
			() => json([{ name: "x" }, { tag: "agent/v9.9.9" }]),
			"invalid",
		],
		["JSON でない", () => new Response("<html>"), "invalid"],
		["配列でない", () => json({ message: "x" }), "invalid"],
		[
			"1 MiB を超える",
			() => new Response("x".repeat(MAX_BODY_BYTES + 1)),
			"too_large",
		],
	];

	for (const [name, respond, kind] of failures) {
		it(`失敗(${name})では前の版を残し、ok_at を変えず、次の実行で取り直す`, async () => {
			const first = new Date(hoursAgo(7));
			await checkAgentRelease(
				env.DB,
				github(() => json([rel("agent/v0.1.0")])).fetcher,
				first,
			);

			const gh = github(respond);
			expect(await checkAgentRelease(env.DB, gh.fetcher, now)).toEqual({
				requested: true,
				version: "0.1.0",
				error: kind,
			});
			expect(await row()).toMatchObject({
				version: "0.1.0",
				ok_at: first.toISOString(),
				checked_at: now.toISOString(),
				error: kind,
			});

			const next = new Date(now.getTime() + 3600_000);
			const ok = github(() => json([rel("agent/v0.1.1")]));
			expect((await checkAgentRelease(env.DB, ok.fetcher, next)).version).toBe(
				"0.1.1",
			);
			expect(ok.log).toHaveLength(1);
			expect(await row()).toMatchObject({
				ok_at: next.toISOString(),
				error: null,
			});
		});
	}

	it("応答が止まったら 10 秒で打ち切り、失敗を記録する", async () => {
		const c = new AbortController();
		const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(c.signal);
		const fetcher: Fetcher = (req) =>
			new Promise((_, reject) => {
				req.signal.addEventListener("abort", () => reject(req.signal.reason));
				c.abort(new Error("時間切れ"));
			});
		const res = await checkAgentRelease(env.DB, fetcher, now);
		expect(timeout).toHaveBeenCalledWith(10_000);
		timeout.mockRestore();
		expect(res.error).toBe("network");
	});

	it("一度も成功していなくても、失敗を記録する", async () => {
		await checkAgentRelease(
			env.DB,
			github(() => new Response("", { status: 500 })).fetcher,
			now,
		);
		expect(await row()).toMatchObject({
			version: null,
			ok_at: null,
			error: "http",
		});
	});

	it("表は 1 行だけ(id = 1 以外を入れられない)", async () => {
		await expect(
			env.DB.prepare(
				"INSERT INTO agent_release (id, checked_at) VALUES (2, '2026-12-20T00:00:00Z')",
			).run(),
		).rejects.toThrow();
	});
});

describe("GH_RELEASES_TOKEN", () => {
	const now = new Date("2026-12-26T12:00:00.000Z");
	const earlier = new Date(now.getTime() - 7 * 3600_000);
	// 本物に見える形にはしない(secret scanning が反応しないように)。
	const TOKEN = "dummy_Token_0123";
	const auth = (r: Request | undefined) => r?.headers.get("authorization");

	/** console に出たものを、すべて文字列にして集める。 */
	function captureLogs() {
		const out: string[] = [];
		const spies = (["log", "info", "warn", "error", "debug"] as const).map(
			(k) =>
				vi.spyOn(console, k).mockImplementation((...a: unknown[]) => {
					out.push(a.map((x) => `${String(x)} ${JSON.stringify(x)}`).join(" "));
				}),
		);
		return {
			text: () => out.join("\n"),
			restore: () => {
				for (const s of spies) s.mockRestore();
			},
		};
	}

	it("前後の空白を除いて付け、使ったことだけをログに出す", async () => {
		const logs = captureLogs();
		const gh = github(() =>
			json([rel("agent/v0.1.1")], { headers: { "x-ratelimit-limit": "5000" } }),
		);
		const r = await checkAgentRelease(env.DB, gh.fetcher, now, ` ${TOKEN}\n`);
		logs.restore();
		expect(r).toEqual({ requested: true, version: "0.1.1", error: null });
		expect(gh.log.map((q) => [q.url, auth(q), q.redirect])).toEqual([
			[RELEASES_URL, `Bearer ${TOKEN}`, "manual"],
		]);
		expect(logs.text()).toContain("auth: true, ratelimit_limit: 5000");
		expect(logs.text()).not.toContain(TOKEN);
	});

	for (const [name, value] of [
		["未設定", undefined],
		["空", ""],
		["空白だけ", " \n"],
	] as const) {
		it(`${name}なら匿名で取る`, async () => {
			const logs = captureLogs();
			const gh = github(() => json([rel("agent/v0.1.1")]));
			await checkAgentRelease(env.DB, gh.fetcher, now, value);
			logs.restore();
			expect(gh.log).toHaveLength(1);
			expect(auth(gh.log[0])).toBeNull();
			expect(logs.text()).toContain("auth: false");
		});
	}

	for (const [name, value] of [
		["途中の改行", "dummy\nTok_1"],
		["途中の空白", "dummy Tok_1"],
		["記号", "dummy:Tok_1"],
		["ASCII 以外", "dummyTök_1"],
		["長すぎる", "dummy".repeat(52)],
	] as const) {
		it(`形が不正(${name})なら、要求を送らず、前の版を残して失敗を記録する`, async () => {
			const ok = github(() => json([rel("agent/v0.1.0")]));
			await checkAgentRelease(env.DB, ok.fetcher, earlier);
			const logs = captureLogs();
			const gh = github(() => json([rel("agent/v0.1.1")]));
			const r = await checkAgentRelease(env.DB, gh.fetcher, now, value);
			logs.restore();
			expect(r).toEqual({
				requested: true,
				version: "0.1.0",
				error: "token_invalid",
			});
			expect(gh.log).toEqual([]);
			expect(await row()).toMatchObject({
				version: "0.1.0",
				ok_at: earlier.toISOString(),
				error: "token_invalid",
			});
			expect(logs.text()).toContain("GH_RELEASES_TOKEN の形が不正");
			expect(logs.text()).not.toContain("Tok_1");
			expect(logs.text()).not.toContain("dummy");
		});
	}

	const res = (status: number, headers: Record<string, string> = {}) =>
		new Response("body", { status, headers });
	for (const [name, response, withToken, anonymous] of [
		["401", () => res(401), "auth", "http"],
		[
			"403(回数制限でない)",
			() => res(403, { "x-ratelimit-remaining": "4999" }),
			"auth",
			"http",
		],
		[
			"403(回数制限)",
			() => res(403, { "x-ratelimit-remaining": "0" }),
			"rate_limited",
			"rate_limited",
		],
		[
			"403(二次の回数制限。ヘッダー無し)",
			() =>
				json(
					{ message: "You have exceeded a secondary rate limit." },
					{ status: 403 },
				),
			"rate_limited",
			"rate_limited",
		],
		["429", () => res(429), "rate_limited", "rate_limited"],
		["500", () => res(500), "http", "http"],
		[
			"302",
			() => res(302, { location: "https://example.com/x" }),
			"redirect",
			"redirect",
		],
	] as const) {
		it(`${name} は、トークンありで ${withToken}、匿名で ${anonymous}。1 回だけ送る`, async () => {
			for (const [token, kind] of [
				[TOKEN, withToken],
				[undefined, anonymous],
			] as const) {
				await env.DB.prepare("DELETE FROM agent_release").run();
				await checkAgentRelease(
					env.DB,
					github(() => json([rel("agent/v0.1.0")])).fetcher,
					earlier,
				);
				const logs = captureLogs();
				const gh = github(response);
				const r = await checkAgentRelease(env.DB, gh.fetcher, now, token);
				logs.restore();
				expect(r.error).toBe(kind);
				expect(gh.log).toHaveLength(1);
				expect(logs.text()).not.toContain(TOKEN);
				expect(await row()).toMatchObject({
					version: "0.1.0",
					ok_at: earlier.toISOString(),
					error: kind,
				});
			}
		});
	}

	for (const [token, auth, limit] of [
		[TOKEN, true, "5000"],
		[undefined, false, "60"],
	] as const) {
		it(`失敗のログに、付けたかどうか(${auth})と上限の回数を出す`, async () => {
			const logs = captureLogs();
			const gh = github(() =>
				res(403, { "x-ratelimit-limit": limit, "x-ratelimit-remaining": "0" }),
			);
			await checkAgentRelease(env.DB, gh.fetcher, now, token);
			logs.restore();
			expect(logs.text()).toContain(`"auth":${auth}`);
			expect(logs.text()).toContain(`"ratelimit_limit":"${limit}"`);
		});
	}
});

describe("toInfo", () => {
	const now = new Date("2026-12-20T12:00:00.000Z");
	const base = {
		id: 1,
		version: "0.1.1",
		publishedAt: null,
		okAt: "2026-12-20T00:00:00.000Z",
		checkedAt: "2026-12-20T11:00:00.000Z",
		error: null,
	} as const;

	it("リンクは定数のリポジトリと版から作る", () => {
		expect(toInfo(base, now)).toEqual({
			version: "0.1.1",
			url: "https://github.com/f8924919/server-dashboard/releases/tag/agent/v0.1.1",
			ok_at: base.okAt,
			checked_at: base.checkedAt,
			error: null,
			stale: false,
		});
	});

	it("24 時間成功していなければ stale(1 回の失敗では stale にしない)", () => {
		expect(
			toInfo({ ...base, okAt: "2026-12-19T12:00:00.000Z" }, now)?.stale,
		).toBe(false);
		expect(
			toInfo({ ...base, okAt: "2026-12-19T11:59:59.999Z" }, now)?.stale,
		).toBe(true);
		expect(toInfo({ ...base, error: "rate_limited" }, now)).toMatchObject({
			stale: false,
			error: "rate_limited",
		});
		// 一度も成功していなければ、24 時間たっていても stale にしない(画面は「まだ取れていない」と理由を出す)
		expect(
			toInfo(
				{ ...base, okAt: null, version: null, error: "rate_limited" },
				now,
			),
		).toMatchObject({ stale: false, url: null, error: "rate_limited" });
		expect(toInfo(null, now)).toBeNull();
	});
});

describe("runHourly", () => {
	const now = new Date("2026-12-20T12:41:00.000Z");

	async function insertContainerSnapshot() {
		await insertServer("s1", "s1.access");
		await env.DB.prepare(
			`INSERT INTO snapshots (server_id, received_at, collected_at, schema_version, agent_version, hostname, os, kernel, arch,
			 uptime_sec, cpu_percent, load1, load5, load15, mem_total_bytes, mem_used_bytes, disks, errors,
			 containers_state, containers, containers_ok_at)
			 VALUES ('s1', ?1, ?1, 1, '0.1.0', 'h', 'os', 'k', 'amd64', 1, 0, 0, 0, 0, 1, 1, '[]', '[]', 'ok', ?2, ?1)`,
		)
			.bind(
				now.toISOString(),
				JSON.stringify({
					runtime: "docker",
					supported: true,
					items: [
						{
							name: "web",
							compose_project: null,
							compose_service: null,
							image: "docker.io/library/nginx:latest",
							image_id: `sha256:${"a".repeat(64)}`,
							repo_digests: [`nginx@sha256:${"b".repeat(64)}`],
							state: "running",
							started_at: null,
						},
					],
				}),
			)
			.run();
	}

	it("レジストリへの要求が失敗しても Release を確かめ、その逆も同じ", async () => {
		await insertContainerSnapshot();

		// レジストリだけ失敗する
		const a: Fetcher = async (req) =>
			req.url.startsWith("https://api.github.com/")
				? json([rel("agent/v0.1.1")])
				: Promise.reject(new TypeError("registry down"));
		await runHourly(env.DB, a, now);
		expect((await row())?.version).toBe("0.1.1");
		const checked = await env.DB.prepare(
			"SELECT checked_at, error FROM image_checks",
		).all<{ checked_at: string | null; error: string | null }>();
		expect(checked.results.length).toBeGreaterThan(0);
		expect(checked.results[0]?.checked_at).toBe(now.toISOString());

		// GitHub だけ失敗する(レジストリは同じく確認を記録する)
		await env.DB.prepare("DELETE FROM agent_release").run();
		await env.DB.prepare("DELETE FROM image_checks").run();
		const later = new Date(now.getTime() + 3600_000);
		const b: Fetcher = async (req) =>
			req.url.startsWith("https://api.github.com/")
				? Promise.reject(new TypeError("github down"))
				: new Response("", { status: 500 });
		await runHourly(env.DB, b, later);
		expect(await row()).toMatchObject({ error: "network" });
		const checked2 = await env.DB.prepare(
			"SELECT checked_at FROM image_checks",
		).all<{ checked_at: string | null }>();
		expect(checked2.results[0]?.checked_at).toBe(later.toISOString());
	});
});

describe("runHourly の片方が失敗したとき", () => {
	const now = new Date("2026-12-20T12:41:00.000Z");
	const fetcher: Fetcher = async () => new Response("", { status: 500 });

	it("Release の確認が失敗しても、レジストリの確認を動かし、例外を外に出さない", async () => {
		let imagesRan = false;
		let tagsAfterImages = false;
		await runHourly(env.DB, fetcher, now, 40, {}, undefined, {
			images: async () => {
				imagesRan = true;
				return { checked: 0, due: 0, used: 0 };
			},
			release: async () => {
				throw new Error("D1 down");
			},
			tags: async () => {
				tagsAfterImages = imagesRan;
				return { checked: 0, due: 0, used: 0 };
			},
		});
		expect(imagesRan).toBe(true);
		expect(tagsAfterImages).toBe(true);
	});

	it("レジストリとタグの確認が失敗しても、Release を確かめ、例外を外に出さない(同期的に投げても)", async () => {
		let releaseRan = false;
		await runHourly(env.DB, fetcher, now, 40, {}, undefined, {
			images: () => {
				throw new Error("boom");
			},
			release: async () => {
				releaseRan = true;
				return { requested: false, version: null, error: null };
			},
			tags: async () => {
				throw new Error("tags down");
			},
		});
		expect(releaseRan).toBe(true);
	});
});

describe("API の agent_release と agent_update", () => {
	let keys: Keys;
	let app: ReturnType<typeof testApp>;
	let token: string;

	beforeAll(async () => {
		keys = await makeKeys();
		app = testApp(keys);
		token = await sign(keys, userClaims);
	});

	const get = (path: string) =>
		app.request(path, { headers: { "Cf-Access-Jwt-Assertion": token } }, env);

	async function server(id: string, version: string) {
		await insertServer(id, `${id}.access`);
		const now = new Date().toISOString();
		await env.DB.prepare(
			`INSERT INTO snapshots (server_id, received_at, collected_at, schema_version, agent_version, hostname, os, kernel, arch,
			 uptime_sec, cpu_percent, load1, load5, load15, mem_total_bytes, mem_used_bytes, disks, errors)
			 VALUES (?1, ?2, ?2, 1, ?3, 'h', 'os', 'k', 'amd64', 1, 0, 0, 0, 0, 1, 1, '[]', '[]')`,
		)
			.bind(id, now, version)
			.run();
	}

	it("まだ確かめていなければ、agent_release も agent_update も null", async () => {
		await server("old", "0.1.0");
		const list = (await (
			await get("/api/servers")
		).json()) as ServerListResponse;
		expect(list.agent_release).toBeNull();
		expect(list.servers[0]?.snapshot?.agent_update).toBeNull();
	});

	it("古い版にだけ agent_update を付ける(同じ版、新しい版、dev には付けない)", async () => {
		await server("old", "0.1.0");
		await server("same", "0.1.1");
		await server("newer", "0.2.0");
		await server("dev", "dev");
		await checkAgentRelease(
			env.DB,
			github(() => json([rel("agent/v0.1.1")])).fetcher,
			new Date(),
		);

		const list = (await (
			await get("/api/servers")
		).json()) as ServerListResponse;
		expect(list.agent_release).toMatchObject({
			version: "0.1.1",
			stale: false,
			error: null,
		});
		const byId = Object.fromEntries(
			list.servers.map((s) => [s.id, s.snapshot?.agent_update]),
		);
		expect(byId).toEqual({ old: "0.1.1", same: null, newer: null, dev: null });

		const detail = (await (
			await get("/api/servers/old")
		).json()) as ServerDetailResponse;
		expect(detail.agent_release?.url).toBe(
			"https://github.com/f8924919/server-dashboard/releases/tag/agent/v0.1.1",
		);
		expect(detail.server.snapshot?.agent_update).toBe("0.1.1");
	});
});
