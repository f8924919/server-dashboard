import {
	createExecutionContext,
	createScheduledController,
	waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import oldFailures from "../../fixtures/ingest/v1/agent-0.1.0/failures.json";
import oldFull from "../../fixtures/ingest/v1/agent-0.1.0/full.json";
import v011Failures from "../../fixtures/ingest/v1/agent-0.1.1/failures.json";
import v011Full from "../../fixtures/ingest/v1/agent-0.1.1/full.json";
import v020Failures from "../../fixtures/ingest/v1/agent-0.2.0/failures.json";
import v020Full from "../../fixtures/ingest/v1/agent-0.2.0/full.json";
import v030Failures from "../../fixtures/ingest/v1/agent-0.3.0/failures.json";
import v030Full from "../../fixtures/ingest/v1/agent-0.3.0/full.json";
import containersEdge from "../../fixtures/ingest/v1/containers-edge.json";
import dockerPartial from "../../fixtures/ingest/v1/docker-partial.json";
import failures from "../../fixtures/ingest/v1/failures.json";
import full from "../../fixtures/ingest/v1/full.json";
import hostOnly from "../../fixtures/ingest/v1/host-only.json";
import podman from "../../fixtures/ingest/v1/podman-unsupported.json";
import runtimeNone from "../../fixtures/ingest/v1/runtime-none.json";
import { CRONS } from "../src/worker/cron";
import worker from "../src/worker/index";
import { LIMITS } from "../src/worker/ingest/schema";
import { METRICS_RETENTION_MS, pruneMetrics } from "../src/worker/ingest/store";
import {
	insertServer,
	type Keys,
	makeKeys,
	serviceClaims,
	sign,
	testApp,
} from "./helpers";

let keys: Keys;
let app: ReturnType<typeof testApp>;
let token: string;

beforeAll(async () => {
	keys = await makeKeys();
	app = testApp(keys);
	await insertServer("srv-1", "client-1.access");
	token = await sign(keys, serviceClaims("client-1.access"));
});

function post(body: BodyInit | null, headers: Record<string, string> = {}) {
	return app.request(
		"/api/ingest",
		{
			method: "POST",
			headers: {
				"Cf-Access-Jwt-Assertion": token,
				"Content-Type": "application/json",
				...headers,
			},
			body,
		},
		env,
	);
}

const json = (v: unknown) => JSON.stringify(v);
const clone = <T>(v: T): T => structuredClone(v);

async function snapshot() {
	return env.DB.prepare(
		"SELECT * FROM snapshots WHERE server_id = 'srv-1'",
	).first<Record<string, unknown>>();
}

describe("受け付ける(fixtures)", () => {
	it.each([
		["host-only", hostOnly],
		["full(知らない項目を含む)", full],
		["failures(packages と containers が null)", failures],
		["agent-0.1.0/full(health と systemd が無い)", oldFull],
		["agent-0.1.0/failures", oldFailures],
		["agent-0.1.1/full(0.2.0 で足した項目が無い)", v011Full],
		["agent-0.1.1/failures", v011Failures],
		["agent-0.2.0/full(listeners が無い)", v020Full],
		["agent-0.2.0/failures", v020Failures],
		["agent-0.3.0/full", v030Full],
		["agent-0.3.0/failures", v030Failures],
		["docker-partial(詳細を取れないコンテナがある)", dockerPartial],
		["podman-unsupported", podman],
		["runtime-none", runtimeNone],
		[
			"containers-edge(sha256 の image、ナノ秒の時刻、started_at null)",
			containersEdge,
		],
	])("%s は 200 で、応答の形が仕様どおり", async (_name, fixture) => {
		const res = await post(json(fixture));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			accepted: true,
			next_interval_sec: 300,
			commands: [],
		});
	});

	it("snapshots は 1 サーバー 1 行で上書きされ、metrics は受信ごとに増える", async () => {
		const before = Date.now();
		await post(
			json({ ...hostOnly, host: { ...hostOnly.host, hostname: "first" } }),
		);
		await post(
			json({ ...hostOnly, host: { ...hostOnly.host, hostname: "second" } }),
		);

		const rows = await env.DB.prepare(
			"SELECT hostname FROM snapshots WHERE server_id = 'srv-1'",
		).all();
		expect(rows.results).toEqual([{ hostname: "second" }]);

		const s = await snapshot();
		expect(s).toMatchObject({
			collected_at: hostOnly.collected_at,
			schema_version: 1,
			agent_version: "0.1.0",
			os: hostOnly.host.os,
			uptime_sec: hostOnly.host.uptime_sec,
			reboot_required: 0,
			cpu_percent: 7.5,
			load1: 0.12,
			load5: 0.2,
			load15: 0.18,
			mem_total_bytes: hostOnly.resources.mem_total_bytes,
			mem_used_bytes: hostOnly.resources.mem_used_bytes,
		});
		expect(JSON.parse(String(s?.disks))).toEqual(hostOnly.resources.disks);
		// received_at は Worker の時刻(サーバーの collected_at ではない)。
		const received = Date.parse(String(s?.received_at));
		expect(received).toBeGreaterThanOrEqual(before - 1000);
		expect(received).toBeLessThanOrEqual(Date.now() + 1000);

		const m = await env.DB.prepare(
			"SELECT COUNT(*) AS n, MAX(disk_used_max_ratio) AS r FROM metrics WHERE server_id = 'srv-1'",
		).first<{ n: number; r: number }>();
		expect(m?.n).toBeGreaterThanOrEqual(2);
		expect(m?.r).toBeCloseTo(314572800 / 1063256064, 6);
	});

	it("reboot_required の null と errors を保存する", async () => {
		await post(json(failures));
		const s = await snapshot();
		expect(s?.reboot_required).toBeNull();
		expect(JSON.parse(String(s?.errors))).toEqual(failures.errors);
	});
});

