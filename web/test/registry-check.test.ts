// Cron のレジストリの照合と、API の判定(docs/spec/ingest-api.md の「コンテナの更新の判定」)。
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import hostOnly from "../../fixtures/ingest/v1/host-only.json";
import type {
	ContainerItem,
	ServerDetailResponse,
	ServerListResponse,
} from "../src/shared/api";
import {
	MAX_LOCAL_PER_REF,
	MISSING_RECHECK_MS,
	RECHECK_MS,
	REQUEST_BUDGET,
	RETENTION_MS,
	runImageChecks,
	SEEN_REFRESH_MS,
	SLOW_RECHECK_MS,
} from "../src/worker/registry/check";
import { runTagChecks } from "../src/worker/registry/tags";
import { dg, FakeRegistry, INDEX } from "./fake-registry";
import {
	insertServer,
	type Keys,
	makeKeys,
	serviceClaims,
	sign,
	testApp,
	userClaims,
} from "./helpers";

let keys: Keys;
let app: ReturnType<typeof testApp>;
let userToken: string;
const tokens: Record<string, string> = {};

const T0 = new Date("2026-12-17T03:41:00Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const HUB = "registry-1.docker.io";

// L: 手元の index、H: レジストリの index、P: arm64 の manifest、A: amd64 の manifest、C: config
const L = dg("1");
const H = dg("2");
const P_OLD = dg("3");
const P_NEW = dg("4");
const A_OLD = dg("5");
const A_NEW = dg("6");
const C_OLD = dg("7");
const C_NEW = dg("8");

beforeAll(async () => {
	keys = await makeKeys();
	app = testApp(keys);
	userToken = await sign(keys, userClaims);
	for (const id of ["rc-arm", "rc-amd", "rc-off"]) {
		await insertServer(id, `${id}.access`);
		tokens[id] = await sign(keys, serviceClaims(`${id}.access`));
	}
	await env.DB.prepare(
		"UPDATE servers SET enabled = 0 WHERE id = 'rc-off'",
	).run();
});

beforeEach(async () => {
	await env.DB.batch([
		env.DB.prepare("DELETE FROM snapshots"),
		env.DB.prepare("DELETE FROM image_checks"),
		env.DB.prepare("DELETE FROM manifest_platforms"),
	]);
});

type Item = Partial<Omit<ContainerItem, "update">>;

function container(over: Item = {}) {
	return {
		name: "web-1",
		compose_project: "p",
		compose_service: "web",
		image: "nginx",
		image_id: C_OLD,
		repo_digests: [`nginx@${L}`],
		state: "running",
		started_at: null,
		...over,
	};
}

async function ingest(server: string, arch: string, items: Item[]) {
	const p = structuredClone(hostOnly) as Record<string, unknown> & {
		host: { arch: string };
	};
	p.host.arch = arch;
	p.containers = {
		runtime: "docker",
		supported: true,
		items: items.map(container),
	};
	// 無効なサーバーは取り込みを拒むので、直接書く
	if (server === "rc-off") {
		await env.DB.prepare(
			`INSERT INTO snapshots (server_id, received_at, collected_at, schema_version, agent_version, hostname, os, kernel, arch, uptime_sec, cpu_percent, load1, load5, load15, mem_total_bytes, mem_used_bytes, disks, errors, containers_state, containers, containers_ok_at)
			VALUES ('rc-off', ?1, ?1, 1, 'x', 'h', 'o', 'k', ?2, 1, 1, 0, 0, 0, 1, 1, '[]', '[]', 'ok', ?3, ?1)`,
		)
			.bind(T0.toISOString(), arch, JSON.stringify(p.containers))
			.run();
		return;
	}
	const res = await app.request(
		"/api/ingest",
		{
			method: "POST",
			headers: {
				"Cf-Access-Jwt-Assertion": tokens[server] ?? "",
				"Content-Type": "application/json",
			},
			body: JSON.stringify(p),
		},
		env,
	);
	expect(res.status).toBe(200);
}

async function updates(id: string) {
	const res = await app.request(
		`/api/servers/${id}`,
		{ headers: { "Cf-Access-Jwt-Assertion": userToken } },
		env,
	);
	const body = (await res.json()) as ServerDetailResponse;
	const data = body.server.snapshot?.containers.data;
	if (!data) throw new Error("containers が無い");
	return data;
}

/** nginx:latest。手元は L(arm64 は P_OLD、amd64 は A_OLD)。 */
function registry(opts: { head: string; arm: string; amd?: string }) {
	const r = new FakeRegistry();
	r.tag(HUB, "library/nginx", "latest", opts.head);
	r.index(L, [
		["amd64", A_OLD],
		["arm64", P_OLD],
	]);
	r.index(opts.head === L ? L : opts.head, [
		["amd64", opts.amd ?? A_OLD],
		["arm64", opts.arm],
	]);
	r.manifest(P_OLD, C_OLD);
	r.manifest(P_NEW, C_NEW);
	return r;
}

describe("最新と更新あり(両側)", () => {
	it("タグが手元と同じなら最新で、GET を送らない", async () => {
		await ingest("rc-arm", "arm64", [{}]);
		const r = registry({ head: L, arm: P_OLD });
		await runImageChecks(env.DB, r.fetch, T0);
		expect(r.log.filter((l) => l.startsWith("GET https://registry-1"))).toEqual(
			[],
		);
		const d = await updates("rc-arm");
		expect(d.items[0]?.update.status).toBe("latest");
		expect(d.updates).toBe(0);
	});

	it("ログインの情報を渡すと、docker.io の token の要求にだけ付ける", async () => {
		await ingest("rc-arm", "arm64", [{}]);
		const r = registry({ head: L, arm: P_OLD });
		const seen: string[] = [];
		const inner = r.fetch;
		const fetcher: typeof r.fetch = (req) => {
			seen.push(
				`${new URL(req.url).hostname} ${req.headers.get("Authorization") ?? "-"}`,
			);
			return inner(req);
		};
		await runImageChecks(env.DB, fetcher, T0, undefined, {
			"docker.io": { username: "u", password: "p" },
		});
		expect(seen).toContain(`auth.docker.io Basic ${btoa("u:p")}`);
		expect(seen.filter((l) => l.includes("Basic"))).toHaveLength(1);
		expect((await updates("rc-arm")).items[0]?.update.status).toBe("latest");
	});

	it("ログインを拒まれても、匿名で取り直して最新にする(unauthorized にしない)", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		await ingest("rc-arm", "arm64", [{}]);
		const r = registry({ head: L, arm: P_OLD });
		const inner = r.fetch;
		const fetcher: typeof r.fetch = async (req) =>
			req.headers.get("Authorization")?.startsWith("Basic ")
				? new Response(null, { status: 403 })
				: inner(req);
		const res = await runImageChecks(env.DB, fetcher, T0, undefined, {
			"docker.io": { username: "u", password: "p" },
		});
		expect(res.checked).toBe(1);
		expect((await updates("rc-arm")).items[0]?.update.status).toBe("latest");
		expect(warn).toHaveBeenCalledTimes(1);
		warn.mockRestore();
	});

	it("ログインの情報があれば、拒まれたときの token の 1 回も最大の回数に数える", async () => {
		await ingest("rc-arm", "arm64", [{}]);
		const r = registry({ head: L, arm: P_OLD });
		// 匿名の HEAD、token、HEAD、index、手元の digest、config。ログインがあれば、さらに 1。
		const anonymousMax = 2 + 1 + 1 + MAX_LOCAL_PER_REF + 1;
		const res = await runImageChecks(env.DB, r.fetch, T0, anonymousMax, {
			"docker.io": { username: "u", password: "p" },
		});
		expect(res).toEqual({ checked: 0, due: 1, used: 0 });
		const anon = await runImageChecks(env.DB, r.fetch, T0, anonymousMax);
		expect(anon.checked).toBe(1);
	});

	it("ほかの arch だけが変わった(index だけが変わった)なら最新", async () => {
		await ingest("rc-arm", "arm64", [{}]);
		const r = registry({ head: H, arm: P_OLD, amd: A_NEW });
		await runImageChecks(env.DB, r.fetch, T0);
		expect((await updates("rc-arm")).items[0]?.update.status).toBe("latest");
	});

	it("同じ参照でも、arch ごとに判定する", async () => {
		await ingest("rc-arm", "arm64", [{}]);
		await ingest("rc-amd", "amd64", [{ image_id: dg("a") }]);
		// arm64 だけが新しい
		const r = registry({ head: H, arm: P_NEW });
		await runImageChecks(env.DB, r.fetch, T0);
		const arm = await updates("rc-arm");
		expect(arm.items[0]?.update.status).toBe("available");
		expect(arm.updates).toBe(1);
		expect((await updates("rc-amd")).items[0]?.update.status).toBe("latest");
		// index は arch が違っても 1 回だけ読む
		expect(r.count(`GET https://${HUB}/v2/library/nginx/manifests/${H}`)).toBe(
			1,
		);
	});

	it("一覧の並びで、コンテナの更新ありを「更新あり」に入れ、カードに数を出す", async () => {
		await ingest("rc-arm", "arm64", [{}]);
		await ingest("rc-amd", "amd64", []);
		await runImageChecks(env.DB, registry({ head: H, arm: P_NEW }).fetch, T0);
		const res = await app.request(
			"/api/servers",
			{ headers: { "Cf-Access-Jwt-Assertion": userToken } },
			env,
		);
		const body = (await res.json()) as ServerListResponse;
		const ids = body.servers.map((s) => s.id);
		expect(ids.indexOf("rc-arm")).toBeLessThan(ids.indexOf("rc-amd"));
		const card = body.servers.find((s) => s.id === "rc-arm");
		expect(card?.snapshot?.containers.data?.updates).toBe(1);
	});

	it("手元の digest がレジストリから消えたら、config で比べる(従来の保存方式)", async () => {
		await ingest("rc-arm", "arm64", [{ repo_digests: [`nginx@${dg("e")}`] }]);
		const r = registry({ head: H, arm: P_NEW });
		await runImageChecks(env.DB, r.fetch, T0);
		expect((await updates("rc-arm")).items[0]?.update.status).toBe("available");

		await ingest("rc-arm", "arm64", [
			{ repo_digests: [`nginx@${dg("e")}`], image_id: C_NEW },
		]);
		expect((await updates("rc-arm")).items[0]?.update.status).toBe("latest");
	});
});

