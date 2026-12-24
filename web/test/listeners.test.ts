// 0.3.0 で足した、待ち受けているポートの保存と、届く範囲の判定。
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import v020 from "../../fixtures/ingest/v1/agent-0.2.0/full.json";
import failures from "../../fixtures/ingest/v1/failures.json";
import full from "../../fixtures/ingest/v1/full.json";
import type { ServerDetailResponse } from "../src/shared/api";
import {
	isLocalOnly,
	maybeEphemeral,
	reachableAddresses,
	shortUnit,
} from "../src/shared/listeners";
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

async function server() {
	const id = `ls-${n++}`;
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
	const listeners = async () => {
		const res = await app.request(
			`/api/servers/${id}`,
			{ headers: { "Cf-Access-Jwt-Assertion": userToken } },
			env,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as ServerDetailResponse;
		if (!body.server.snapshot) throw new Error("snapshot が無い");
		return body.server.snapshot.listeners;
	};
	return { id, ingest, listeners };
}

const item = full.listeners.items[0];
const withItem = (v: object) => ({
	...full,
	listeners: { items: [{ ...item, ...v }] },
});

describe("待ち受けているポートの保存", () => {
	it("届きうるもの、TCP、ポートの順に並べて返す", async () => {
		const s = await server();
		await s.ingest(full);
		const got = await s.listeners();
		expect(got.state).toBe("ok");
		const [web, udp, ssh, db] = full.listeners.items;
		expect(got.data?.items).toEqual([ssh, web, udp, db]);
	});

	it("取得に失敗したら前回の値を残し、集めないエージェントに戻したら消す", async () => {
		const s = await server();
		await s.ingest(full);
		const before = await s.listeners();
		await s.ingest(failures);
		expect(await s.listeners()).toEqual({ ...before, state: "failed" });
		await s.ingest(v020);
		expect(await s.listeners()).toEqual({ state: "not_collected", data: null });
		await s.ingest(failures);
		expect(await s.listeners()).toEqual({ state: "failed", data: null });
	});

	it("保存した JSON が壊れていても、詳細は返る", async () => {
		const s = await server();
		await s.ingest(full);
		await env.DB.prepare(
			"UPDATE snapshots SET listeners = '{' WHERE server_id = ?",
		)
			.bind(s.id)
			.run();
		expect(await s.listeners()).toEqual({ state: "failed", data: null });
	});

	it("上限ちょうどは受け付ける", async () => {
		await (await server()).ingest({
			...full,
			listeners: {
				items: [
					{
						protocol: "udp",
						port: 65535,
						addresses: Array(16).fill("a".repeat(64)),
						unit: "u".repeat(256),
						container: "c".repeat(512),
					},
					...Array(199).fill({ ...item, port: 1 }),
				],
			},
		});
	});

	it.each([
		["201 件", { ...full, listeners: { items: Array(201).fill(item) } }],
		["items が無い", { ...full, listeners: {} }],
		["protocol が未知", withItem({ protocol: "sctp" })],
		["port が 0", withItem({ port: 0 })],
		["port が 65536", withItem({ port: 65536 })],
		["port が小数", withItem({ port: 1.5 })],
		["addresses が空", withItem({ addresses: [] })],
		["addresses が 17 個", withItem({ addresses: Array(17).fill("::") })],
		["address が長い", withItem({ addresses: ["f".repeat(65)] })],
		["unit が長い", withItem({ unit: "u".repeat(257) })],
		["container が長い", withItem({ container: "c".repeat(513) })],
		["unit が無い", withItem({ unit: undefined })],
	])("%s は 400", async (_name, payload) => {
		await (await server()).ingest(payload, 400);
	});
});

describe("届く範囲", () => {
	it.each([
		[["127.0.0.1"], true, []],
		[["127.0.0.53", "::1"], true, []],
		[["0.0.0.0"], false, null],
		[["::"], false, null],
		[["::", "127.0.0.1"], false, null],
		[["127.0.0.1", "192.0.2.1"], false, ["192.0.2.1"]],
		[["::1", "2001:db8::1"], false, ["2001:db8::1"]],
		[["::127.0.0.1"], false, ["::127.0.0.1"]],
		[[], false, []],
	])("%j", (addresses, local, reach) => {
		expect(isLocalOnly(addresses)).toBe(local);
		expect(reachableAddresses(addresses)).toEqual(reach);
	});
});

it("一時的なポートの範囲は UDP の 32768〜60999", () => {
	expect(
		[32767, 32768, 60999, 61000].map((p) => maybeEphemeral("udp", p)),
	).toEqual([false, true, true, false]);
	expect(maybeEphemeral("tcp", 40000)).toBe(false);
});

it("unit の中のコンテナの ID を縮める", () => {
	const id = "0123456789abcdef".repeat(4);
	expect(shortUnit(`docker-${id}.scope`)).toBe("docker-0123456789ab.scope");
	expect(shortUnit("ssh.service")).toBe("ssh.service");
});
