// 設定での、無効のサーバーの削除(docs/spec/screens.md の ④「削除」)。
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import hostOnly from "../../fixtures/ingest/v1/host-only.json";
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
import { applyServerDelete, storeIngest } from "./settings-helpers";

let keys: Keys;
let app: ReturnType<typeof testApp>;
let owner: string;
let viewer: string;

const ORIGIN = "http://localhost";
const now = new Date("2026-12-21T00:00:00Z");

beforeAll(async () => {
	keys = await makeKeys();
	app = testApp(keys);
	owner = await sign(keys, userClaims);
	viewer = await sign(keys, viewerClaims);
});

beforeEach(async () => {
	await env.DB.batch(
		[
			"metrics",
			"snapshots",
			"audit_log",
			"servers",
			"image_checks",
			"manifest_platforms",
		].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
	);
});

function del(
	id: string,
	r: {
		token?: string;
		headers?: Record<string, string>;
		body?: string | null;
	} = {},
) {
	const headers: Record<string, string> = {
		"Cf-Access-Jwt-Assertion": r.token ?? owner,
		Origin: ORIGIN,
		"Content-Type": "application/json",
		...r.headers,
	};
	for (const [k, v] of Object.entries(headers)) if (v === "") delete headers[k];
	return app.request(
		`${ORIGIN}/api/settings/servers/${id}`,
		{
			method: "DELETE",
			headers,
			body: r.body === undefined ? "{}" : (r.body ?? undefined),
		},
		env,
	);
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

async function count(sql: string, ...args: unknown[]) {
	const row = await env.DB.prepare(sql)
		.bind(...args)
		.first<{ n: number }>();
	return row?.n ?? 0;
}

/** サーバーに snapshot と metrics を n 行入れる。 */
async function seed(id: string, n = 3) {
	await storeIngest(env.DB, id, hostOnly as never, now);
	await env.DB.prepare(
		`WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ?)
		 INSERT INTO metrics (server_id, received_at, cpu_percent, mem_used_bytes, mem_total_bytes, disk_used_max_ratio)
		 SELECT ?, '2026-12-20T00:00:00Z', 1, 1, 2, 0.5 FROM k`,
	)
		.bind(n - 1, id)
		.run();
}

async function seedShared() {
	await env.DB.batch([
		env.DB.prepare(
			"INSERT INTO image_checks (ref, arch, seen_at) VALUES ('docker.io/library/nginx:latest', 'amd64', '2026-12-20T00:00:00Z')",
		),
		env.DB.prepare(
			"INSERT INTO manifest_platforms (repo, digest, arch, status, fetched_at, seen_at) VALUES ('docker.io/library/nginx', 'sha256:aa', 'amd64', 'not_found', '2026-12-20T00:00:00Z', '2026-12-20T00:00:00Z')",
		),
	]);
}

const rows = async (id: string) => ({
	servers: await count("SELECT COUNT(*) AS n FROM servers WHERE id = ?", id),
	snapshots: await count(
		"SELECT COUNT(*) AS n FROM snapshots WHERE server_id = ?",
		id,
	),
	metrics: await count(
		"SELECT COUNT(*) AS n FROM metrics WHERE server_id = ?",
		id,
	),
});
const audits = () => count("SELECT COUNT(*) AS n FROM audit_log");

describe("拒否", () => {
	it("有効なサーバーは 409 で、何も消えず記録も無い", async () => {
		await insertServer("s1", "s1.access");
		await seed("s1");
		const res = await del("s1");
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: "changed" });
		expect(await rows("s1")).toEqual({ servers: 1, snapshots: 1, metrics: 3 });
		expect(await audits()).toBe(0);
	});

	it("viewer とサーバーの Service Token は 403 で、何も消えない", async () => {
		await insertServer("s1", "s1.access", false);
		await seed("s1");
		expect((await del("s1", { token: viewer })).status).toBe(403);
		const service = await sign(keys, serviceClaims("s1.access"));
		expect((await del("s1", { token: service })).status).toBe(403);
		expect(await rows("s1")).toEqual({ servers: 1, snapshots: 1, metrics: 3 });
		expect(await audits()).toBe(0);
	});

	it.each([
		["Origin が無い", { Origin: "" }],
		["別の origin", { Origin: "https://evil.example" }],
		["Content-Type が text/plain", { "Content-Type": "text/plain" }],
		["Sec-Fetch-Site が cross-site", { "Sec-Fetch-Site": "cross-site" }],
	])("operator でも、%s なら 403 で、何も消えない", async (_n, headers) => {
		await insertServer("s1", "s1.access", false);
		await seed("s1");
		expect((await del("s1", { headers })).status).toBe(403);
		expect(await rows("s1")).toEqual({ servers: 1, snapshots: 1, metrics: 3 });
		expect(await audits()).toBe(0);
	});

	it("本文が空、または余計な項目があれば 400。存在しない id は 404", async () => {
		await insertServer("s1", "s1.access", false);
		expect((await del("s1", { body: null })).status).toBe(400);
		expect((await del("s1", { body: '{"force":true}' })).status).toBe(400);
		expect((await del("nope")).status).toBe(404);
		expect(await rows("s1")).toMatchObject({ servers: 1 });
		expect(await audits()).toBe(0);
	});
});