describe("失敗の扱い", () => {
	it("タグが動いた後の GET が 429 なら、最新にせず、タグの digest は書く(B1)", async () => {
		await ingest("rc-arm", "arm64", [{}]);
		await runImageChecks(env.DB, registry({ head: L, arm: P_OLD }).fetch, T0);
		expect((await updates("rc-arm")).items[0]?.update.status).toBe("latest");

		const r = registry({ head: H, arm: P_NEW });
		r.failures.push({
			match: "/manifests/sha256:",
			status: 429,
			method: "GET",
		});
		await runImageChecks(env.DB, r.fetch, at(RECHECK_MS));
		const u = (await updates("rc-arm")).items[0]?.update;
		expect(u?.status).toBe("unknown");
		expect(u?.reason).toBe("レジストリの回数制限");
		const row = await env.DB.prepare(
			"SELECT head_digest, error FROM image_checks",
		).first<{ head_digest: string; error: string }>();
		expect(row).toEqual({ head_digest: H, error: "rate_limited" });
	});

	it("HEAD が失敗しても、前の成功の値で判定し、時刻と理由を添える", async () => {
		await ingest("rc-arm", "arm64", [{}]);
		await runImageChecks(env.DB, registry({ head: L, arm: P_OLD }).fetch, T0);
		const r = registry({ head: L, arm: P_OLD });
		r.failures.push({ match: "/manifests/latest", status: 500 });
		await runImageChecks(env.DB, r.fetch, at(RECHECK_MS));
		expect((await updates("rc-arm")).items[0]?.update).toEqual({
			newer: null,
			newer_note: null,
			status: "latest",
			reason: "レジストリの応答が不正",
			checked_at: T0.toISOString(),
		});
	});

	it("1 つの参照の失敗は、ほかの参照の確認を止めない", async () => {
		await ingest("rc-arm", "arm64", [
			{
				name: "a",
				image: "ghcr.io/x/private",
				repo_digests: [`ghcr.io/x/private@${L}`],
			},
			{ name: "b" },
		]);
		const r = registry({ head: L, arm: P_OLD });
		r.failures.push({ match: "ghcr.io/v2/x/private", status: 404 });
		const res = await runImageChecks(env.DB, r.fetch, T0);
		expect(res.checked).toBe(2);
		const items = (await updates("rc-arm")).items;
		expect(items.find((i) => i.name === "b")?.update.status).toBe("latest");
		expect(items.find((i) => i.name === "a")?.update.reason).toBe(
			"レジストリに見つからない",
		);
	});
});

