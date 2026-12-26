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
import { FakeRegistry } from "./fake-registry";
import { insertServer } from "./helpers";

describe("Cron", () => {
	it("wrangler.jsonc の triggers.crons と、コードの値が同じ", () => {
		const m = wranglerConfig.match(/"crons":\s*\[([^\]]*)\]/);
		const listed = [...(m?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((x) => x[1]);
		expect(listed.sort()).toEqual(Object.values(CRONS).sort());
	});

	it("毎時の Cron は、GH_RELEASES_TOKEN を GitHub の API にだけ付け、レジストリには送らない", async () => {
		const TOKEN = "dummy_Token_0123";
		const old = `sha256:${"b".repeat(64)}`;
		await env.DB.batch(
			["agent_release", "image_checks", "image_tags"].map((t) =>
				env.DB.prepare(`DELETE FROM ${t}`),
			),
		);
		await insertServer("cron-1", "cron-1.access");
		const items = ["nginx:1.0.0", "ghcr.io/ex/app:1.0.0"].map((image) => ({
			name: image,
			compose_project: null,
			compose_service: null,
			image,
			image_id: `sha256:${"a".repeat(64)}`,
			repo_digests: [`${image.replace(":1.0.0", "")}@${old}`],
			state: "running",
			started_at: null,
		}));
		await env.DB.prepare(
			`INSERT INTO snapshots (server_id, received_at, collected_at, schema_version, agent_version, hostname, os, kernel, arch,
			 uptime_sec, cpu_percent, load1, load5, load15, mem_total_bytes, mem_used_bytes, disks, errors,
			 containers_state, containers, containers_ok_at)
			 VALUES ('cron-1', ?1, ?1, 1, '0.1.0', 'h', 'os', 'k', 'amd64', 1, 0, 0, 0, 0, 1, 1, '[]', '[]', 'ok', ?2, ?1)`,
		)
			.bind(
				new Date().toISOString(),
				JSON.stringify({ runtime: "docker", supported: true, items }),
			)
			.run();

		// レジストリの照合(token の取得を含む)とタグの一覧まで、実際に進ませる。
		const r = new FakeRegistry();
		r.manifest(old, `sha256:${"c".repeat(64)}`);
		for (const [host, repo] of [
			["registry-1.docker.io", "library/nginx"],
			["ghcr.io", "ex/app"],
		] as const) {
			r.tag(host, repo, "1.0.0", old);
			r.lists.set(`${host}/${repo}`, ["1.0.0", "1.1.0"]);
		}
		const sent: Request[] = [];
		const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (x) => {
			const req = x as Request;
			sent.push(req);
			return req.url === RELEASES_URL
				? new Response("[]", { status: 200 })
				: r.fetch(req);
		});
		const ctx = createExecutionContext();
		await worker.scheduled(
			createScheduledController({ cron: CRONS.imageChecks }),
			{ ...env, GH_RELEASES_TOKEN: TOKEN },
			ctx,
		);
		await waitOnExecutionContext(ctx);
		spy.mockRestore();

		// Basic 認証の中に入っていても気づけるよう、復号した値も見る。
		const leaks = (q: Request) =>
			[q.url, ...[...q.headers].map(([, v]) => v)].some((v) => {
				const b64 = /^Basic (.+)$/i.exec(v)?.[1];
				return v.includes(TOKEN) || (b64 && atob(b64).includes(TOKEN));
			});
		expect(sent.filter(leaks).map((q) => q.url)).toEqual([RELEASES_URL]);
		// 上の確認が空振りでないよう、どちらのレジストリでもタグの一覧まで進んだことを確かめる。
		for (const part of [
			"registry-1.docker.io/v2/library/nginx/manifests/",
			"auth.docker.io/token",
			"ghcr.io/v2/ex/app/manifests/",
			"ghcr.io/v2/ex/app/tags/list",
			"registry-1.docker.io/v2/library/nginx/tags/list",
			"ghcr.io/token",
		]) {
			expect(
				sent.some((q) => q.url.includes(part)),
				part,
			).toBe(true);
		}
		expect(
			sent.find((q) => q.url === RELEASES_URL)?.headers.get("authorization"),
		).toBe(`Bearer ${TOKEN}`);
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
