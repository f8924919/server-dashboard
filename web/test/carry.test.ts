// 詳細を取れなかったコンテナへの、前回の digest の引き継ぎ(docs/spec/ingest-api.md)。
// レジストリの確認の結果も入れ、サーバーの画面、ダッシュボードの件数、更新一覧の 3 つで確かめる。
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import hostOnly from "../../fixtures/ingest/v1/host-only.json";
import type {
	ServerDetailResponse,
	ServerListResponse,
	UpdatesResponse,
} from "../src/shared/api";
import { LIMITS } from "../src/worker/ingest/schema";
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

const h = (c: string) => `sha256:${c.repeat(64)}`;
const ID_A = h("a");
const ID_B = h("b");
// app:1 は、手元(h("1"))とレジストリの版が違う(更新あり)。app:2 と db:1 は同じ(最新)。
const APP = "ghcr.io/ex/app:1";
const APP2 = "ghcr.io/ex/app:2";
const DB = "ghcr.io/ex/db:1";
// 判定に使うのは 2 個目。digest の一部だけを引き継ぐと、更新が消える。
const APP_DIGESTS = [`lscr.io/ex/app@${h("1")}`, `ghcr.io/ex/app@${h("1")}`];
const DB_DIGEST = `ghcr.io/ex/db@${h("5")}`;
const LOST = "詳細を取れなかった";

beforeAll(async () => {
	keys = await makeKeys();
	app = testApp(keys);
	userToken = await sign(keys, userClaims);
	// cr-0 と cr-z は、cr-a より先と後に並ぶ、ほかのサーバー。
	for (const id of ["cr-0", "cr-a", "cr-z"]) {
		await insertServer(id, `${id}.access`);
		tokens[id] = await sign(keys, serviceClaims(`${id}.access`));
	}
});

beforeEach(async () => {
	const now = new Date().toISOString();
	const arch = hostOnly.host.arch;
	const check = (ref: string, head: string, platform: string | null) =>
		env.DB.prepare(
			"INSERT INTO image_checks (ref, arch, head_digest, head_at, platform_digest, platform_of, config_digest, checked_at, error, seen_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?)",
		).bind(ref, arch, head, now, platform, platform && head, now, now);
	await env.DB.batch([
		...["snapshots", "image_checks", "manifest_platforms", "image_tags"].map(
			(t) => env.DB.prepare(`DELETE FROM ${t}`),
		),
		check(APP, h("2"), h("3")),
		check(APP2, h("1"), null),
		check(DB, h("5"), null),
		env.DB.prepare(
			"INSERT INTO manifest_platforms (repo, digest, arch, status, platform_digest, fetched_at, seen_at) VALUES ('ghcr.io/ex/app', ?, ?, 'ok', ?, ?, ?)",
		).bind(h("1"), arch, h("4"), now, now),
	]);
});

type Item = Record<string, unknown> & { name: string };

const good = (name: string, over: Partial<Item> = {}): Item => ({
	name,
	compose_project: null,
	compose_service: null,
	image: APP,
	image_id: ID_A,
	repo_digests: APP_DIGESTS,
	state: "running",
	started_at: "2026-12-01T00:00:00Z",
	health: "healthy",
	restart_count: 2,
	...over,
});
const db = (name: string, over: Partial<Item> = {}) =>
	good(name, {
		image: DB,
		image_id: ID_B,
		repo_digests: [DB_DIGEST],
		...over,
	});

/** コンテナの詳細を取れなかった。一覧の値だけ。状態と health は、前回から変わっている。 */
const lostContainer = (from: Item, over: Partial<Item> = {}): Item => {
	const { restart_count: _, ...rest } = from;
	return {
		...rest,
		repo_digests: [],
		state: "exited",
		started_at: null,
		health: null,
		incomplete: true,
		...over,
	};
};
/** イメージの詳細だけを取れなかった。digest だけが空で、ほかは新しい値。 */
const lostImage = (from: Item, over: Partial<Item> = {}): Item => ({
	...from,
	repo_digests: [],
	started_at: "2026-12-02T00:00:00Z",
	health: "unhealthy",
	restart_count: 7,
	incomplete: true,
	...over,
});
const LOSSES = [
	["コンテナ", lostContainer],
	["イメージ", lostImage],
] as const;

async function send(items: Item[] | null, server = "cr-a") {
	const containers = items && { runtime: "docker", supported: true, items };
	const res = await app.request(
		"/api/ingest",
		{
			method: "POST",
			headers: {
				"Cf-Access-Jwt-Assertion": tokens[server] ?? "",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ ...hostOnly, containers }),
		},
		env,
	);
	expect(res.status).toBe(200);
}

async function get<T>(path: string) {
	const res = await app.request(
		path,
		{ headers: { "Cf-Access-Jwt-Assertion": userToken } },
		env,
	);
	expect(res.status).toBe(200);
	return (await res.json()) as T;
}