describe("確かめる時期と予算", () => {
	it("50 分たつまでは確かめ直さない。not_found は 24 時間", async () => {
		await ingest("rc-arm", "arm64", [
			{},
			{
				name: "x",
				image: "ghcr.io/x/gone",
				repo_digests: [`ghcr.io/x/gone@${L}`],
			},
		]);
		const r = registry({ head: L, arm: P_OLD });
		r.failures.push({ match: "ghcr.io/v2/x/gone", status: 404 });
		expect((await runImageChecks(env.DB, r.fetch, T0)).checked).toBe(2);
		expect(
			(await runImageChecks(env.DB, r.fetch, at(RECHECK_MS - 1))).checked,
		).toBe(0);
		expect(
			(await runImageChecks(env.DB, r.fetch, at(RECHECK_MS))).checked,
		).toBe(1);
		expect(
			(await runImageChecks(env.DB, r.fetch, at(SLOW_RECHECK_MS))).checked,
		).toBe(2);
	});

	it("予算を超えず、残りは次の回に、まだ確かめていないものを先に", async () => {
		const items = Array.from({ length: 25 }, (_, i) => ({
			name: `c${i}`,
			image: `ghcr.io/x/app${i}`,
			repo_digests: [`ghcr.io/x/app${i}@${L}`],
		}));
		await ingest("rc-arm", "arm64", items);
		const r = new FakeRegistry();
		for (let i = 0; i < 25; i++) r.tag("ghcr.io", `x/app${i}`, "latest", L);
		r.index(L, [["arm64", P_OLD]]);

		const first = await runImageChecks(env.DB, r.fetch, T0);
		expect(first.used).toBeLessThanOrEqual(REQUEST_BUDGET);
		expect(first.checked).toBeGreaterThan(0);
		expect(first.checked).toBeLessThan(25);
		const second = await runImageChecks(env.DB, r.fetch, at(60_000));
		expect(second.checked).toBe(25 - first.checked);
		expect(second.used).toBeLessThanOrEqual(REQUEST_BUDGET);
	});

	it("1 つの参照で調べる手元の digest は、1 回に MAX_LOCAL_PER_REF まで", async () => {
		const many = Array.from({ length: MAX_LOCAL_PER_REF + 2 }, (_, i) =>
			dg(String.fromCharCode(97 + i)),
		);
		await ingest("rc-arm", "arm64", [
			{ repo_digests: many.map((d) => `nginx@${d}`) },
		]);
		const r = registry({ head: H, arm: P_NEW });
		await runImageChecks(env.DB, r.fetch, T0);
		const n = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM manifest_platforms",
		).first<{ n: number }>();
		expect(n?.n).toBe(MAX_LOCAL_PER_REF);
	});
});

