// パッケージの保存と表示(docs/spec/ingest-api.md、screens.md)。
// ok / 取得失敗(null)/ 未収集(省略)の 3 通りと、その移り変わりを確かめる。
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

beforeAll(async () => {
	keys = await makeKeys();
	app = testApp(keys);
	userToken = await sign(keys, userClaims);
	for (const id of ["pk-a", "pk-b"]) {
		await insertServer(id, `${id}.access`);
		tokens[id] = await sign(keys, serviceClaims(`${id}.access`));
	}
});

type Payload = Record<string, unknown>;
const base = (): Payload => structuredClone(hostOnly) as Payload;

function withPackages(
	upgradable: { name: string; security: boolean | null }[],
): Payload {
	return {
		...base(),
		packages: {
			manager: "dnf",
			checked_at: "2026-12-17T02:00:00Z",
			upgradable: upgradable.map((u) => ({
				current: "1.0-1",
				candidate: "1.0-2",
				...u,
			})),
		},
	};
}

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
	return body.server.snapshot.packages;
}

async function row(id: string) {
	return env.DB.prepare(
		"SELECT packages_state, packages, packages_ok_at, received_at FROM snapshots WHERE server_id = ?",
	)
		.bind(id)
		.first<Record<string, string | null>>();
}

describe("保存", () => {
	it("オブジェクトなら ok で一覧を保存し、時刻はその受信の時刻", async () => {
		await ingest("pk-a", full as Payload);
		const r = await row("pk-a");
		expect(r?.packages_state).toBe("ok");
		expect(r?.packages_ok_at).toBe(r?.received_at);
		expect(JSON.parse(r?.packages ?? "null")).toEqual(full.packages);
	});

	it("ok の後の null(取得失敗)は、前回の一覧と時刻を残す", async () => {
		await ingest("pk-a", withPackages([{ name: "openssl", security: true }]));
		const before = await row("pk-a");
		await new Promise((r) => setTimeout(r, 5));
		await ingest("pk-a", { ...base(), packages: null });
		const after = await row("pk-a");
		expect(after?.packages_state).toBe("failed");
		expect(after?.packages).toBe(before?.packages);
		expect(after?.packages_ok_at).toBe(before?.packages_ok_at);
		expect(after?.received_at).not.toBe(before?.received_at);
	});

	it("ok の後の省略(未収集)は、前回の一覧を消す", async () => {
		await ingest("pk-a", withPackages([{ name: "openssl", security: true }]));
		await ingest("pk-a", base());
		const r = await row("pk-a");
		expect(r?.packages_state).toBe("not_collected");
		expect(r?.packages).toBeNull();
		expect(r?.packages_ok_at).toBeNull();
	});

	it("最初の受信が取得失敗なら、一覧は無い", async () => {
		await insertServer("pk-first", "pk-first.access");
		tokens["pk-first"] = await sign(keys, serviceClaims("pk-first.access"));
		await ingest("pk-first", { ...base(), packages: null });
		const r = await row("pk-first");
		expect(r?.packages_state).toBe("failed");
		expect(r?.packages).toBeNull();
		expect(await detail("pk-first")).toEqual({ state: "failed", data: null });
	});

	it("あるサーバーの受信は、別のサーバーの一覧に触れない", async () => {
		await ingest("pk-b", withPackages([{ name: "curl", security: false }]));
		const b = await row("pk-b");
		await ingest("pk-a", base());
		await ingest("pk-a", { ...base(), packages: null });
		expect(await row("pk-b")).toEqual(b);
	});
});

describe("表示", () => {
	it("件数と security の件数、並び(security true → 不明 → false、名前の順)", async () => {
		await ingest(
			"pk-a",
			withPackages([
				{ name: "zlib", security: false },
				{ name: "bash", security: null },
				{ name: "openssl", security: true },
				{ name: "curl", security: false },
				{ name: "kernel", security: true },
			]),
		);
		const p = await detail("pk-a");
		expect(p.state).toBe("ok");
		expect(p.data?.count).toBe(5);
		expect(p.data?.security_count).toBe(2);
		expect(p.data?.upgradable.map((u) => u.name)).toEqual([
			"kernel",
			"openssl",
			"bash",
			"curl",
			"zlib",
		]);
	});

	it("取得失敗のときは、前回の値を failed として返す", async () => {
		await ingest("pk-a", withPackages([{ name: "openssl", security: true }]));
		await ingest("pk-a", { ...base(), packages: null });
		const p = await detail("pk-a");
		expect(p.state).toBe("failed");
		expect(p.data?.count).toBe(1);
	});

	it("未収集なら data は null", async () => {
		await ingest("pk-a", base());
		expect(await detail("pk-a")).toEqual({
			state: "not_collected",
			data: null,
		});
	});

	it("保存された JSON が壊れていても API は失敗せず、failed で data は null", async () => {
		await ingest("pk-a", withPackages([{ name: "openssl", security: true }]));
		for (const broken of [
			"{not json",
			'{"manager":"pacman","upgradable":[]}',
		]) {
			await env.DB.prepare(
				"UPDATE snapshots SET packages = ? WHERE server_id = 'pk-a'",
			)
				.bind(broken)
				.run();
			expect(await detail("pk-a")).toEqual({ state: "failed", data: null });
		}
	});

	it("一覧の並び: 同じ Online の中で、セキュリティ更新あり → 更新あり → その他", async () => {
		const ids = ["pk-sec", "pk-upd", "pk-none", "pk-nc"];
		for (const id of ids) {
			await insertServer(id, `${id}.access`);
			tokens[id] = await sign(keys, serviceClaims(`${id}.access`));
		}
		// 表示名の順(server pk-nc、pk-none、pk-sec、pk-upd)とは違う並びになるはず。
		await ingest("pk-nc", base());
		await ingest("pk-none", withPackages([]));
		await ingest("pk-upd", withPackages([{ name: "curl", security: false }]));
		await ingest("pk-sec", withPackages([{ name: "openssl", security: true }]));

		const res = await app.request(
			"/api/servers",
			{ headers: { "Cf-Access-Jwt-Assertion": userToken } },
			env,
		);
		const body = (await res.json()) as ServerListResponse;
		const order = body.servers
			.map((s) => s.id)
			.filter((id) => ids.includes(id));
		expect(order[0]).toBe("pk-sec");
		expect(order[1]).toBe("pk-upd");
		expect(order.slice(2)).toEqual(["pk-nc", "pk-none"]); // その他の中は表示名の順
	});

	it("Stale の中は、更新の有無によらず表示名の順", async () => {
		for (const id of ["st-a", "st-b"]) {
			await insertServer(id, `${id}.access`);
			tokens[id] = await sign(keys, serviceClaims(`${id}.access`));
		}
		// st-b だけセキュリティ更新あり。どちらも Stale にする。
		await ingest("st-a", withPackages([]));
		await ingest("st-b", withPackages([{ name: "openssl", security: true }]));
		await env.DB.prepare(
			"UPDATE snapshots SET received_at = '2026-01-01T00:00:00.000Z' WHERE server_id IN ('st-a', 'st-b')",
		).run();
		const res = await app.request(
			"/api/servers",
			{ headers: { "Cf-Access-Jwt-Assertion": userToken } },
			env,
		);
		const body = (await res.json()) as ServerListResponse;
		const stale = body.servers
			.filter((s) => s.id === "st-a" || s.id === "st-b")
			.map((s) => [s.id, s.status]);
		expect(stale).toEqual([
			["st-a", "stale"],
			["st-b", "stale"],
		]);
	});
});
