// 設定の API(docs/spec/screens.md の ④、docs/arch.md の「認証」)。
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import hostOnly from "../../fixtures/ingest/v1/host-only.json";
import type {
	SettingsServer,
	SettingsServersResponse,
} from "../src/shared/api";
import {
	insertServer,
	type Keys,
	makeKeys,
	serviceClaims,
	sign,
	testApp,
	userClaims,
	viewerClaims,
} from "./helpers";
import { applyServerChange, roleOfForTest } from "./settings-helpers";

let keys: Keys;
let app: ReturnType<typeof testApp>;
let owner: string;
let viewer: string;

const ORIGIN = "http://localhost";

beforeAll(async () => {
	keys = await makeKeys();
	app = testApp(keys);
	owner = await sign(keys, userClaims);
	viewer = await sign(keys, viewerClaims);
});

beforeEach(async () => {
	await env.DB.batch(
		["metrics", "snapshots", "audit_log", "notify_state", "servers"].map((t) =>
			env.DB.prepare(`DELETE FROM ${t}`),
		),
	);
});

type Req = {
	token?: string;
	headers?: Record<string, string>;
	body?: unknown;
	env?: Env;
};

function call(method: string, path: string, r: Req = {}) {
	const headers: Record<string, string> = {
		"Cf-Access-Jwt-Assertion": r.token ?? owner,
		...(method === "GET"
			? {}
			: { Origin: ORIGIN, "Content-Type": "application/json" }),
		...r.headers,
	};
	return app.request(
		`${ORIGIN}${path}`,
		{
			method,
			headers,
			body: r.body === undefined ? undefined : JSON.stringify(r.body),
		},
		r.env ?? env,
	);
}

const create = (body: unknown, r: Req = {}) =>
	call("POST", "/api/settings/servers", { ...r, body });
const patch = (id: string, body: unknown, r: Req = {}) =>
	call("PATCH", `/api/settings/servers/${id}`, { ...r, body });

async function auditCount() {
	const row = await env.DB.prepare(
		"SELECT COUNT(*) AS n FROM audit_log",
	).first<{
		n: number;
	}>();
	return row?.n ?? 0;
}

async function audits() {
	const { results } = await env.DB.prepare(
		"SELECT actor, action, target_id, detail FROM audit_log ORDER BY id",
	).all<{ actor: string; action: string; target_id: string; detail: string }>();
	return results.map((r) => ({ ...r, detail: JSON.parse(r.detail) }));
}

async function serverRows() {
	const { results } = await env.DB.prepare(
		"SELECT id, display_name, access_client_id, enabled FROM servers ORDER BY id",
	).all();
	return results;
}

async function ingest(clientId: string) {
	return app.request(
		"/api/ingest",
		{
			method: "POST",
			headers: {
				"Cf-Access-Jwt-Assertion": await sign(keys, serviceClaims(clientId)),
				"Content-Type": "application/json",
			},
			body: JSON.stringify(hostOnly),
		},
		env,
	);
}

describe("役割", () => {
	const user = (email: string) => ({ kind: "user" as const, email });
	it("OPERATOR_EMAILS の email は、大文字小文字と空白を無視して operator", () => {
		expect(
			roleOfForTest(user("OWNER@example.com"), " owner@example.com, x@y"),
		).toBe("operator");
		expect(roleOfForTest(user("x@y"), "owner@example.com,x@y")).toBe(
			"operator",
		);
	});
	it("一致しない、部分一致、未設定、空なら viewer", () => {
		expect(roleOfForTest(user("viewer@example.com"), "owner@example.com")).toBe(
			"viewer",
		);
		expect(roleOfForTest(user("owner@example.co"), "owner@example.com")).toBe(
			"viewer",
		);
		expect(roleOfForTest(user("owner@example.com"), undefined)).toBe("viewer");
		expect(roleOfForTest(user("owner@example.com"), "")).toBe("viewer");
		expect(roleOfForTest(user(""), " , ")).toBe("viewer");
	});
	it("OPERATOR_EMAILS が空の環境では、所有者も変更できない", async () => {
		const res = await create(
			{ display_name: "web", access_client_id: "a.access" },
			{ env: { ...env, OPERATOR_EMAILS: "" } },
		);
		expect(res.status).toBe(403);
		expect(await serverRows()).toEqual([]);
	});
});

