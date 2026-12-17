import {
	createExecutionContext,
	createScheduledController,
	waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { CRONS } from "../src/worker/cron";
import worker from "../src/worker/index";
import wranglerConfig from "../wrangler.jsonc?raw";

describe("Cron", () => {
	it("wrangler.jsonc の triggers.crons と、コードの値が同じ", () => {
		const m = wranglerConfig.match(/"crons":\s*\[([^\]]*)\]/);
		const listed = [...(m?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((x) => x[1]);
		expect(listed.sort()).toEqual(Object.values(CRONS).sort());
	});

	it("知らない cron の値では何もしない", async () => {
		await env.DB.prepare("DELETE FROM image_checks").run();
		const ctx = createExecutionContext();
		await worker.scheduled(
			createScheduledController({ cron: "0 0 * * *" }),
			env,
			ctx,
		);
		await waitOnExecutionContext(ctx);
		const n = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM image_checks",
		).first<{ n: number }>();
		expect(n?.n).toBe(0);
	});
});