describe("削除", () => {
	it("無効のサーバーを、snapshot と metrics ごと消し、記録を 1 行残す。ほかは変わらない", async () => {
		await insertServer("s1", "s1.access", false);
		await insertServer("s2", "s2.access");
		await seed("s1", 2000);
		await seed("s2", 5);
		await seedShared();

		const res = await del("s1");
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ deleted: true });
		expect(await rows("s1")).toEqual({ servers: 0, snapshots: 0, metrics: 0 });
		expect(await rows("s2")).toEqual({ servers: 1, snapshots: 1, metrics: 5 });
		expect(await count("SELECT COUNT(*) AS n FROM image_checks")).toBe(1);
		expect(await count("SELECT COUNT(*) AS n FROM manifest_platforms")).toBe(1);

		const { results } = await env.DB.prepare(
			"SELECT actor, action, target_id, detail FROM audit_log",
		).all<{
			actor: string;
			action: string;
			target_id: string;
			detail: string;
		}>();
		expect(results).toHaveLength(1);
		expect(results[0]).toMatchObject({
			actor: userClaims.email,
			action: "server.delete",
			target_id: "s1",
		});
		expect(JSON.parse(results[0]?.detail ?? "null")).toEqual({
			before: {
				display_name: "server s1",
				access_client_id: "s1.access",
				enabled: false,
				notify: "all",
			},
			after: null,
		});

		// 2 回目は 404。
		expect((await del("s1")).status).toBe(404);
		expect(await audits()).toBe(1);
	});

	it("消した後、同じ Client ID の Token は 403。登録し直すと新しいサーバーとして 201 で、送れる", async () => {
		await insertServer("s1", "s1.access", false);
		await seed("s1");
		expect((await del("s1")).status).toBe(200);
		expect((await ingest("s1.access")).status).toBe(403);

		const res = await app.request(
			`${ORIGIN}/api/settings/servers`,
			{
				method: "POST",
				headers: {
					"Cf-Access-Jwt-Assertion": owner,
					Origin: ORIGIN,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					display_name: "again",
					access_client_id: "s1.access",
				}),
			},
			env,
		);
		expect(res.status).toBe(201);
		const { id } = (await res.json()) as { id: string };
		expect(id).not.toBe("s1");
		expect((await ingest("s1.access")).status).toBe(200);
		expect(await rows(id)).toMatchObject({ servers: 1, snapshots: 1 });
	});

	it("手元の D1 は外部キーを強制する(子があればサーバーの行だけは消せない)", async () => {
		await insertServer("s1", "s1.access", false);
		await seed("s1");
		await expect(
			env.DB.prepare("DELETE FROM servers WHERE id = 's1'").run(),
		).rejects.toThrow(/FOREIGN KEY/);
	});

	it("消したサーバーへの取り込みの書き込みは失敗し、行は増えない", async () => {
		await insertServer("s1", "s1.access", false);
		expect((await del("s1")).status).toBe(200);
		await expect(
			storeIngest(env.DB, "s1", hostOnly as never, now),
		).rejects.toThrow();
		expect(await rows("s1")).toEqual({ servers: 0, snapshots: 0, metrics: 0 });
	});
});

describe("同時の変更", () => {
	const before = {
		display_name: "server s1",
		access_client_id: "s1.access",
		notify: "all" as const,
	};

	it("変わっていなければ 1 を返す(metrics の行の数ではなく、消したサーバーの行の数)", async () => {
		await insertServer("s1", "s1.access", false);
		await seed("s1", 5);
		expect(
			await applyServerDelete(env.DB, "s1", before, "owner@example.com", now),
		).toBe(1);
	});

	it("読んだ後に有効に戻されていれば、何も消さず記録もしない(0 を返す)", async () => {
		await insertServer("s1", "s1.access", false);
		await seed("s1");
		await env.DB.prepare(
			"UPDATE servers SET enabled = 1 WHERE id = 's1'",
		).run();
		expect(
			await applyServerDelete(env.DB, "s1", before, "owner@example.com", now),
		).toBe(0);
		expect(await rows("s1")).toEqual({ servers: 1, snapshots: 1, metrics: 3 });
		expect(await audits()).toBe(0);
	});

	it.each([
		["名前", "display_name = 'other'"],
		["通知の選択", "notify = 'off'"],
	])("読んだ後に%sが変わっていれば、何も消さず記録もしない", async (_, set) => {
		await insertServer("s1", "s1.access", false);
		await seed("s1");
		await env.DB.prepare(`UPDATE servers SET ${set} WHERE id = 's1'`).run();
		expect(
			await applyServerDelete(env.DB, "s1", before, "owner@example.com", now),
		).toBe(0);
		expect(await rows("s1")).toEqual({ servers: 1, snapshots: 1, metrics: 3 });
		expect(await audits()).toBe(0);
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

		it("削除も戻る", async () => {
			await insertServer("s1", "s1.access", false);
			await seed("s1");
			await expect(
				applyServerDelete(env.DB, "s1", before, "owner@example.com", now),
			).rejects.toThrow("audit failed");
			expect(await rows("s1")).toEqual({
				servers: 1,
				snapshots: 1,
				metrics: 3,
			});
		});
	});
});