describe("拒否する", () => {
	it("Content-Type が JSON でなければ 415", async () => {
		expect(
			(await post(json(hostOnly), { "Content-Type": "text/plain" })).status,
		).toBe(415);
	});

	it("Content-Length が上限を超えれば 413(本文を読む前)", async () => {
		const res = await post(json(hostOnly), {
			"Content-Length": String(LIMITS.maxBodyBytes + 1),
		});
		expect(res.status).toBe(413);
	});

	it("Content-Length が無く、実際の本文が上限を超えれば 413", async () => {
		const big = new TextEncoder().encode(" ".repeat(LIMITS.maxBodyBytes + 1));
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(big);
				controller.close();
			},
		});
		expect((await post(stream)).status).toBe(413);
	});

	it("壊れた JSON は 400 invalid_json", async () => {
		const res = await post("{not json");
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: "invalid_json" });
	});

	it.each([[2], [0], ["1"], [null]])(
		"schema_version %j は 400 unsupported_schema_version",
		async (v) => {
			const res = await post(json({ ...hostOnly, schema_version: v }));
			expect(res.status).toBe(400);
			expect(await res.json()).toEqual({ error: "unsupported_schema_version" });
		},
	);

	const cases: [string, (p: typeof full) => void][] = [
		["host が無い", (p) => delete (p as Partial<typeof full>).host],
		["resources が無い", (p) => delete (p as Partial<typeof full>).resources],
		["cpu_percent が 100 を超える", (p) => (p.resources.cpu_percent = 100.1)],
		["cpu_percent が負", (p) => (p.resources.cpu_percent = -1)],
		["load が 2 つ", (p) => (p.resources.load = [1, 2])],
		["load が負", (p) => (p.resources.load = [-0.1, 0, 0])],
		["バイトが負", (p) => (p.resources.mem_used_bytes = -1)],
		["バイトが小数", (p) => (p.resources.mem_total_bytes = 1.5)],
		[
			"バイトが安全な整数を超える",
			(p) => (p.resources.mem_total_bytes = Number.MAX_SAFE_INTEGER + 2),
		],
		["uptime_sec が負", (p) => (p.host.uptime_sec = -1)],
		["hostname が長すぎる", (p) => (p.host.hostname = "h".repeat(254))],
		["agent_version が長すぎる", (p) => (p.agent_version = "v".repeat(65))],
		[
			"collected_at が RFC 3339 でない",
			(p) => (p.collected_at = "2026/12/17 03:00"),
		],
		[
			"reboot_required が文字列",
			(p) => ((p.host as { reboot_required: unknown }).reboot_required = "yes"),
		],
		[
			"disks が上限を超える",
			(p) =>
				(p.resources.disks = Array.from({ length: LIMITS.disks + 1 }, () => ({
					mount: "/x",
					total_bytes: 1,
					used_bytes: 0,
					inodes_total: null,
					inodes_used: null,
				}))),
		],
		[
			"errors が上限を超える",
			(p) =>
				((p as { errors?: unknown }).errors = Array.from(
					{ length: LIMITS.errors + 1 },
					() => ({
						source: "x",
						message: "y",
					}),
				)),
		],
		[
			"podman で supported が true",
			(p) =>
				(p.containers = {
					runtime: "podman",
					supported: true,
					items: [],
				} as never),
		],
		[
			"none で items がある",
			(p) =>
				(p.containers = {
					...runtimeNone.containers,
					items: clone(full.containers.items),
				} as never),
		],
		[
			"runtime が未知",
			(p) =>
				(p.containers = {
					runtime: "lxc",
					supported: false,
					items: [],
				} as never),
		],
		["packages.manager が未知", (p) => (p.packages.manager = "pacman")],
	];

	it.each(cases)("%s なら 400 invalid_payload", async (_name, mutate) => {
		const p = clone(full);
		mutate(p);
		const res = await post(json(p));
		expect(res.status).toBe(400);
		const body = await res.json<{ error: string; issues: unknown[] }>();
		expect(body.error).toBe("invalid_payload");
		expect(body.issues.length).toBeGreaterThan(0);
		expect(body.issues.length).toBeLessThanOrEqual(LIMITS.maxIssues);
	});

	it("拒否した本文は、前回の snapshots を変えない", async () => {
		await post(
			json({ ...hostOnly, host: { ...hostOnly.host, hostname: "kept" } }),
		);
		const bad = clone(hostOnly);
		bad.host.hostname = "overwritten";
		bad.resources.cpu_percent = 200;
		expect((await post(json(bad))).status).toBe(400);
		expect((await snapshot())?.hostname).toBe("kept");
	});
});

