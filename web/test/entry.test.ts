import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// 本番の入口(src/worker/index.ts)を通す。外部の JWKS を取りに行く前に決まる拒否だけを確かめる。
describe("本番の入口", () => {
	it("ヘッダが無ければ 401", async () => {
		const res = await exports.default.fetch("https://example.com/api/health");
		expect(res.status).toBe(401);
	});

	it("静的ファイルのパスも、ヘッダが無ければ 401", async () => {
		const res = await exports.default.fetch("https://example.com/");
		expect(res.status).toBe(401);
	});

	it("形の壊れたトークンは 401", async () => {
		const res = await exports.default.fetch("https://example.com/api/health", {
			headers: { "Cf-Access-Jwt-Assertion": "not-a-jwt" },
		});
		expect(res.status).toBe(401);
	});
});
