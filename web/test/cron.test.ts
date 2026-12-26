import {
	createExecutionContext,
	createScheduledController,
	waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { RELEASES_URL } from "../src/worker/agentRelease";
import { CRONS } from "../src/worker/cron";
import worker from "../src/worker/index";
import wranglerConfig from "../wrangler.jsonc?raw";

describe("Cron", () => {
	it("wrangler.jsonc の triggers.crons と、コードの値が同じ", () => {
		const m = wranglerConfig.match(/"crons":\s*\[([^\]]*)\]/);
		const listed = [...(m?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((x) => x[1]);
		expect(listed.sort()).toEqual(Object.values(CRONS).sort());
	});

	it("毎時の Cron は、GH_RELEASES_TOKEN を GitHub の API にだけ付ける", async () => {
		await env.DB.prepare("DELETE FROM agent_release").run();
		const sent: [string, string | null][] = [];
		const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (r) => {
			const req = r as Request;
			sent.push([req.url, req.headers.get("authorization")]);
			return new Response("[]", { status: 200 });
		});
		const ctx = createExecutionContext();
		await worker.scheduled(
			createScheduledController({ cron: CRONS.imageChecks }),
			{ ...env, GH_RELEASES_TOKEN: "dummy_Token_0123" },
			ctx,
		);
		await waitOnExecutionContext(ctx);
		spy.mockRestore();
		expect(sent).toEqual([[RELEASES_URL, "Bearer dummy_Token_0123"]]);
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