describe("metrics の削除(Cron)", () => {
	async function insertMetric(receivedAt: string) {
		await env.DB.prepare(
			"INSERT INTO metrics (server_id, received_at, cpu_percent, mem_used_bytes, mem_total_bytes) VALUES ('srv-1', ?, 1, 1, 2)",
		)
			.bind(receivedAt)
			.run();
	}

	it("7 日より古い行だけを消す(境界ちょうどは残す)", async () => {
		await env.DB.prepare("DELETE FROM metrics").run();
		const now = new Date("2026-12-20T00:00:00.000Z");
		const boundary = new Date(now.getTime() - METRICS_RETENTION_MS);
		await insertMetric(new Date(boundary.getTime() - 1).toISOString());
		await insertMetric(boundary.toISOString());
		await insertMetric(new Date(boundary.getTime() + 1).toISOString());

		await pruneMetrics(env.DB, now);

		const rows = await env.DB.prepare(
			"SELECT received_at FROM metrics ORDER BY received_at",
		).all();
		expect(rows.results).toEqual([
			{ received_at: boundary.toISOString() },
			{ received_at: new Date(boundary.getTime() + 1).toISOString() },
		]);
	});

	it("本番の入口の scheduled が、古い行を消す", async () => {
		await env.DB.prepare("DELETE FROM metrics").run();
		await insertMetric("2000-01-01T00:00:00.000Z");
		await insertMetric(new Date().toISOString());

		const ctx = createExecutionContext();
		await worker.scheduled(
			createScheduledController({ cron: CRONS.pruneMetrics }),
			env,
			ctx,
		);
		await waitOnExecutionContext(ctx);

		const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM metrics").first<{
			n: number;
		}>();
		expect(n?.n).toBe(1);
	});
});