describe("拒否", () => {
	it("viewer は、正しい origin でも、読むことも変えることもできない", async () => {
		await insertServer("s1", "s1.access");
		expect(
			(await call("GET", "/api/settings/servers", { token: viewer })).status,
		).toBe(403);
		expect(
			(
				await create(
					{ display_name: "x", access_client_id: "x.access" },
					{ token: viewer },
				)
			).status,
		).toBe(403);
		expect(
			(await patch("s1", { enabled: false }, { token: viewer })).status,
		).toBe(403);
		expect(await serverRows()).toEqual([
			{
				id: "s1",
				display_name: "server s1",
				access_client_id: "s1.access",
				enabled: 1,
			},
		]);
		expect(await auditCount()).toBe(0);
	});

	it("サーバーの Service Token は 403", async () => {
		await insertServer("s1", "s1.access");
		const token = await sign(keys, serviceClaims("s1.access"));
		expect((await call("GET", "/api/settings/servers", { token })).status).toBe(
			403,
		);
		expect((await patch("s1", { enabled: false }, { token })).status).toBe(403);
	});

	it.each([
		["Origin が無い", { Origin: "" }],
		["別の origin", { Origin: "https://evil.example" }],
		["origin のポートが違う", { Origin: "http://localhost:8080" }],
		[
			"Content-Type が form",
			{ "Content-Type": "application/x-www-form-urlencoded" },
		],
		["Content-Type が text/plain", { "Content-Type": "text/plain" }],
		["Sec-Fetch-Site が cross-site", { "Sec-Fetch-Site": "cross-site" }],
		["Sec-Fetch-Site が same-site", { "Sec-Fetch-Site": "same-site" }],
	])("operator でも、%s なら 403 で、行も記録も変わらない", async (_n, h) => {
		await insertServer("s1", "s1.access");
		const headers = Object.fromEntries(
			Object.entries(h).filter(([, v]) => v !== ""),
		);
		const drop = Object.entries(h).find(([, v]) => v === "")?.[0];
		const req = (method: string, path: string, body: unknown) => {
			const all: Record<string, string> = {
				"Cf-Access-Jwt-Assertion": owner,
				Origin: ORIGIN,
				"Content-Type": "application/json",
				...headers,
			};
			if (drop) delete all[drop];
			return app.request(
				`${ORIGIN}${path}`,
				{ method, headers: all, body: JSON.stringify(body) },
				env,
			);
		};
		expect(
			(
				await req("POST", "/api/settings/servers", {
					display_name: "x",
					access_client_id: "x.access",
				})
			).status,
		).toBe(403);
		expect(
			(await req("PATCH", "/api/settings/servers/s1", { enabled: false }))
				.status,
		).toBe(403);
		expect(await serverRows()).toHaveLength(1);
		expect((await serverRows())[0]).toMatchObject({ enabled: 1 });
		expect(await auditCount()).toBe(0);
	});

	it("取り込みには掛けない(Origin の無いエージェントの送信は通る)", async () => {
		await insertServer("s1", "s1.access");
		expect((await ingest("s1.access")).status).toBe(200);
	});
});

