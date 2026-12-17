import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("/api", () => {
	it("GET /api/health は ok を返す", async () => {
		const res = await exports.default.fetch("https://example.com/api/health");
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true });
	});

	it("未定義の /api のパスは JSON の 404 を返す", async () => {
		const res = await exports.default.fetch("https://example.com/api/nope");
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: "not_found" });
	});
});
