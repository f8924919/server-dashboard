import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type {
	ServerDetailResponse,
	ServerListResponse,
} from "../src/shared/api";
import { STALE_AFTER_SEC, statusOf } from "../src/worker/api/servers";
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

beforeAll(async () => {
	keys = await makeKeys();
	app = testApp(keys);
	userToken = await sign(keys, userClaims);
});

function get(path: string, token = userToken) {
	return app.request(
		path,
		{ headers: { "Cf-Access-Jwt-Assertion": token } },
		env,
	);
}

async function insertSnapshot(
	serverId: string,
	receivedAt: string,
	over: Record<string, unknown> = {},
) {
	const row: Record<string, unknown> = {
		server_id: serverId,
		received_at: receivedAt,
		collected_at: "2026-12-17T03:00:00Z",
		schema_version: 1,
		agent_version: "0.1.0",
		hostname: `host-${serverId}`,
		os: "AlmaLinux 9.5",
		kernel: "5.14.0",
		arch: "amd64",
		uptime_sec: 3600,
		reboot_required: null,
		cpu_percent: 12.5,
		load1: 0.1,
		load5: 0.2,
		load15: 0.3,
		mem_total_bytes: 1000,
		mem_used_bytes: 250,
		disks: JSON.stringify([
			{ mount: "/", total_bytes: 100, used_bytes: 40 },
			{ mount: "/boot", total_bytes: 10, used_bytes: 9 },
		]),
		errors: JSON.stringify([{ source: "reboot", message: "x" }]),
		...over,
	};
	const cols = Object.keys(row);
	await env.DB.prepare(
		`INSERT INTO snapshots (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`,
	)
		.bind(...Object.values(row))
		.run();
}

const ago = (sec: number) => new Date(Date.now() - sec * 1000).toISOString();

beforeEach(async () => {
	await env.DB.batch([
		env.DB.prepare("DELETE FROM snapshots"),
		env.DB.prepare("DELETE FROM servers"),
	]);
});

describe("Online と Stale の判定", () => {
	const now = new Date("2026-12-17T12:00:00.000Z");
	const at = (ms: number) => new Date(now.getTime() - ms).toISOString();

	it("送信間隔の 3 倍ちょうどは Online、それを超えたら Stale", () => {
		expect(STALE_AFTER_SEC).toBe(900);
		expect(statusOf(at(0), now)).toBe("online");
		expect(statusOf(at(900_000), now)).toBe("online");
		expect(statusOf(at(900_001), now)).toBe("stale");
	});

	it("一度も受信していなければ never", () => {
		expect(statusOf(null, now)).toBe("never");
	});

	it("タイムゾーン付きの時刻も UTC として比べる", () => {
		expect(statusOf("2026-12-17T20:50:00+09:00", now)).toBe("online"); // 10 分前
		expect(statusOf("2026-12-17T20:40:00+09:00", now)).toBe("stale"); // 20 分前
	});
});

describe("GET /api/servers", () => {
	it("Stale、未受信、Online の順で、同じ区分は表示名の順。無効化したサーバーは出さない", async () => {
		await insertServer("a", "a.access");
		await insertServer("b", "b.access");
		await insertServer("c", "c.access");
		await insertServer("d", "d.access");
		await insertServer("e", "e.access", false);
		await env.DB.prepare(
			"UPDATE servers SET display_name = CASE id WHEN 'a' THEN 'web' WHEN 'b' THEN 'alma' WHEN 'c' THEN 'vps' WHEN 'd' THEN 'nas' ELSE 'off' END",
		).run();
		await insertSnapshot("a", ago(60)); // web: online
		await insertSnapshot("b", ago(60)); // alma: online
		await insertSnapshot("c", ago(STALE_AFTER_SEC + 60)); // vps: stale
		await insertSnapshot("e", ago(60)); // 無効

		const res = await get("/api/servers");
		expect(res.status).toBe(200);
		const body = await res.json<ServerListResponse>();
		expect(body.stale_after_sec).toBe(900);
		expect(body.servers.map((s) => [s.display_name, s.status])).toEqual([
			["vps", "stale"],
			["nas", "never"],
			["alma", "online"],
			["web", "online"],
		]);
		expect(body.servers.find((s) => s.id === "d")?.snapshot).toBeNull();
	});

	it("スナップショットの要約: ディスクの最大の使用率、エラーの数、load", async () => {
		await insertServer("a", "a.access");
		await insertSnapshot("a", ago(10), { reboot_required: 1 });
		const body = await (await get("/api/servers")).json<ServerListResponse>();
		const snap = body.servers[0]?.snapshot;
		expect(snap).toMatchObject({
			hostname: "host-a",
			reboot_required: true,
			load: [0.1, 0.2, 0.3],
			error_count: 1,
		});
		expect(snap?.disk_used_max_ratio).toBeCloseTo(0.9, 10);
	});

	it("サーバー(Service Token)は 403", async () => {
		await insertServer("a", "a.access");
		const res = await get(
			"/api/servers",
			await sign(keys, serviceClaims("a.access")),
		);
		expect(res.status).toBe(403);
	});
});

describe("GET /api/servers/:id", () => {
	it("ディスクとエラーの一覧を返す", async () => {
		await insertServer("a", "a.access");
		await insertSnapshot("a", ago(10));
		const res = await get("/api/servers/a");
		expect(res.status).toBe(200);
		const body = await res.json<ServerDetailResponse>();
		expect(body.server.status).toBe("online");
		expect(body.server.snapshot?.disks).toHaveLength(2);
		expect(body.server.snapshot?.errors).toEqual([
			{ source: "reboot", message: "x" },
		]);
	});

	it("未受信のサーバーは snapshot が null", async () => {
		await insertServer("a", "a.access");
		const body = await (
			await get("/api/servers/a")
		).json<ServerDetailResponse>();
		expect(body.server.status).toBe("never");
		expect(body.server.snapshot).toBeNull();
	});

	it("存在しない、または無効化したサーバーは 404", async () => {
		await insertServer("off", "off.access", false);
		expect((await get("/api/servers/nope")).status).toBe(404);
		expect((await get("/api/servers/off")).status).toBe(404);
	});

	it("サーバー(Service Token)は 403", async () => {
		await insertServer("a", "a.access");
		const res = await get(
			"/api/servers/a",
			await sign(keys, serviceClaims("a.access")),
		);
		expect(res.status).toBe(403);
	});
});
