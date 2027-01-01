// 0.5.0 で足した、ZFS のプールの状態の保存、一覧と詳細、通知まで(docs/spec/ingest-api.md、notifications.md)。
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import v030 from "../../fixtures/ingest/v1/agent-0.3.0/full.json";
import zfs from "../../fixtures/ingest/v1/zfs.json";
import type {
	ServerDetailResponse,
	ServerListResponse,
} from "../src/shared/api";
import { knownBadState, poolVerdict } from "../src/shared/zfs";
import { runNotify } from "../src/worker/notify/run";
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
afterEach(() => vi.restoreAllMocks());

type Pool = { name: string; state: string };
const pools = (...items: Pool[]) => ({ ...zfs, zfs_pools: { items } });
const boot: Pool = { name: "boot-pool", state: "ONLINE" };
const tank = (state: string): Pool => ({ name: "tank", state });
const failed = {
	...zfs,
	zfs_pools: null,
	errors: [{ source: "zfs_pools", message: "permission denied" }],
};

async function server() {
	const id = `zfs-${n++}`;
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
	const get = async <T>(path: string) => {
		const res = await app.request(
			path,
			{ headers: { "Cf-Access-Jwt-Assertion": userToken } },
			env,
		);
		expect(res.status).toBe(200);
		return (await res.json()) as T;
	};
	const detail = async () =>
		(await get<ServerDetailResponse>(`/api/servers/${id}`)).server.snapshot
			?.zfs_pools;
	const summary = async () =>
		(await get<ServerListResponse>("/api/servers")).servers.find(
			(s) => s.id === id,
		)?.snapshot?.zfs_pools;
	return { id, ingest, detail, summary };
}

describe("ZFS のプールの保存", () => {
	it("一覧は異常なプールだけ、詳細はすべてを返す", async () => {
		const s = await server();
		const items = [
			boot,
			tank("DEGRADED"),
			{ name: "x", state: "TRANSITIONING" },
		];
		await s.ingest(pools(...items));
		const bad = [tank("DEGRADED")];
		const received_at = expect.any(String);
		expect(await s.summary()).toEqual({
			state: "ok",
			data: { received_at, bad },
		});
		expect(await s.detail()).toEqual({
			state: "ok",
			data: { received_at, items, bad },
		});
	});

	it("取得に失敗したら前回の値を残し、集めないエージェントに戻したら消す", async () => {
		const s = await server();
		await s.ingest(pools(tank("DEGRADED")));
		const before = await s.detail();
		const summary = await s.summary();
		expect(before?.state).toBe("ok");
		await s.ingest(failed);
		expect(await s.detail()).toEqual({ ...before, state: "failed" });
		expect(await s.summary()).toEqual({ ...summary, state: "failed" });
		await s.ingest(v030);
		const none = { state: "not_collected", data: null };
		expect(await s.detail()).toEqual(none);
		expect(await s.summary()).toEqual(none);
		await s.ingest(failed);
		expect(await s.detail()).toEqual({ state: "failed", data: null });
		expect(await s.summary()).toEqual({ state: "failed", data: null });
	});

	it.each(["{", "[]", "{}", '{"items":[{"name":"a"}]}', '{"items":[null]}'])(
		"保存した JSON が壊れていても(%s)、一覧と詳細は返る",
		async (text) => {
			const s = await server();
			await s.ingest(zfs);
			await env.DB.prepare(
				"UPDATE snapshots SET zfs_pools = ? WHERE server_id = ?",
			)
				.bind(text, s.id)
				.run();
			const want = { state: "failed", data: null };
			expect(await s.detail()).toEqual(want);
			expect(await s.summary()).toEqual(want);
		},
	);

	it("上限ちょうどは受け付ける", async () => {
		const long = { name: "p".repeat(256), state: "S".repeat(32) };
		await (await server()).ingest(pools(...Array(32).fill(long)));
	});

	it.each([
		["33 個", pools(...Array(33).fill(boot))],
		["items が無い", { ...zfs, zfs_pools: {} }],
		["name が長い", pools({ name: "p".repeat(257), state: "ONLINE" })],
		["state が長い", pools(tank("S".repeat(33)))],
		["state が無い", { ...zfs, zfs_pools: { items: [{ name: "tank" }] } }],
	])("%s は 400", async (_name, payload) => {
		await (await server()).ingest(payload, 400);
	});
});

it("状態の見方", () => {
	expect(poolVerdict("ONLINE")).toBe("good");
	expect(poolVerdict("TRANSITIONING")).toBe("unknown");
	for (const s of ["DEGRADED", "FAULTED", "OFFLINE", "REMOVED", "SPLIT"]) {
		expect(poolVerdict(s)).toBe("bad");
		expect(knownBadState(s)).toBe(s);
	}
	for (const s of ["SUSPENDED", "UNAVAIL", "UNKNOWN"]) {
		expect(poolVerdict(s)).toBe("bad");
		expect(knownBadState(s)).toBe(s);
	}
	// 知らない状態は異常。ただし、送られた文字は通知に載せない。
	expect(poolVerdict("@everyone")).toBe("bad");
	expect(knownBadState("@everyone")).toBeUndefined();
	expect(knownBadState("ONLINE")).toBeUndefined();
});

it("受信したプールの異常を通知し、知らない状態の文字は載せない", async () => {
	vi.spyOn(console, "log").mockImplementation(() => {});
	await env.DB.batch(
		["alerts", "notify_state", "metrics", "snapshots", "servers"].map((t) =>
			env.DB.prepare(`DELETE FROM ${t}`),
		),
	);
	const s = await server();
	// 同じ名前が重なったら、異常な方を知らせる。
	const b = { name: "b", state: "<@1>" };
	await s.ingest(pools(boot, tank("DEGRADED"), b, tank("ONLINE")));
	const sent: string[] = [];
	await runNotify(
		env.DB,
		async (req) => {
			sent.push(((await req.json()) as { content: string }).content);
			return new Response("{}");
		},
		new Date(),
		"https://discord.com/api/webhooks/123456789012345678/dummy-Token",
	);
	expect(sent).toHaveLength(1);
	expect(sent[0]?.split("\n").slice(1)).toEqual([
		`▲ server ${s.id}: ZFS のプール \`tank\`(DEGRADED)`,
		`▲ server ${s.id}: ZFS のプール \`b\``,
	]);
});
