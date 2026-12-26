// コンテナの保存と表示(docs/spec/ingest-api.md、screens.md)。packages.test.ts と同じ組み合わせを確かめる。
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import old from "../../fixtures/ingest/v1/agent-0.1.0/full.json";
import edge from "../../fixtures/ingest/v1/containers-edge.json";
import partial from "../../fixtures/ingest/v1/docker-partial.json";
import full from "../../fixtures/ingest/v1/full.json";
import hostOnly from "../../fixtures/ingest/v1/host-only.json";
import podman from "../../fixtures/ingest/v1/podman-unsupported.json";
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
	for (const id of ["ct-a", "ct-b", "ct-p"]) await addServer(id);
});

type Payload = Record<string, unknown>;
const base = (): Payload => structuredClone(hostOnly) as Payload;
const withEdge = (): Payload => structuredClone(edge) as Payload;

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
		"SELECT containers_state, containers, containers_ok_at, packages_state, received_at FROM snapshots WHERE server_id = ?",
	)
		.bind(id)
		.first<Record<string, string | null>>();
}

describe("保存", () => {
	it("オブジェクトなら ok。ナノ秒の時刻、sha256 の image、started_at null も受け付ける", async () => {
		await ingest("ct-a", withEdge());
		const r = await row("ct-a");
		expect(r?.containers_state).toBe("ok");
		expect(r?.containers_ok_at).toBe(r?.received_at);
		expect(JSON.parse(r?.containers ?? "null")).toEqual(edge.containers);
	});

	it("ok の後の null は前回の値を残し、packages の扱いとは独立", async () => {
		await ingest("ct-a", withEdge());
		const before = await row("ct-a");
		await new Promise((r) => setTimeout(r, 5));
		await ingest("ct-a", { ...base(), containers: null });
		const after = await row("ct-a");
		expect(after?.containers_state).toBe("failed");
		expect(after?.containers).toBe(before?.containers);
		expect(after?.containers_ok_at).toBe(before?.containers_ok_at);
		expect(after?.packages_state).toBe("not_collected");
	});

	it("packages だけが取得失敗でも、containers は今回の値で書く", async () => {
		await ingest("ct-a", withEdge());
		await ingest("ct-a", { ...base(), packages: null });
		const r = await row("ct-a");
		expect(r?.packages_state).toBe("failed");
		expect(r?.containers_state).toBe("not_collected");
		expect(r?.containers).toBeNull();
	});

	it("ok の後の省略は、前回の値を消す", async () => {
		await ingest("ct-a", withEdge());
		await ingest("ct-a", base());
		const r = await row("ct-a");
		expect(r?.containers_state).toBe("not_collected");
		expect(r?.containers).toBeNull();
		expect(r?.containers_ok_at).toBeNull();
	});

	it("最初の受信が取得失敗なら、値は無い", async () => {
		await addServer("ct-first");
		await ingest("ct-first", { ...base(), containers: null });
		expect((await detail("ct-first")).containers).toEqual({
			state: "failed",
			data: null,
		});
	});

	it("あるサーバーの受信は、別のサーバーの値に触れない", async () => {
		await ingest("ct-b", withEdge());
		const b = await row("ct-b");
		await ingest("ct-a", base());
		await ingest("ct-a", { ...base(), containers: null });
		expect(await row("ct-b")).toEqual(b);
	});
});