describe("集める対象と片付け", () => {
	it("無効なサーバー、手元でビルド、対象外のレジストリは問い合わせない", async () => {
		await ingest("rc-off", "arm64", [{ image: "ghcr.io/x/off" }]);
		await ingest("rc-arm", "arm64", [
			{ name: "local", repo_digests: [] },
			{
				name: "quay",
				image: "quay.io/x/y",
				repo_digests: [`quay.io/x/y@${L}`],
			},
		]);
		const r = new FakeRegistry();
		const res = await runImageChecks(env.DB, r.fetch, T0);
		expect(res.due).toBe(0);
		expect(r.log).toEqual([]);
	});

	it("使われなくなって 7 日たった行を消す", async () => {
		await ingest("rc-arm", "arm64", [{}]);
		await runImageChecks(env.DB, registry({ head: H, arm: P_NEW }).fetch, T0);
		await ingest("rc-arm", "arm64", []);
		await runImageChecks(
			env.DB,
			new FakeRegistry().fetch,
			at(RETENTION_MS - 1),
		);
		const before = await env.DB.prepare(
			"SELECT (SELECT COUNT(*) FROM image_checks) + (SELECT COUNT(*) FROM manifest_platforms) AS n",
		).first<{ n: number }>();
		expect(before?.n).toBe(2);
		await runImageChecks(
			env.DB,
			new FakeRegistry().fetch,
			at(RETENTION_MS + 1),
		);
		const after = await env.DB.prepare(
			"SELECT (SELECT COUNT(*) FROM image_checks) + (SELECT COUNT(*) FROM manifest_platforms) AS n",
		).first<{ n: number }>();
		expect(after?.n).toBe(0);
	});
});