describe("登録", () => {
	it("正しい値なら 201。前後の空白を除き、記録を 1 行残す。charset 付きと same-origin も通る", async () => {
		const res = await create(
			{ display_name: "  web-01 ", access_client_id: " abc123.access " },
			{
				headers: {
					"Content-Type": "application/json; charset=UTF-8",
					"Sec-Fetch-Site": "same-origin",
				},
			},
		);
		expect(res.status).toBe(201);
		const s = await res.json<SettingsServer>();
		expect(s).toMatchObject({
			display_name: "web-01",
			access_client_id: "abc123.access",
			enabled: true,
			last_received_at: null,
		});
		expect(s.id).toMatch(/^[0-9a-f-]{36}$/);
		expect(await audits()).toEqual([
			{
				actor: "owner@example.com",
				action: "server.create",
				target_id: s.id,
				detail: {
					before: null,
					after: {
						display_name: "web-01",
						access_client_id: "abc123.access",
						enabled: true,
						notify: "all",
					},
				},
			},
		]);
		// 登録した Client ID で取り込める。
		expect((await ingest("abc123.access")).status).toBe(200);
	});

	it.each([
		[
			"表示名が空",
			{ display_name: "  ", access_client_id: "a.access" },
			"display_name",
		],
		[
			"表示名が長すぎる",
			{ display_name: "x".repeat(65), access_client_id: "a.access" },
			"display_name",
		],
		[
			"表示名に改行",
			{ display_name: "a\nb", access_client_id: "a.access" },
			"display_name",
		],
		[
			"Client ID に空白",
			{ display_name: "a", access_client_id: "a b.access" },
			"access_client_id",
		],
		[
			"Client ID に /",
			{ display_name: "a", access_client_id: "a/b.access" },
			"access_client_id",
		],
		[
			"Client ID が長すぎる",
			{ display_name: "a", access_client_id: `${"a".repeat(122)}.access` },
			"access_client_id",
		],
		["Client ID が無い", { display_name: "a" }, "access_client_id"],
		[
			"Client ID の末尾に .access が無い",
			{ display_name: "a", access_client_id: "abc123" },
			"access_client_id",
		],
		[
			"Client ID が .access だけ",
			{ display_name: "a", access_client_id: ".access" },
			"access_client_id",
		],
		[
			"Client ID の末尾が .ACCESS",
			{ display_name: "a", access_client_id: "abc123.ACCESS" },
			"access_client_id",
		],
		[
			"余分なキー",
			{ display_name: "a", access_client_id: "a.access", enabled: false },
			"_",
		],
	])("%s なら 400 で、行も記録も増えない", async (_n, body, field) => {
		const res = await create(body);
		expect(res.status).toBe(400);
		const err = await res.json<{
			error: string;
			issues: { field: string }[];
		}>();
		expect(err.error).toBe("invalid");
		expect(err.issues.map((i) => i.field)).toContain(field);
		expect(await serverRows()).toEqual([]);
		expect(await auditCount()).toBe(0);
	});

	it("JSON でない本文は 400", async () => {
		const res = await app.request(
			`${ORIGIN}/api/settings/servers`,
			{
				method: "POST",
				headers: {
					"Cf-Access-Jwt-Assertion": owner,
					Origin: ORIGIN,
					"Content-Type": "application/json",
				},
				body: "{",
			},
			env,
		);
		expect(res.status).toBe(400);
	});

	it.each([true, false])(
		"Client ID が既にある(有効 %s)なら 409 で、行も記録も増えない",
		async (enabled) => {
			await insertServer("s1", "dup.access", enabled);
			const res = await create({
				display_name: "x",
				access_client_id: "dup.access",
			});
			expect(res.status).toBe(409);
			expect(await res.json()).toEqual({
				error: "conflict",
				field: "access_client_id",
			});
			expect(await serverRows()).toHaveLength(1);
			expect(await auditCount()).toBe(0);
		},
	);

	it("一覧は無効のサーバーも含め、表示名の順。最終受信を添える", async () => {
		await insertServer("s1", "s1.access");
		await insertServer("s2", "s2.access", false);
		await env.DB.prepare(
			"UPDATE servers SET display_name = CASE id WHEN 's1' THEN 'zeta' ELSE 'alpha' END",
		).run();
		await ingest("s1.access");
		const res = await call("GET", "/api/settings/servers");
		expect(res.status).toBe(200);
		const { servers } = await res.json<SettingsServersResponse>();
		expect(servers.map((s) => [s.display_name, s.enabled])).toEqual([
			["alpha", false],
			["zeta", true],
		]);
		expect(servers[0]?.last_received_at).toBeNull();
		expect(servers[1]?.last_received_at).toEqual(expect.any(String));
	});
});