/**
 * 画面に出るものが、送った項目に want の値を重ねたものと、すべての項目で同じか。
 * updates は「更新あり」のコンテナの名前で、3 つの画面で一致することを見る。
 */
async function expectShown(
	want: [
		sent: Item,
		over: { image?: string; repo_digests?: string[] },
		status: string,
		reason: string | null,
	][],
	updates: string[],
	server = "cr-a",
) {
	const { server: s } = await get<ServerDetailResponse>(
		`/api/servers/${server}`,
	);
	const c = s.snapshot?.containers.data;
	expect(
		c?.items.map(({ update: u, ...i }) => [i, u.status, u.reason]),
	).toEqual(
		want.map(([sent, over, status, reason]) => [
			{ restart_count: null, incomplete: false, ...sent, ...over },
			status,
			reason,
		]),
	);
	expect(c?.updates).toBe(updates.length);
	const list = await get<ServerListResponse>("/api/servers");
	expect(
		list.servers.find((x) => x.id === server)?.snapshot?.containers.data
			?.updates,
	).toBe(updates.length);
	const all = await get<UpdatesResponse>("/api/updates");
	expect(
		all.items.filter((i) => i.server_id === server).map((i) => i.name),
	).toEqual(updates);
}

const APP_KEPT = { image: APP, repo_digests: APP_DIGESTS };
const DB_KEPT = { image: DB, repo_digests: [DB_DIGEST] };

describe.each(LOSSES)("%sの詳細を取れない", (_, lose) => {
	it("コンテナが 1 個だけのサーバーで、何回続いても、更新が消えず、ほかは新しい値になる", async () => {
		const w = good("w");
		await send([w]);
		await expectShown([[w, {}, "available", null]], ["w"]);
		for (let i = 0; i < 3; i++) {
			await send([lose(w)]);
			await expectShown([[lose(w), APP_KEPT, "available", null]], ["w"]);
		}
	});

	it("一部だけなら、そのコンテナに自分の digest を引き継ぎ、ほかは変えない", async () => {
		const [a, b, c] = [db("a"), good("b"), good("c")];
		await send([a, b, c]);
		await send([a, lose(b), c]);
		await expectShown(
			[
				[a, {}, "latest", null],
				[lose(b), APP_KEPT, "available", null],
				[c, {}, "available", null],
			],
			["b", "c"],
		);
	});

	it("全部でも、それぞれに自分の digest を引き継ぐ", async () => {
		const [a, b] = [db("a"), good("b")];
		await send([a, b]);
		await send([lose(b), lose(a)]);
		await expectShown(
			[
				[lose(a), DB_KEPT, "latest", null],
				[lose(b), APP_KEPT, "available", null],
			],
			["b"],
		);
	});

	it("間に、一覧の全部の取得失敗(null)を挟んでも、更新が消えない", async () => {
		const w = good("w");
		await send([w]);
		await send(null);
		await send([lose(w)]);
		await expectShown([[lose(w), APP_KEPT, "available", null]], ["w"]);
	});

	it("Compose のラベルは、新しい値を出す", async () => {
		const w = good("w", { compose_project: "p", compose_service: "s" });
		await send([w]);
		const now = lose(w, { compose_project: null, compose_service: null });
		await send([now]);
		await expectShown([[now, APP_KEPT, "available", null]], ["w"]);
	});

	it.each([
		["別のイメージで", { image_id: ID_B }],
		["同じイメージの別のタグで", { image: APP2 }],
		["同じイメージの別のレジストリの参照で", { image: "lscr.io/ex/app:1" }],
		["別の名前で", { name: "w2" }],
	])("%s作り直したコンテナには引き継がない", async (_, over) => {
		const w = good("w");
		await send([w]);
		const now = lose(w, over);
		await send([now]);
		await expectShown([[now, {}, "unknown", LOST]], []);
	});

	it("消えたコンテナは出さず、増えたコンテナには、同じイメージの別のコンテナから引き継がない", async () => {
		await send([good("gone"), good("w")]);
		const [added, w] = [lose(good("added")), lose(good("w"))];
		await send([added, w]);
		await expectShown(
			[
				[added, {}, "unknown", LOST],
				[w, APP_KEPT, "available", null],
			],
			["w"],
		);
	});

	it("自分の前回の値が無ければ、ほかのサーバーの同じコンテナがあっても引き継がない", async () => {
		const w = good("w");
		await send([w], "cr-0");
		await send([w], "cr-z");
		await send([lose(w)]);
		await expectShown([[lose(w), {}, "unknown", LOST]], []);
		// 前回の値はあるが、そのコンテナの digest が無い。
		await send([lose(w)]);
		await expectShown([[lose(w), {}, "unknown", LOST]], []);
	});

	it.each([
		["JSON でない", "'{'"],
		["空", "''"],
		["null", "'null'"],
		["配列", "'[]'"],
		["項目が null", `'{"runtime":"docker","supported":true,"items":[null]}'`],
		["項目の型が違う", "json_set(containers, '$.items[0].state', 5)"],
		["列が NULL", "NULL"],
	])("前回の値が壊れていても(%s)受け付け、引き継がない", async (_, sql) => {
		const w = good("w");
		await send([w]);
		await env.DB.prepare(`UPDATE snapshots SET containers = ${sql}`).run();
		await send([lose(w)]);
		await expectShown([[lose(w), {}, "unknown", LOST]], []);
	});
});