describe("表示", () => {
	it("件数、稼働中の数、並び(プロジェクト、サービス、名前。Compose 外は最後)", async () => {
		await ingest("ct-a", withEdge());
		const c = (await detail("ct-a")).containers;
		expect(c.state).toBe("ok");
		expect(c.data?.runtime).toBe("docker");
		expect(c.data?.count).toBe(4);
		expect(c.data?.running).toBe(2);
		expect(c.data?.items.map((i) => i.name)).toEqual([
			"proj1-db-1",
			"proj1-web-1",
			"proj2-worker-1",
			"tool-once",
		]);
	});

	it("health と再起動の回数、unhealthy の数", async () => {
		await ingest("ct-a", structuredClone(full) as Payload);
		const c = (await detail("ct-a")).containers;
		expect(c.data?.unhealthy).toBe(1);
		expect(
			c.data?.items.map((i) => [i.name, i.health, i.restart_count]),
		).toEqual([
			["app-web-1", "unhealthy", 3],
			["standalone", null, 0],
		]);
	});

	it("止めたか一時停止したコンテナの unhealthy は、一覧でも詳細でも数えない", async () => {
		const p = structuredClone(full) as typeof full;
		const [web] = p.containers.items;
		if (!web) throw new Error("fixture が空");
		const of = (name: string, state: string) => ({ ...web, name, state });
		p.containers.items = [
			of("a", "running"),
			of("b", "exited"),
			of("c", "paused"),
			of("d", "running"),
		];
		await ingest("ct-a", p as Payload);
		const c = (await detail("ct-a")).containers;
		expect(c.data?.items.map((i) => i.health)).toEqual(
			Array(4).fill("unhealthy"),
		);
		expect(c.data?.unhealthy).toBe(2);
		const res = await app.request(
			"/api/servers",
			{ headers: { "Cf-Access-Jwt-Assertion": userToken } },
			env,
		);
		const s = ((await res.json()) as ServerListResponse).servers.find(
			(x) => x.id === "ct-a",
		)?.snapshot;
		expect(s?.containers.data?.unhealthy).toBe(2);
	});

	it("0.1.0 のエージェント(health と restart_count が無い)は、failed にせず null で返す", async () => {
		await ingest("ct-a", structuredClone(old) as Payload);
		const c = (await detail("ct-a")).containers;
		expect(c.state).toBe("ok");
		expect(c.data?.unhealthy).toBe(0);
		for (const i of c.data?.items ?? []) {
			expect([i.health, i.restart_count]).toEqual([null, null]);
		}
		expect(c.data?.items.length).toBeGreaterThan(0);
	});

	it("詳細を取れないコンテナがあっても、一覧の全部を新しい値で出し、ローカルでビルドしたとは言わない", async () => {
		await ingest("ct-a", structuredClone(full) as Payload);
		await ingest("ct-a", structuredClone(partial) as Payload);
		const d = await detail("ct-a");
		const c = d.containers;
		expect(c.state).toBe("ok");
		expect(
			c.data?.items.map((i) => [
				i.name,
				i.state,
				i.incomplete,
				i.restart_count,
				i.update.status,
				i.update.reason,
			]),
		).toEqual([
			// image がイメージ ID でも、「タグが無い」とは言わない。
			["app-db-1", "running", true, null, "unknown", "詳細を取れなかった"],
			["app-web-1", "running", false, 3, "pending", null],
			["standalone", "running", true, 0, "unknown", "詳細を取れなかった"],
		]);
		expect(c.data).toMatchObject({ count: 3, running: 3, unhealthy: 2 });
		expect(d.errors.map((e) => e.source)).toEqual(["docker"]);
	});

	describe("詳細を取れなかったコンテナの digest の引き継ぎ", () => {
		type Item = Record<string, unknown> & { name: string };
		const id = (c: string) => `sha256:${c.repeat(64)}`;
		const REF = "ghcr.io/ex/app:1";
		const good = (name: string, imageId: string): Item => ({
			name,
			compose_project: null,
			compose_service: null,
			image: REF,
			image_id: imageId,
			repo_digests: [`ghcr.io/ex/app@${id("1")}`],
			state: "running",
			started_at: "2026-12-01T00:00:00Z",
			health: "healthy",
			restart_count: 2,
		});
		const lost = (name: string, image: string, imageId: string): Item => ({
			name,
			compose_project: null,
			compose_service: null,
			image,
			image_id: imageId,
			repo_digests: [],
			state: "exited",
			started_at: null,
			health: null,
			incomplete: true,
		});
		const send = (server: string, items: Item[]) =>
			ingest(server, {
				...base(),
				containers: { runtime: "docker", supported: true, items },
			});
		const items = async (server: string) =>
			(await detail(server)).containers.data?.items.map((i) => [
				i.name,
				i.image,
				i.repo_digests.length,
				i.state,
				i.restart_count,
				i.update.reason,
			]);

		it("全部の詳細を取れない受信が続いても、状態は新しくし、digest は同じイメージから残す", async () => {
			await send("ct-a", [good("w", id("a")), good("x", id("a"))]);
			for (let i = 0; i < 2; i++) {
				// x は、タグが別のイメージに移った。
				await send("ct-a", [
					lost("w", REF, id("a")),
					lost("x", id("a"), id("a")),
				]);
				expect(await items("ct-a")).toEqual([
					["w", REF, 1, "exited", null, null],
					["x", REF, 1, "exited", null, null],
				]);
			}
		});

		it("イメージが違えば引き継がない。ほかのサーバーやコンテナの値も使わない", async () => {
			await send("ct-a", [good("w", id("a"))]);
			await send("ct-b", [good("w", id("b"))]);
			await send("ct-a", [
				lost("w", REF, id("b")),
				lost("y", id("a"), id("a")),
			]);
			expect(await items("ct-a")).toEqual([
				["w", REF, 0, "exited", null, "詳細を取れなかった"],
				["y", id("a"), 0, "exited", null, "詳細を取れなかった"],
			]);
		});

		it("最初から取れていないコンテナに、同じイメージの別のコンテナから引き継いで「タグが無い」と言わない", async () => {
			for (let i = 0; i < 2; i++) {
				await send("ct-a", [lost("w", id("a"), id("a")), good("x", id("a"))]);
				expect((await items("ct-a"))?.[0]).toEqual([
					"w",
					id("a"),
					0,
					"exited",
					null,
					"詳細を取れなかった",
				]);
			}
		});

		it("参照を変えて作り直したコンテナには引き継がない(イメージの詳細だけを取れない)", async () => {
			// 別のレジストリの同じ中身と、イメージ ID での固定。
			for (const image of ["lscr.io/ex/app:1", id("a")]) {
				await send("ct-a", [good("w", id("a"))]);
				await send("ct-a", [
					{
						...good("w", id("a")),
						image,
						repo_digests: [],
						incomplete: true,
					},
				]);
				expect(await items("ct-a")).toEqual([
					["w", image, 0, "running", 2, "詳細を取れなかった"],
				]);
			}
		});

		it("イメージの詳細だけを取れなければ、digest を引き継ぐ", async () => {
			await send("ct-a", [good("w", id("a"))]);
			await send("ct-a", [
				{ ...good("w", id("a")), repo_digests: [], incomplete: true },
			]);
			expect(await items("ct-a")).toEqual([["w", REF, 1, "running", 2, null]]);
		});

		it("詳細を取れたコンテナの空の digest には、引き継がない", async () => {
			await send("ct-a", [good("w", id("a"))]);
			await send("ct-a", [{ ...good("w", id("a")), repo_digests: [] }]);
			expect(await items("ct-a")).toEqual([
				["w", REF, 0, "running", 2, "ローカルでビルド"],
			]);
		});

		it("引き継ぐと膨らみすぎるなら、引き継がずに受け付ける", async () => {
			const long = Array.from(
				{ length: 16 },
				(_, i) => `ghcr.io/ex/${"r".repeat(400)}${i}@${id("1")}`,
			);
			await send("ct-a", [{ ...good("w", id("a")), repo_digests: long }]);
			await send(
				"ct-a",
				Array.from({ length: 100 }, () => lost("w", REF, id("a"))),
			);
			const got = (await detail("ct-a")).containers.data?.items ?? [];
			expect(got.length).toBe(100);
			expect(got.every((i) => i.repo_digests.length === 0)).toBe(true);
		});

		it("前回の値が壊れていても受け付ける", async () => {
			await send("ct-a", [good("w", id("a"))]);
			await env.DB.prepare(
				"UPDATE snapshots SET containers = '{' WHERE server_id = 'ct-a'",
			).run();
			await send("ct-a", [lost("w", REF, id("a"))]);
			expect((await items("ct-a"))?.length).toBe(1);
		});
	});

	it.each(["yes", 1, null])(
		"incomplete が真偽値でなければ 400: %s",
		async (v) => {
			const p = structuredClone(partial) as Payload & {
				containers: { items: Record<string, unknown>[] };
			};
			for (const i of p.containers.items) i.incomplete = v;
			await ingest("ct-a", p, 400);
		},
	);

	it("未知の health は 400", async () => {
		const p = structuredClone(full) as typeof full;
		(p.containers.items[0] as { health: string | null }).health = "none";
		await ingest("ct-a", p as Payload, 400);
	});

	it("podman は ok で、supported が false", async () => {
		await ingest("ct-p", podman as Payload);
		const c = (await detail("ct-p")).containers;
		expect(c.state).toBe("ok");
		expect(c.data).toMatchObject({
			runtime: "podman",
			supported: false,
			count: 0,
		});
	});

	it("一覧の API にも、件数と稼働中の数が出る", async () => {
		await ingest("ct-a", withEdge());
		const res = await app.request(
			"/api/servers",
			{ headers: { "Cf-Access-Jwt-Assertion": userToken } },
			env,
		);
		const body = (await res.json()) as ServerListResponse;
		const s = body.servers.find((x) => x.id === "ct-a");
		expect(s?.snapshot?.containers).toMatchObject({
			state: "ok",
			data: { count: 4, running: 2 },
		});
	});

	it("保存された JSON が壊れていても API は失敗せず、failed で data は null", async () => {
		await ingest("ct-a", withEdge());
		for (const broken of [
			"{not json",
			'{"runtime":"lxc","supported":true,"items":[]}',
		]) {
			await env.DB.prepare(
				"UPDATE snapshots SET containers = ? WHERE server_id = 'ct-a'",
			)
				.bind(broken)
				.run();
			expect((await detail("ct-a")).containers).toEqual({
				state: "failed",
				data: null,
			});
		}
	});
});
