import { env } from "cloudflare:workers";
import { base64url, SignJWT } from "jose";
import { beforeAll, describe, expect, it, vi } from "vitest";
import hostOnly from "../../fixtures/ingest/v1/host-only.json";
import { jwksUrl, principalOf } from "../src/worker/auth";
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

let keys: Keys;
let app: ReturnType<typeof testApp>;

beforeAll(async () => {
	keys = await makeKeys();
	app = testApp(keys);
});

function get(path: string, token?: string, bindings: Env = env) {
	const headers = token ? { "Cf-Access-Jwt-Assertion": token } : undefined;
	return app.request(path, { headers }, bindings);
}

function payloadFor(hostname: string) {
	return JSON.stringify({ ...hostOnly, host: { ...hostOnly.host, hostname } });
}

function ingest(token: string, body = payloadFor("example-host")) {
	return app.request(
		"/api/ingest",
		{
			method: "POST",
			headers: {
				"Cf-Access-Jwt-Assertion": token,
				"Content-Type": "application/json",
			},
			body,
		},
		env,
	);
}

describe("JWT の検証(拒否する側)", () => {
	it("ヘッダが無ければ 401", async () => {
		const res = await get("/api/me");
		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({ error: "unauthenticated" });
	});

	it("形の壊れたトークンは 401", async () => {
		expect((await get("/api/me", "not-a-jwt")).status).toBe(401);
	});

	it("信頼していない鍵の署名は 401", async () => {
		const token = await sign(keys, userClaims, { key: keys.other });
		expect((await get("/api/me", token)).status).toBe(401);
	});

	it("aud が違えば 401", async () => {
		const token = await sign(keys, userClaims, { audience: "other-aud" });
		expect((await get("/api/me", token)).status).toBe(401);
	});

	it("iss が違えば 401", async () => {
		const token = await sign(keys, userClaims, {
			issuer: "https://other-team.cloudflareaccess.com",
		});
		expect((await get("/api/me", token)).status).toBe(401);
	});

	it("期限切れは 401", async () => {
		const past = Math.floor(Date.now() / 1000) - 3600;
		const token = await sign(keys, userClaims, { expiresIn: past });
		expect((await get("/api/me", token)).status).toBe(401);
	});

	it("exp が無ければ 401", async () => {
		const token = await new SignJWT(userClaims)
			.setProtectedHeader({ alg: "RS256", kid: "trusted" })
			.setIssuedAt()
			.setIssuer(`https://${env.ACCESS_TEAM_DOMAIN}`)
			.setAudience(env.ACCESS_AUD)
			.sign(keys.trusted);
		expect((await get("/api/me", token)).status).toBe(401);
	});

	it("nbf が未来なら 401", async () => {
		const future = Math.floor(Date.now() / 1000) + 3600;
		const token = await sign(keys, userClaims, { notBefore: future });
		expect((await get("/api/me", token)).status).toBe(401);
	});

	it("alg none は 401", async () => {
		const enc = (v: object) => base64url.encode(JSON.stringify(v));
		const now = Math.floor(Date.now() / 1000);
		const token = `${enc({ alg: "none", kid: "trusted" })}.${enc({
			...userClaims,
			iss: `https://${env.ACCESS_TEAM_DOMAIN}`,
			aud: env.ACCESS_AUD,
			iat: now,
			exp: now + 300,
		})}.`;
		expect((await get("/api/me", token)).status).toBe(401);
	});

	it("HS256(共有鍵)の署名は 401", async () => {
		const token = await new SignJWT(userClaims)
			.setProtectedHeader({ alg: "HS256", kid: "trusted" })
			.setIssuer(`https://${env.ACCESS_TEAM_DOMAIN}`)
			.setAudience(env.ACCESS_AUD)
			.setExpirationTime("5m")
			.sign(new TextEncoder().encode("a-shared-secret-that-is-long-enough"));
		expect((await get("/api/me", token)).status).toBe(401);
	});

	it("email も common_name も無ければ 401", async () => {
		const token = await sign(keys, { sub: "x", type: "app" });
		expect((await get("/api/me", token)).status).toBe(401);
	});

	it("API 以外のパス(静的ファイル)も、ヘッダが無ければ 401", async () => {
		expect((await get("/")).status).toBe(401);
		expect((await get("/assets/index.js")).status).toBe(401);
		expect((await get("/servers/abc")).status).toBe(401);
	});
});