describe("評価の指摘(実装後)", () => {
	it("manifest だけが変わり config が同じなら、config を取って最新にする(C4)", async () => {
		await ingest("rc-arm", "arm64", [{}]);
		const r = registry({ head: H, arm: P_NEW });
		r.manifest(P_NEW, C_OLD); // 中身は同じ
		await runImageChecks(env.DB, r.fetch, T0);
		expect((await updates("rc-arm")).items[0]?.update.status).toBe("latest");
		expect(
			r.count(`GET https://${HUB}/v2/library/nginx/manifests/${P_NEW}`),
		).toBe(1);
	});

	it("非公開か存在しない参照は後ろに回し、ほかの参照の確認を止めない(C3)", async () => {
		await ingest("rc-arm", "arm64", [
			{
				name: "a",
				image: "ghcr.io/x/gone",
				repo_digests: [`ghcr.io/x/gone@${L}`],
			},
			{ name: "b" },
		]);
		const r = registry({ head: L, arm: P_OLD });
		r.failures.push({ match: "ghcr.io/v2/x/gone", status: 404 });
		await runImageChecks(env.DB, r.fetch, T0);
		// 1 日後、どちらも期限が来ているが、予算は 1 つ分だけ。古い 404 の行より、ほかの行を先に。
		const res = await runImageChecks(env.DB, r.fetch, at(SLOW_RECHECK_MS), 8);
		expect(res.checked).toBe(1);
		const row = await env.DB.prepare(
			"SELECT checked_at FROM image_checks WHERE ref LIKE 'docker.io/%'",
		).first<{ checked_at: string }>();
		expect(row?.checked_at).toBe(at(SLOW_RECHECK_MS).toISOString());
	});

	it("429 を返したレジストリには、その回はもう送らない(S3)", async () => {
		await ingest("rc-arm", "arm64", [
			{ name: "a" },
			{ name: "b", image: "redis", repo_digests: [`redis@${L}`] },
		]);
		const r = registry({ head: L, arm: P_OLD });
		r.failures.push({ match: HUB, status: 429 });
		await runImageChecks(env.DB, r.fetch, T0);
		expect(r.count(HUB)).toBe(1);
	});

	it("Content-Type が無くても、本文で index を見分ける(S4)", async () => {
		await ingest("rc-arm", "arm64", [{}]);
		const r = registry({ head: H, arm: P_OLD, amd: A_NEW });
		r.noContentType = true;
		await runImageChecks(env.DB, r.fetch, T0);
		expect((await updates("rc-arm")).items[0]?.update.status).toBe("latest");
	});
});

describe("手元の digest がレジストリに無いとき", () => {
	const missing = async () => {
		await ingest("rc-arm", "arm64", [{ image_id: L }]);
		const r = registry({ head: H, arm: P_NEW });
		r.failures.push({ match: L, status: 404 });
		await runImageChecks(env.DB, r.fetch, T0);
		expect((await updates("rc-arm")).items[0]?.update.status).toBe("unknown");
		r.log = [];
		return r;
	};

	it("一時的な 404 なら、24 時間後に確かめ直して更新ありにする", async () => {
		const r = await missing();
		r.failures = [];
		await runImageChecks(env.DB, r.fetch, at(MISSING_RECHECK_MS - 1));
		expect(r.count(L)).toBe(0);
		await runImageChecks(env.DB, r.fetch, at(MISSING_RECHECK_MS * 2));
		expect(r.count(L)).toBe(1);
		expect((await updates("rc-arm")).items[0]?.update.status).toBe("available");
		// 取れた後は、もう取りに行かない。
		await runImageChecks(env.DB, r.fetch, at(MISSING_RECHECK_MS * 4));
		expect(r.count(L)).toBe(1);
	});

	it("無いままなら、確かめ直した時刻から数えて 24 時間は取りに行かない", async () => {
		const r = await missing();
		await runImageChecks(env.DB, r.fetch, at(MISSING_RECHECK_MS));
		await runImageChecks(env.DB, r.fetch, at(MISSING_RECHECK_MS + 3600_000));
		expect(r.count(L)).toBe(1);
	});
});