describe("変更", () => {
	it("表示名を変える。記録は変わった項目だけ", async () => {
		await insertServer("s1", "s1.access");
		const res = await patch("s1", { display_name: "web" });
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ display_name: "web" });
		expect(await audits()).toEqual([
			{
				actor: "owner@example.com",
				action: "server.update",
				target_id: "s1",
				detail: {
					before: { display_name: "server s1" },
					after: { display_name: "web" },
				},
			},
		]);
	});

	it("Client ID を変えると、古い Token は 403、新しい Token は同じサーバーに記録", async () => {
		await insertServer("s1", "old.access");
		expect((await ingest("old.access")).status).toBe(200);
		const res = await patch("s1", { access_client_id: "new.access" });
		expect(res.status).toBe(200);
		expect((await ingest("old.access")).status).toBe(403);
		expect((await ingest("new.access")).status).toBe(200);
		const { results } = await env.DB.prepare(
			"SELECT server_id FROM snapshots",
		).all();
		expect(results).toEqual([{ server_id: "s1" }]);
		expect(await audits()).toMatchObject([
			{
				action: "server.update",
				detail: {
					before: { access_client_id: "old.access" },
					after: { access_client_id: "new.access" },
				},
			},
		]);
	});

	it("通知の選択を変える。ほかは変わらず、記録は変わった項目だけ", async () => {
		await insertServer("s1", "s1.access");
		await insertServer("s2", "s2.access");
		const res = await patch("s1", { notify: "no_stale" });
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			display_name: "server s1",
			enabled: true,
			notify: "no_stale",
		});
		const { servers } = await (
			await call("GET", "/api/settings/servers")
		).json<SettingsServersResponse>();
		expect(servers.map((s) => [s.id, s.notify])).toEqual([
			["s1", "no_stale"],
			["s2", "all"],
		]);
		expect(await audits()).toMatchObject([
			{
				actor: "owner@example.com",
				action: "server.update",
				target_id: "s1",
				detail: { before: { notify: "all" }, after: { notify: "no_stale" } },
			},
		]);
		expect(Object.keys((await audits())[0]?.detail.after)).toEqual(["notify"]);
		// ほかの変更で、選択は戻らない。
		await patch("s1", { display_name: "web" });
		await patch("s1", { enabled: false });
		expect(
			await env.DB.prepare("SELECT notify FROM servers WHERE id = 's1'").first(
				"notify",
			),
		).toBe("no_stale");
		// 決まった値だけを受け付ける。
		expect((await patch("s1", { notify: "none" })).status).toBe(400);
		expect((await patch("s1", { notify: null })).status).toBe(400);
	});

	it("無効化すると取り込みは 403 で一覧から外れ、有効に戻すと 200 に戻る", async () => {
		await insertServer("s1", "s1.access");
		expect((await patch("s1", { enabled: false })).status).toBe(200);
		expect((await ingest("s1.access")).status).toBe(403);
		const list = await (await call("GET", "/api/servers")).json<{
			servers: unknown[];
		}>();
		expect(list.servers).toEqual([]);
		expect((await patch("s1", { enabled: true })).status).toBe(200);
		expect((await ingest("s1.access")).status).toBe(200);
		expect((await audits()).map((a) => [a.action, a.detail])).toEqual([
			[
				"server.disable",
				{ before: { enabled: true }, after: { enabled: false } },
			],
			[
				"server.enable",
				{ before: { enabled: false }, after: { enabled: true } },
			],
		]);
	});

	it("名前と無効化を一度に変えると、記録は 2 行", async () => {
		await insertServer("s1", "s1.access");
		expect(
			(await patch("s1", { display_name: "n", enabled: false })).status,
		).toBe(200);
		expect((await audits()).map((a) => a.action)).toEqual([
			"server.update",
			"server.disable",
		]);
	});

	it("値が同じなら 200 で、記録しない", async () => {
		await insertServer("s1", "s1.access");
		const res = await patch("s1", {
			display_name: "server s1",
			access_client_id: "s1.access",
			enabled: true,
		});
		expect(res.status).toBe(200);
		expect(await auditCount()).toBe(0);
	});

	it("ほかのサーバーの Client ID には変えられない(409)", async () => {
		await insertServer("s1", "s1.access");
		await insertServer("s2", "s2.access", false);
		const res = await patch("s1", { access_client_id: "s2.access" });
		expect(res.status).toBe(409);
		expect((await serverRows())[0]).toMatchObject({
			access_client_id: "s1.access",
		});
		expect(await auditCount()).toBe(0);
	});

	it("存在しない id は 404、空の変更と不正な値は 400", async () => {
		await insertServer("s1", "s1.access");
		expect((await patch("nope", { enabled: false })).status).toBe(404);
		expect((await patch("s1", {})).status).toBe(400);
		expect((await patch("s1", { enabled: "no" })).status).toBe(400);
		expect((await patch("s1", { id: "s2" })).status).toBe(400);
		expect((await patch("s1", { access_client_id: "abc123" })).status).toBe(
			400,
		);
		expect(await auditCount()).toBe(0);
	});
});

