// コンテナの保存と表示(docs/spec/ingest-api.md、screens.md)。packages.test.ts と同じ組み合わせを確かめる。
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import edge from "../../fixtures/ingest/v1/containers-edge.json";
import hostOnly from "../../fixtures/ingest/v1/host-only.json";
import podman from "../../fixtures/ingest/v1/podman-unsupported.json";
import type {
	ServerDetailResponse,
	ServerListResponse,
} from "../src/shared/api";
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

async function addServer(id: string) {
	await insertServer(id, `${id}.access`);
	tokens[id] = await sign(keys, serviceClaims(`${id}.access`));
}

beforeAll(async () => {
	keys = await makeKeys();
	app = testApp(keys);
	userToken = await sign(keys, userClaims);
	for (const id of ["ct-a", "ct-b", "ct-p"]) await addServer(id);
});

type Payload = Record<string, unknown>;
const base = (): Payload => structuredClone(hostOnly) as Payload;
const withEdge = (): Payload => structuredClone(edge) as Payload;

async function ingest(server: string, payload: Payload) {
	const res = await app.request(
		"/api/ingest",
		{
			method: "POST",
			headers: {
				"Cf-Access-Jwt-Assertion": tokens[server] ?? "",
				"Content-Type": "application/json",
			},
			body: JSON.stringify(payload),
		},
		env,
	);
	expect(res.status).toBe(200);
}

async function detail(id: string) {
	const res = await app.request(
		`/api/servers/${id}`,
		{ headers: { "Cf-Access-Jwt-Assertion": userToken } },
		env,
	);
	expect(res.status).toBe(200);
	const body = (await res.json()) as ServerDetailResponse;
	if (!body.server.snapshot) throw new Error("snapshot が無い");
	return body.server.snapshot;
}

async function row(id: string) {
	return env.DB.prepare(
		"SELECT containers_state, containers, containers_ok_at, packages_state, received_at FROM snapshots WHERE server_id = ?",
	)
		.bind(id)
		.first<Record<string, string | null>>();
}

describe("保存", () => {
	it("オブジェクトなら ok。ナノ秒の時刻、sha256 の image、started_at null も受け付ける", async () => {
		await ingest("ct-a", withEdge());
		const r = await row("ct-a");
		expect(r?.containers_state).toBe("ok");
		expect(r?.containers_ok_at).toBe(r?.received_at);
		expect(JSON.parse(r?.containers ?? "null")).toEqual(edge.containers);
	});

	it("ok の後の null は前回の値を残し、packages の扱いとは独立", async () => {
		await ingest("ct-a", withEdge());
		const before = await row("ct-a");
		await new Promise((r) => setTimeout(r, 5));
		await ingest("ct-a", { ...base(), containers: null });
		const after = await row("ct-a");
		expect(after?.containers_state).toBe("failed");
		expect(after?.containers).toBe(before?.containers);
		expect(after?.containers_ok_at).toBe(before?.containers_ok_at);
		expect(after?.packages_state).toBe("not_collected");
	});

	it("packages だけが取得失敗でも、containers は今回の値で書く", async () => {
		await ingest("ct-a", withEdge());
		await ingest("ct-a", { ...base(), packages: null });
		const r = await row("ct-a");
		expect(r?.packages_state).toBe("failed");
		expect(r?.containers_state).toBe("not_collected");
		expect(r?.containers).toBeNull();
	});

	it("ok の後の省略は、前回の値を消す", async () => {
		await ingest("ct-a", withEdge());
		await ingest("ct-a", base());
		const r = await row("ct-a");
		expect(r?.containers_state).toBe("not_collected");
		expect(r?.containers).toBeNull();
		expect(r?.containers_ok_at).toBeNull();
	});

	it("最初の受信が取得失敗なら、値は無い", async () => {
		await addServer("ct-first");
		await ingest("ct-first", { ...base(), containers: null });
		expect((await detail("ct-first")).containers).toEqual({
			state: "failed",
			data: null,
		});
	});

	it("あるサーバーの受信は、別のサーバーの値に触れない", async () => {
		await ingest("ct-b", withEdge());
		const b = await row("ct-b");
		await ingest("ct-a", base());
		await ingest("ct-a", { ...base(), containers: null });
		expect(await row("ct-b")).toEqual(b);
	});
});

describe("表示", () => {
	it("件数、稼働中の数、並び(プロジェクト、サービス、名前。Compose 外は最後)", async () => {
		await ingest("ct-a", withEdge());
		const c = (await detail("ct-a")).containers;
		expect(c.state).toBe("ok");
		expect(c.data?.runtime).toBe("docker");
		expect(c.data?.count).toBe(4);
		expect(c.data?.running).toBe(2);
		expect(c.data?.items.map((i) => i.name)).toEqual([
			"proj1-db-1",
			"proj1-web-1",
			"proj2-worker-1",
			"tool-once",
		]);
	});

	it("podman は ok で、supported が false", async () => {
		await ingest("ct-p", podman as Payload);
		const c = (await detail("ct-p")).containers;
		expect(c.state).toBe("ok");
		expect(c.data).toMatchObject({
			runtime: "podman",
			supported: false,
			count: 0,
		});
	});

	it("一覧の API にも、件数と稼働中の数が出る", async () => {
		await ingest("ct-a", withEdge());
		const res = await app.request(
			"/api/servers",
			{ headers: { "Cf-Access-Jwt-Assertion": userToken } },
			env,
		);
		const body = (await res.json()) as ServerListResponse;
		const s = body.servers.find((x) => x.id === "ct-a");
		expect(s?.snapshot?.containers).toMatchObject({
			state: "ok",
			data: { count: 4, running: 2 },
		});
	});

	it("保存された JSON が壊れていても API は失敗せず、failed で data は null", async () => {
		await ingest("ct-a", withEdge());
		for (const broken of [
			"{not json",
			'{"runtime":"lxc","supported":true,"items":[]}',
		]) {
			await env.DB.prepare(
				"UPDATE snapshots SET containers = ? WHERE server_id = 'ct-a'",
			)
				.bind(broken)
				.run();
			expect((await detail("ct-a")).containers).toEqual({
				state: "failed",
				data: null,
			});
		}
	});
});
