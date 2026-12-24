// 0.2.0 で足した項目(スワップ、inode、時計、自動更新、ログイン、ネットワーク)の保存と表示。
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import v010 from "../../fixtures/ingest/v1/agent-0.1.0/full.json";
import v011 from "../../fixtures/ingest/v1/agent-0.1.1/full.json";
import failures from "../../fixtures/ingest/v1/failures.json";
import full from "../../fixtures/ingest/v1/full.json";
import type {
	ServerDetailResponse,
	ServerListResponse,
} from "../src/shared/api";
import { clockSkew } from "../src/shared/clock";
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
let n = 0;

beforeAll(async () => {
	keys = await makeKeys();
	app = testApp(keys);
	userToken = await sign(keys, userClaims);
});

type Payload = Record<string, unknown>;

async function server() {
	const id = `mi-${n++}`;
	await insertServer(id, `${id}.access`);
	const token = await sign(keys, serviceClaims(`${id}.access`));
	const ingest = async (payload: unknown, status = 200) => {
		const res = await app.request(
			"/api/ingest",
			{
				method: "POST",
				headers: {
					"Cf-Access-Jwt-Assertion": token,
					"Content-Type": "application/json",
				},
				body: JSON.stringify(payload),
			},
			env,
		);
		expect(res.status).toBe(status);
	};
	/** 前回の network を集めた時刻を、秒だけ昔にする。 */
	const age = (sec: number) =>
		env.DB.prepare("UPDATE snapshots SET network_ok_at = ? WHERE server_id = ?")
			.bind(new Date(Date.now() - sec * 1000).toISOString(), id)
			.run();
	return { id, ingest, age };
}

async function get<T>(path: string, e: typeof env = env): Promise<T> {
	const res = await app.request(
		path,
		{ headers: { "Cf-Access-Jwt-Assertion": userToken } },
		e,
	);
	expect(res.status).toBe(200);
	return (await res.json()) as T;
}

async function detail(id: string) {
	const body = await get<ServerDetailResponse>(`/api/servers/${id}`);
	if (!body.server.snapshot) throw new Error("snapshot が無い");
	return body.server.snapshot;
}

const clone = (): Payload & typeof full => structuredClone(full);

describe("表示", () => {
	it("0.2.0 の値を返す", async () => {
		const s = await server();
		await s.ingest(full);
		const d = await detail(s.id);
		expect(d).toMatchObject({
			clock_synced: true,
			auto_updates: { mode: "apply", scope: "security" },
			swap_total_bytes: full.resources.swap_total_bytes,
			swap_used_bytes: full.resources.swap_used_bytes,
			disks: full.resources.disks,
			logins: { state: "ok", data: full.logins },
		});
		expect(d.inode_used_max_ratio).toBeCloseTo(547323 / 16384000, 9);
		expect(d.logins.data?.received_at).toBe(d.received_at);
		expect(d.network.state).toBe("ok");
		expect(d.network.data?.interfaces[0]).toMatchObject({
			name: "eth0",
			addresses: ["192.0.2.1/24", "2001:db8::1/64"],
			rx_dropped: 33,
			rx_bytes_per_sec: null,
		});
	});

	it.each([
		["0.1.0", v010],
		["0.1.1", v011],
	])("%s の受信では、不明か未収集", async (_v, old) => {
		const s = await server();
		await s.ingest(full);
		await s.ingest(old);
		const none = { state: "not_collected", data: null };
		expect(await detail(s.id)).toMatchObject({
			clock_synced: null,
			auto_updates: null,
			swap_total_bytes: null,
			swap_used_bytes: null,
			inode_used_max_ratio: null,
			logins: none,
			network: none,
			disks: old.resources.disks.map((d) => ({
				...d,
				inodes_total: null,
				inodes_used: null,
			})),
		});
	});

	it("取得失敗は、ログインとネットワークの前回の値を残し、ほかは不明", async () => {
		const s = await server();
		await s.ingest(full);
		const before = await detail(s.id);
		await new Promise((r) => setTimeout(r, 5));
		await s.ingest(failures);
		const after = await detail(s.id);
		expect(after.logins).toEqual({ ...before.logins, state: "failed" });
		expect(after.network).toEqual({ ...before.network, state: "failed" });
		expect(after.received_at).not.toBe(before.received_at);
		expect(after).toMatchObject({
			clock_synced: null,
			auto_updates: null,
			swap_total_bytes: null,
		});
	});

	it("保存された JSON が壊れていても API は失敗しない", async () => {
		const s = await server();
		await s.ingest(full);
		await env.DB.prepare(
			"UPDATE snapshots SET logins = '{', network = '{}', auto_updates = '[]' WHERE server_id = ?",
		)
			.bind(s.id)
			.run();
		const failed = { state: "failed", data: null };
		expect(await detail(s.id)).toMatchObject({
			auto_updates: null,
			logins: failed,
			network: failed,
		});
		// 壊れた前回の値からは平均を計算せず、受け付ける。
		await s.ingest(full);
		expect((await detail(s.id)).network.state).toBe("ok");
	});
});