describe("1 つの参照の異常が、ほかの参照の確認を止めない", () => {
	const two = () =>
		ingest("rc-arm", "arm64", [
			{ name: "bad", image: "bad/x", repo_digests: [`bad/x@${L}`] },
			{ name: "ok" },
		]);
	const errors = async () => {
		const { results } = await env.DB.prepare(
			"SELECT ref, error, checked_at FROM image_checks ORDER BY ref",
		).all<{ ref: string; error: string | null; checked_at: string | null }>();
		return results.map((x) => [x.ref, x.error, x.checked_at]);
	};

	it("index の manifests に null が混ざっている", async () => {
		await two();
		const r = registry({ head: L, arm: P_OLD });
		r.tag(HUB, "bad/x", "latest", H);
		r.blobs.set(H, { mediaType: INDEX, body: { manifests: [null] } });
		await runImageChecks(env.DB, r.fetch, T0);
		expect(await errors()).toEqual([
			["docker.io/bad/x:latest", "no_platform", T0.toISOString()],
			["docker.io/library/nginx:latest", null, T0.toISOString()],
		]);
	});

	it("想定外の例外が起きた", async () => {
		await two();
		const r = registry({ head: L, arm: P_OLD });
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const fetcher: typeof r.fetch = async (req) => {
			if (!req.url.includes("/v2/bad/x/")) return r.fetch(req);
			return {
				get status(): number {
					throw new TypeError("想定外");
				},
			} as Response;
		};
		await runImageChecks(env.DB, fetcher, T0);
		expect(log).toHaveBeenCalledOnce();
		log.mockRestore();
		expect(await errors()).toEqual([
			["docker.io/bad/x:latest", "http", T0.toISOString()],
			["docker.io/library/nginx:latest", null, T0.toISOString()],
		]);
	});
});