it("コンテナの詳細を取れず、タグが別のイメージに移って参照がイメージ ID になっても、更新が消えない", async () => {
	const w = good("w");
	await send([w]);
	const now = lostContainer(w, { image: ID_A });
	for (let i = 0; i < 2; i++) {
		await send([now]);
		await expectShown([[now, APP_KEPT, "available", null]], ["w"]);
	}
});

it("前回の digest が無いコンテナの参照がイメージ ID でも、同じイメージの別のコンテナから引き継がない", async () => {
	const x = good("x");
	await send([x]);
	const w = lostContainer(good("w"), { image: ID_A });
	// 1 回目は前回に w が無く、2 回目は w があるが digest が無い。
	for (let i = 0; i < 2; i++) {
		await send([w, x]);
		await expectShown(
			[
				[w, {}, "unknown", LOST],
				[x, {}, "available", null],
			],
			["x"],
		);
	}
});

it("既知の穴: イメージ ID の指定で作り直し、コンテナの詳細を取れなければ、前の参照の更新を出す", async () => {
	// 送られる値が、上の「タグが移った」と同じで、見分けられない。詳細を取れれば直る。
	const w = good("w");
	const pinned = good("w", { image: ID_A });
	await send([w]);
	await send([lostContainer(pinned)]);
	await expectShown(
		[[lostContainer(pinned), APP_KEPT, "available", null]],
		["w"],
	);
	await send([pinned]);
	await expectShown([[pinned, {}, "unknown", "タグが無い"]], []);
});

it("イメージ ID の指定で作り直したことが分かれば(イメージの詳細だけを取れない)、引き継がない", async () => {
	await send([good("w")]);
	const now = lostImage(good("w", { image: ID_A }));
	await send([now]);
	await expectShown([[now, {}, "unknown", LOST]], []);
});

it("詳細を取れたコンテナの値は変えない。incomplete を送らない古いエージェントも同じ", async () => {
	await send([good("w")]);
	for (const over of [{}, { incomplete: false }]) {
		const now = good("w", { repo_digests: [], ...over });
		await send([now]);
		await expectShown([[now, {}, "unknown", "ローカルでビルド"]], []);
		await send([good("w")]);
	}
	const { restart_count: _r, health: _h, ...old } = good("w");
	await send([{ ...old, repo_digests: [] }]);
	await expectShown(
		[
			[
				{ ...old, repo_digests: [], health: null },
				{},
				"unknown",
				"ローカルでビルド",
			],
		],
		[],
	);
});

it("incomplete でも、digest があれば、それを使う", async () => {
	await send([good("w")]);
	const now = good("w", {
		repo_digests: [`ghcr.io/ex/app@${h("2")}`],
		incomplete: true,
	});
	await send([now]);
	await expectShown([[now, {}, "latest", null]], []);
});

describe("保存する大きさ", () => {
	const stored = async () => {
		const r = await env.DB.prepare(
			"SELECT containers FROM snapshots WHERE server_id = 'cr-a'",
		).first<{ containers: string }>();
		const items: { repo_digests: string[] }[] = JSON.parse(
			r?.containers ?? "null",
		).items;
		return {
			bytes: new TextEncoder().encode(r?.containers).byteLength,
			chars: r?.containers.length ?? 0,
			count: items.length,
			carried: items.filter((i) => i.repo_digests.length > 0).length,
		};
	};

	it("1 個の digest を多くのコンテナに写させて膨らませても、上限を超えるなら引き継がない", async () => {
		const long = Array.from(
			{ length: LIMITS.repoDigests },
			(_, i) => `ghcr.io/ex/${"r".repeat(400)}${i}@${h("1")}`,
		);
		const w = good("w", { repo_digests: long });
		await send([w]);
		await send(
			Array.from({ length: LIMITS.containerItems }, () => lostContainer(w)),
		);
		const s = await stored();
		expect([s.count, s.carried]).toEqual([LIMITS.containerItems, 0]);
		expect(s.bytes).toBeLessThanOrEqual(LIMITS.maxBodyBytes);
	});

	it("上限はバイトで数える。超えなければ全部に引き継ぐ", async () => {
		const w = good("あ".repeat(200), {
			repo_digests: [`ghcr.io/ex/${"r".repeat(400)}@${h("1")}`],
		});
		for (const [count, carried] of [
			[180, 180],
			[230, 0],
		] as const) {
			await send([w]);
			await send(Array.from({ length: count }, () => lostContainer(w)));
			const s = await stored();
			expect([s.count, s.carried]).toEqual([count, carried]);
			expect(s.bytes).toBeLessThanOrEqual(LIMITS.maxBodyBytes);
		}
	});
});