describe("通信量の平均", () => {
	const later = (sec: number, rx: number) => {
		const p = clone();
		p.host.uptime_sec += sec;
		const eth = p.network.interfaces[0];
		if (eth) eth.rx_bytes += rx;
		return p;
	};
	const rx = async (id: string) =>
		(await detail(id)).network.data?.interfaces[0]?.rx_bytes_per_sec;

	it("続けて受け取れば計算する", async () => {
		const s = await server();
		await s.ingest(full);
		await s.age(300);
		await s.ingest(later(300, 3000));
		expect(await rx(s.id)).toBe(10);
	});

	it("取得失敗を挟んでも、集められた 2 回の間で計算する", async () => {
		const s = await server();
		await s.ingest(full);
		await s.ingest({ ...later(300, 0), network: null });
		await s.age(600);
		await s.ingest(later(600, 6000));
		expect(await rx(s.id)).toBe(10);
	});

	it("payload に書かれた平均は使わない", async () => {
		const s = await server();
		const p = clone();
		Object.assign(p.network.interfaces[0] ?? {}, {
			rx_bytes_per_sec: 1,
			errors_delta: 9,
		});
		await s.ingest(p);
		expect((await detail(s.id)).network.data?.interfaces[0]).toMatchObject({
			rx_bytes_per_sec: null,
			errors_delta: null,
		});
	});
});

describe("一覧", () => {
	it("時計と inode だけを出し、ログイン、ネットワーク、待ち受けの列を読まない", async () => {
		const s = await server();
		await s.ingest(full);
		const sqls: string[] = [];
		const DB = new Proxy(env.DB, {
			get(t, k) {
				if (k === "prepare") {
					return (q: string) => {
						sqls.push(q);
						return t.prepare(q);
					};
				}
				const v = Reflect.get(t, k);
				return typeof v === "function" ? v.bind(t) : v;
			},
		});
		const e = { ...env, DB };
		const list = await get<ServerListResponse>("/api/servers", e);
		const snap = list.servers.find((x) => x.id === s.id)?.snapshot;
		expect(snap).toMatchObject({ clock_synced: true });
		expect(snap?.inode_used_max_ratio).toBeCloseTo(547323 / 16384000, 9);
		for (const k of [
			"logins",
			"network",
			"listeners",
			"auto_updates",
			"swap_total_bytes",
		]) {
			expect(snap).not.toHaveProperty(k);
		}
		await get("/api/updates", e);
		const reads = sqls.filter((q) => q.includes('"snapshots"'));
		expect(reads).toHaveLength(2);
		for (const q of reads) expect(q).not.toMatch(/"(logins|network|listeners)/);
	});
});

describe("拒否する", () => {
	const eth = full.network.interfaces[0];
	const login = full.logins.items[0];
	const withHost = (v: object) => ({ ...full, host: { ...full.host, ...v } });
	const withRes = (v: object) => ({
		...full,
		resources: { ...full.resources, ...v },
	});
	const withLogin = (v: object) => ({
		...full,
		logins: { from_included: true, items: [{ ...login, ...v }] },
	});
	const withIf = (v: object) => ({
		...full,
		network: { interfaces: [{ ...eth, ...v }] },
	});
	it.each([
		["clock_synced が文字列", withHost({ clock_synced: "yes" })],
		["mode が未知", withHost({ auto_updates: { mode: "x", scope: null } })],
		["scope が未知", withHost({ auto_updates: { mode: "off", scope: "x" } })],
		["スワップが負", withRes({ swap_used_bytes: -1 })],
		[
			"inode が小数",
			withRes({ disks: [{ ...full.resources.disks[0], inodes_used: 0.5 }] }),
		],
		[
			"ログインが 6 件",
			{ ...full, logins: { from_included: true, items: Array(6).fill(login) } },
		],
		["user が長い", withLogin({ user: "u".repeat(65) })],
		["tty が長い", withLogin({ tty: "t".repeat(65) })],
		["from が長い", withLogin({ from: "f".repeat(257) })],
		["at が時刻でない", withLogin({ at: "12026-12-17T01:23:45Z" })],
		[
			"インターフェースが 17 個",
			{ ...full, network: { interfaces: Array(17).fill(eth) } },
		],
		["name が長い", withIf({ name: "n".repeat(33) })],
		["state が長い", withIf({ state: "s".repeat(33) })],
		[
			"addresses が 17 個",
			withIf({ addresses: Array(17).fill("192.0.2.1/24") }),
		],
		["address が長い", withIf({ addresses: ["f".repeat(65)] })],
		["累計が負", withIf({ rx_bytes: -1 })],
	])("%s は 400", async (_name, payload) => {
		await (await server()).ingest(payload, 400);
	});
});

describe("clockSkew", () => {
	const skew = (sec: number) =>
		clockSkew({
			received_at: "2026-12-17T03:00:00.000Z",
			collected_at: new Date(
				Date.parse("2026-12-17T03:00:00Z") + sec * 1000,
			).toISOString(),
		});
	it("60 秒を超えたときだけ、向きと大きさを返す", () => {
		expect([0, 60, -60, 61, -61, 7200].map(skew)).toEqual([
			null,
			null,
			null,
			61,
			-61,
			7200,
		]);
	});
});