describe("1 台が大量に送っても、ほかのサーバーの確認を止めない", () => {
	const HOUR = 3600_000;
	const NAMES = Array.from({ length: 6 }, (_, i) => `ok/app${i}`);
	/** 毎時、別の名前のイメージを 300 個送る。 */
	const flood = (h: number) =>
		Array.from({ length: 300 }, (_, i) => ({
			name: `c${i}`,
			image: `x/f${h}-${i}:1.0`,
			repo_digests: [`x/f${h}-${i}@${dg("9")}`],
		}));
	const count = async (sql: string) =>
		(await env.DB.prepare(sql).first<{ n: number }>())?.n ?? 0;

	for (const [name, real] of [
		["存在しないイメージ", false],
		["実在するイメージ", true],
	] as const) {
		it(`${name}: 照合もタグの確認も進み、表が膨らまない`, async () => {
			await env.DB.prepare("DELETE FROM image_tags").run();
			const r = registry({ head: L, arm: P_OLD });
			for (const n of NAMES) {
				r.tag(HUB, n, "1.0", L);
				r.lists.set(`${HUB}/${n}`, ["1.0", "1.1"]);
			}
			await ingest(
				"rc-arm",
				"arm64",
				NAMES.map((n) => ({
					name: n,
					image: `${n}:1.0`,
					repo_digests: [`${n}@${L}`],
				})),
			);
			for (let h = 0; h < 8; h++) {
				const items = flood(h);
				if (real) {
					for (const i of items) {
						const repo = i.image.replace(":1.0", "");
						r.tag(HUB, repo, "1.0", H);
						r.lists.set(`${HUB}/${repo}`, ["1.0"]);
					}
				}
				await ingest("rc-amd", "amd64", items);
				const now = at(h * HOUR);
				const res = await runImageChecks(env.DB, r.fetch, now);
				expect(res.used).toBeLessThanOrEqual(REQUEST_BUDGET);
				await runTagChecks(env.DB, r.fetch, now);
				// ほかのサーバーの参照は、毎時すべて確かめている。
				expect(
					await count(
						`SELECT COUNT(*) AS n FROM image_checks WHERE ref LIKE '%/ok/%' AND checked_at = '${now.toISOString()}'`,
					),
				).toBe(NAMES.length);
			}
			expect(
				await count(
					"SELECT COUNT(*) AS n FROM image_tags WHERE ref LIKE '%/ok/%' AND newer = '1.1'",
				),
			).toBe(NAMES.length);
			// 送られた 2400 個のうち、確かめたものだけが残る。
			expect(
				await count("SELECT COUNT(*) AS n FROM image_checks"),
			).toBeLessThan(8 * REQUEST_BUDGET);
		});
	}

	it("版付きの参照を大量に送られても、ほかのサーバーのタグを確かめる", async () => {
		await env.DB.prepare("DELETE FROM image_tags").run();
		const r = new FakeRegistry();
		const put = (repo: string, arch: string) => {
			r.lists.set(`${HUB}/${repo}`, ["1.0", "1.1"]);
			return env.DB.prepare(
				"INSERT INTO image_checks (ref, arch, head_digest, checked_at, seen_at) VALUES (?1, ?2, 'sha256:x', ?3, ?3)",
			).bind(`docker.io/${repo}:1.0`, arch, T0.toISOString());
		};
		const evil = Array.from({ length: 40 }, (_, i) => `evil/app${i}`);
		await env.DB.batch([
			...evil.map((n) => put(n, "amd64")),
			put("ok/app", "arm64"),
			// 前に確かめたことがあるので、due の並びでは後ろになる。
			env.DB.prepare(
				"INSERT INTO image_tags (ref, comparable, checked_at) VALUES ('docker.io/ok/app:1.0', 0, ?1)",
			).bind(at(-48 * HOUR).toISOString()),
		]);
		const items = (names: string[]) =>
			names.map((n) => ({
				name: n,
				image: `${n}:1.0`,
				repo_digests: [`${n}@${L}`],
			}));
		await ingest("rc-amd", "amd64", items(evil));
		await ingest("rc-arm", "arm64", items(["ok/app"]));
		await runTagChecks(env.DB, r.fetch, T0);
		await runTagChecks(env.DB, r.fetch, at(HOUR));
		expect(
			await count(
				"SELECT COUNT(*) AS n FROM image_tags WHERE ref = 'docker.io/ok/app:1.0' AND newer = '1.1'",
			),
		).toBe(1);
	});

	it("同じイメージに架空の digest を大量に付けられても、ほかのサーバーの digest を調べる", async () => {
		const fake = (h: number, i: number) =>
			`sha256:${(h * 1000 + i).toString(16).padStart(64, "f")}`;
		const r = registry({ head: H, arm: P_NEW });
		await ingest("rc-arm", "arm64", [{ image_id: L }]);
		for (let h = 0; h < 2; h++) {
			await ingest(
				"rc-amd",
				"arm64",
				Array.from({ length: 50 }, (_, i) => ({
					name: `c${i}`,
					repo_digests: [`nginx@${fake(h, i)}`],
				})),
			);
			await runImageChecks(env.DB, r.fetch, at(h * HOUR));
		}
		expect((await updates("rc-arm")).items[0]?.update.status).toBe("available");
	});
});

describe("参照の行", () => {
	const rows = async () =>
		(
			await env.DB.prepare(
				"SELECT ref, seen_at FROM image_checks UNION ALL SELECT digest, seen_at FROM manifest_platforms",
			).all<{ ref: string; seen_at: string }>()
		).results;

	it("確かめるまで行を作らず、確認待ちと出す", async () => {
		await ingest("rc-arm", "arm64", [{}]);
		const res = await runImageChecks(
			env.DB,
			registry({ head: H, arm: P_NEW }).fetch,
			T0,
			0,
		);
		expect(res).toMatchObject({ checked: 0, due: 1 });
		expect(await rows()).toEqual([]);
		expect((await updates("rc-arm")).items[0]?.update.status).toBe("pending");
	});

	it("使われている行の seen_at は、12 時間ごとに書き直す", async () => {
		await ingest("rc-arm", "arm64", [{ image_id: L }]);
		const r = registry({ head: H, arm: P_NEW });
		const seen = async (ms: number) => {
			await runImageChecks(env.DB, r.fetch, at(ms));
			const got = await rows();
			expect(got).toHaveLength(2);
			return new Set(got.map((x) => x.seen_at));
		};
		expect(await seen(0)).toEqual(new Set([T0.toISOString()]));
		expect(await seen(SEEN_REFRESH_MS)).toEqual(new Set([T0.toISOString()]));
		const later = SEEN_REFRESH_MS + 3600_000;
		expect(await seen(later)).toEqual(new Set([at(later).toISOString()]));
	});
});