describe("設定が欠けているとき", () => {
	it.each([
		["ACCESS_AUD が空", { ACCESS_AUD: "" }],
		["ACCESS_TEAM_DOMAIN が空", { ACCESS_TEAM_DOMAIN: "" }],
		[
			"ACCESS_TEAM_DOMAIN にスキームを含む",
			{ ACCESS_TEAM_DOMAIN: "https://test-team.cloudflareaccess.com" },
		],
		[
			"ACCESS_TEAM_DOMAIN に / を含む",
			{ ACCESS_TEAM_DOMAIN: "test-team.cloudflareaccess.com/" },
		],
	])("%s なら、正しいトークンでも 500 で通さない", async (_name, override) => {
		const token = await sign(keys, userClaims);
		const res = await get("/api/me", token, { ...env, ...override });
		expect(res.status).toBe(500);
		expect(await res.json()).toEqual({ error: "misconfigured" });
	});
});

describe("利用者(ブラウザ)", () => {
	it("/api/me は email と役割を返す(OPERATOR_EMAILS にあれば operator)", async () => {
		const res = await get("/api/me", await sign(keys, userClaims));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			email: "owner@example.com",
			role: "operator",
		});
		const viewer = await get("/api/me", await sign(keys, viewerClaims));
		expect(await viewer.json()).toEqual({
			email: "viewer@example.com",
			role: "viewer",
		});
	});

	it("/api/health は ok を返す", async () => {
		const token = await sign(keys, userClaims);
		const res = await get("/api/health", token);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true });
	});

	it("未定義の /api のパスは JSON の 404", async () => {
		const token = await sign(keys, userClaims);
		const res = await get("/api/nope", token);
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: "not_found" });
	});

	it("/api/ingest は 403", async () => {
		const token = await sign(keys, userClaims);
		expect((await ingest(token)).status).toBe(403);
	});
});

describe("サーバー(Service Token)", () => {
	it("登録済みの Client ID なら、その行のサーバーとして記録される(2 台のうち正しい方)", async () => {
		await insertServer("srv-a", "client-a.access");
		await insertServer("srv-b", "client-b.access");

		const resA = await ingest(
			await sign(keys, serviceClaims("client-a.access")),
			payloadFor("host-a"),
		);
		expect(resA.status).toBe(200);
		const resB = await ingest(
			await sign(keys, serviceClaims("client-b.access")),
			payloadFor("host-b"),
		);
		expect(resB.status).toBe(200);

		const rows = await env.DB.prepare(
			"SELECT server_id, hostname FROM snapshots ORDER BY server_id",
		).all();
		expect(rows.results).toEqual([
			{ server_id: "srv-a", hostname: "host-a" },
			{ server_id: "srv-b", hostname: "host-b" },
		]);
	});

	it("未登録の Client ID は 403 で、その Client ID だけをログに残す", async () => {
		await insertServer("srv-c", "client-c.access");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const res = await ingest(
				await sign(keys, serviceClaims("client-unknown.access")),
			);
			expect(res.status).toBe(403);
			expect(warn).toHaveBeenCalledTimes(1);
			expect(warn.mock.calls[0]?.[1]).toEqual({
				client_id: "client-unknown.access",
			});
		} finally {
			warn.mockRestore();
		}
	});

	it("無効化したサーバーは 403 で、その Client ID をログに残す", async () => {
		await insertServer("srv-d", "client-d.access", false);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const res = await ingest(
				await sign(keys, serviceClaims("client-d.access")),
			);
			expect(res.status).toBe(403);
			expect(warn.mock.calls[0]?.[1]).toEqual({ client_id: "client-d.access" });
		} finally {
			warn.mockRestore();
		}
	});

	it("利用者向けの API は 403", async () => {
		await insertServer("srv-e", "client-e.access");
		const token = await sign(keys, serviceClaims("client-e.access"));
		expect((await get("/api/me", token)).status).toBe(403);
		expect((await get("/api/health", token)).status).toBe(403);
	});
});

describe("主体と鍵の URL", () => {
	it("email があれば user、無く common_name があれば service", () => {
		expect(principalOf({ email: "a@example.com", common_name: "x" })).toEqual({
			kind: "user",
			email: "a@example.com",
		});
		expect(principalOf({ common_name: "x.access" })).toEqual({
			kind: "service",
			clientId: "x.access",
		});
		expect(principalOf({ email: "", common_name: "" })).toBeNull();
		expect(principalOf({ email: 1 })).toBeNull();
	});

	it("JWKS の URL はチームのドメインから作る", () => {
		expect(jwksUrl("test-team.cloudflareaccess.com").href).toBe(
			"https://test-team.cloudflareaccess.com/cdn-cgi/access/certs",
		);
	});
});