describe("変更と記録は一体", () => {
	const now = new Date("2026-12-17T00:00:00Z");
	const values = (id: string, enabled = true) => ({
		display_name: `server ${id}`,
		access_client_id: `${id}.access`,
		enabled,
		notify: "all" as const,
	});

	it("登録の途中で失敗(重複)すれば、行も記録も残らない", async () => {
		await insertServer("s1", "s1.access");
		await expect(
			applyServerChange(
				env.DB,
				{
					kind: "create",
					id: "s2",
					values: { ...values("s2"), access_client_id: "s1.access" },
				},
				"owner@example.com",
				now,
			),
		).rejects.toThrow("UNIQUE constraint failed: servers.access_client_id");
		expect(await serverRows()).toHaveLength(1);
		expect(await auditCount()).toBe(0);
	});

	it("変更の途中で失敗(重複)すれば、行も記録も変わらない", async () => {
		await insertServer("s1", "s1.access");
		await insertServer("s2", "s2.access");
		await expect(
			applyServerChange(
				env.DB,
				{
					kind: "update",
					id: "s1",
					before: values("s1"),
					after: { ...values("s1", false), access_client_id: "s2.access" },
				},
				"owner@example.com",
				now,
			),
		).rejects.toThrow("UNIQUE constraint failed");
		expect((await serverRows())[0]).toMatchObject({
			access_client_id: "s1.access",
			enabled: 1,
		});
		expect(await auditCount()).toBe(0);
	});

	describe("記録の書き込みだけが失敗したら", () => {
		beforeEach(async () => {
			await env.DB.prepare(
				"CREATE TRIGGER audit_fail BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'audit failed'); END",
			).run();
		});
		afterEach(async () => {
			await env.DB.prepare("DROP TRIGGER IF EXISTS audit_fail").run();
		});

		it("登録も戻る", async () => {
			await expect(
				applyServerChange(
					env.DB,
					{ kind: "create", id: "s2", values: values("s2") },
					"owner@example.com",
					now,
				),
			).rejects.toThrow("audit failed");
			expect(await serverRows()).toEqual([]);
		});

		it("変更も戻る", async () => {
			await insertServer("s1", "s1.access");
			await expect(
				applyServerChange(
					env.DB,
					{
						kind: "update",
						id: "s1",
						before: values("s1"),
						after: { ...values("s1", false), display_name: "x" },
					},
					"owner@example.com",
					now,
				),
			).rejects.toThrow("audit failed");
			expect((await serverRows())[0]).toMatchObject({
				display_name: "server s1",
				enabled: 1,
			});
		});
	});

	it("読んだ後に通知の選択が変わっていれば、書き換えず記録もしない", async () => {
		await insertServer("s1", "s1.access");
		await env.DB.prepare(
			"UPDATE servers SET notify = 'off' WHERE id = 's1'",
		).run();
		const changed = await applyServerChange(
			env.DB,
			{
				kind: "update",
				id: "s1",
				before: values("s1"),
				after: { ...values("s1"), display_name: "mine" },
			},
			"owner@example.com",
			now,
		);
		expect(changed).toBe(0);
		expect(
			await env.DB.prepare("SELECT display_name, notify FROM servers").first(),
		).toEqual({ display_name: "server s1", notify: "off" });
		expect(await auditCount()).toBe(0);
	});

	it("読んだ後に別の変更が入っていれば、書き換えず記録もしない(0 を返す)", async () => {
		await insertServer("s1", "s1.access");
		await env.DB.prepare(
			"UPDATE servers SET display_name = 'other' WHERE id = 's1'",
		).run();
		const changed = await applyServerChange(
			env.DB,
			{
				kind: "update",
				id: "s1",
				before: values("s1"),
				after: { ...values("s1", false), display_name: "mine" },
			},
			"owner@example.com",
			now,
		);
		expect(changed).toBe(0);
		expect((await serverRows())[0]).toMatchObject({
			display_name: "other",
			enabled: 1,
		});
		expect(await auditCount()).toBe(0);
	});
});
