// 失敗した systemd の unit の保存と表示(docs/spec/ingest-api.md、screens.md)。packages.test.ts と同じ組み合わせを確かめる。
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import full from "../../fixtures/ingest/v1/full.json";
import hostOnly from "../../fixtures/ingest/v1/host-only.json";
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
	for (const id of ["sd-a", "sd-b"]) await addServer(id);
});

type Payload = Record<string, unknown>;
const base = (): Payload => structuredClone(hostOnly) as Payload;
const units = full.systemd;
const withUnits = (failed = units.failed): Payload => ({
	...base(),
	systemd: { failed },
});

async function ingest(server: string, payload: Payload, status = 200) {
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
	expect(res.status).toBe(status);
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
		"SELECT systemd_state, systemd, systemd_ok_at, received_at FROM snapshots WHERE server_id = ?",
	)
		.bind(id)
		.first<Record<string, string | null>>();
}

describe("保存", () => {
	it("オブジェクトなら ok で、時刻はその受信の時刻", async () => {
		await ingest("sd-a", withUnits());
		const r = await row("sd-a");
		expect(r?.systemd_state).toBe("ok");
		expect(r?.systemd_ok_at).toBe(r?.received_at);
		expect(JSON.parse(r?.systemd ?? "null")).toEqual(units);
	});

	it("ok の後の null(取得失敗)は、前回の値と時刻を残す", async () => {
		await ingest("sd-a", withUnits());
		const before = await row("sd-a");
		await new Promise((r) => setTimeout(r, 5));
		await ingest("sd-a", { ...base(), systemd: null });
		const after = await row("sd-a");
		expect(after?.systemd_state).toBe("failed");
		expect(after?.systemd).toBe(before?.systemd);
		expect(after?.systemd_ok_at).toBe(before?.systemd_ok_at);
		expect(after?.received_at).not.toBe(before?.received_at);
	});

	it("ok の後の省略(未収集)は、前回の値を消し、0 件とは扱わない", async () => {
		await ingest("sd-a", withUnits());
		await ingest("sd-a", base());
		const r = await row("sd-a");
		expect(r?.systemd_state).toBe("not_collected");
		expect(r?.systemd).toBeNull();
		expect((await detail("sd-a")).systemd).toEqual({
			state: "not_collected",
			data: null,
		});
	});

	it("最初の受信が取得失敗なら、値は無い", async () => {
		await addServer("sd-first");
		await ingest("sd-first", { ...base(), systemd: null });
		expect((await detail("sd-first")).systemd).toEqual({
			state: "failed",
			data: null,
		});
	});

	it("あるサーバーの受信は、別のサーバーの値に触れない", async () => {
		await ingest("sd-b", withUnits());
		const b = await row("sd-b");
		await ingest("sd-a", { ...base(), systemd: null });
		expect(await row("sd-b")).toEqual(b);
	});

	it("上限を超えるものは 400", async () => {
		const one = { unit: "a.service", load: "loaded", description: "A" };
		const cases: unknown[] = [
			{ failed: Array.from({ length: 101 }, () => one) },
			{ failed: [{ ...one, unit: "u".repeat(257) }] },
			{ failed: [{ ...one, load: "l".repeat(33) }] },
			{ failed: [{ ...one, description: "d".repeat(257) }] },
			{ failed: null },
			{},
		];
		for (const systemd of cases) {
			await ingest("sd-b", { ...base(), systemd }, 400);
		}
	});
});

describe("表示", () => {
	it("件数と、unit の名前の順", async () => {
		await ingest("sd-a", withUnits([...units.failed].reverse()));
		const s = (await detail("sd-a")).systemd;
		expect(s.state).toBe("ok");
		expect(s.data?.failed_count).toBe(2);
		expect(s.data?.failed.map((u) => [u.unit, u.load])).toEqual([
			["backup.service", "loaded"],
			["old-job.service", "not-found"],
		]);
	});

	it("失敗が無ければ ok で 0 件", async () => {
		await ingest("sd-a", withUnits([]));
		expect((await detail("sd-a")).systemd).toMatchObject({
			state: "ok",
			data: { failed_count: 0, failed: [] },
		});
	});

	it("取得失敗のときは、前回の値を failed として返す", async () => {
		await ingest("sd-a", withUnits());
		await ingest("sd-a", { ...base(), systemd: null });
		const s = (await detail("sd-a")).systemd;
		expect(s.state).toBe("failed");
		expect(s.data?.failed_count).toBe(2);
	});

	it("一覧の API には件数だけが出る", async () => {
		await ingest("sd-a", withUnits());
		const res = await app.request(
			"/api/servers",
			{ headers: { "Cf-Access-Jwt-Assertion": userToken } },
			env,
		);
		const body = (await res.json()) as ServerListResponse;
		const s = body.servers.find((x) => x.id === "sd-a");
		expect(s?.snapshot?.systemd).toEqual({
			state: "ok",
			data: { received_at: expect.any(String), failed_count: 2 },
		});
	});

	it("保存された JSON が壊れていても API は失敗せず、failed で data は null", async () => {
		await ingest("sd-a", withUnits());
		for (const broken of ["{not json", '{"failed":null}']) {
			await env.DB.prepare(
				"UPDATE snapshots SET systemd = ? WHERE server_id = 'sd-a'",
			)
				.bind(broken)
				.run();
			expect((await detail("sd-a")).systemd).toEqual({
				state: "failed",
				data: null,
			});
		}
	});
});
