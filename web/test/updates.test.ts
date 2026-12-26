// 更新一覧(docs/spec/screens.md の ③)と、ダッシュボードの「Updates n (sec m)」。
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type {
	ServerDetailResponse,
	ServerListResponse,
	UpdateRow,
	UpdatesResponse,
} from "../src/shared/api";
import {
	countUpdates,
	filterQuery,
	filterUpdates,
	parseFilter,
} from "../src/shared/updates";
import { STALE_AFTER_SEC } from "../src/worker/api/servers";
import { compareUpdates } from "../src/worker/api/updates";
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

beforeAll(async () => {
	keys = await makeKeys();
	app = testApp(keys);
	userToken = await sign(keys, userClaims);
});

function get(path: string, token = userToken) {
	return app.request(
		path,
		{ headers: { "Cf-Access-Jwt-Assertion": token } },
		env,
	);
}

const ago = (sec: number) => new Date(Date.now() - sec * 1000).toISOString();
const d = (c: string) => `sha256:${c.repeat(64)}`;

const pkg = (name: string, security: boolean | null) => ({
	name,
	current: "1.0",
	candidate: "1.1",
	security,
});

const container = (
	name: string,
	image: string,
	repoDigest: string,
	compose: [string, string] | null,
) => ({
	name,
	compose_project: compose?.[0] ?? null,
	compose_service: compose?.[1] ?? null,
	image,
	image_id: d("a"),
	repo_digests: [repoDigest],
	state: "running",
	started_at: null,
});

async function insertSnapshot(
	serverId: string,
	receivedAt: string,
	opts: {
		packages?: { state: "ok" | "failed"; items: unknown[] };
		containers?: { state: "ok" | "failed"; items: unknown[] };
		/** errors の source。 */
		errors?: string[];
	},
) {
	const p = opts.packages;
	const c = opts.containers;
	await env.DB.prepare(
		`INSERT INTO snapshots (server_id, received_at, collected_at, schema_version, agent_version,
		  hostname, os, kernel, arch, uptime_sec, reboot_required, cpu_percent, load1, load5, load15,
		  mem_total_bytes, mem_used_bytes, disks, errors,
		  packages_state, packages, packages_ok_at, containers_state, containers, containers_ok_at)
		 VALUES (?, ?, ?, 1, '0.1.0', 'h', 'os', 'k', 'amd64', 1, NULL, 0, 0, 0, 0, 1, 0, '[]', ?,
		  ?, ?, ?, ?, ?, ?)`,
	)
		.bind(
			serverId,
			receivedAt,
			receivedAt,
			JSON.stringify(
				(opts.errors ?? []).map((source) => ({ source, message: "m" })),
			),
			p?.state ?? "not_collected",
			p
				? JSON.stringify({
						manager: "apt",
						checked_at: null,
						upgradable: p.items,
					})
				: null,
			p ? receivedAt : null,
			c?.state ?? "not_collected",
			c
				? JSON.stringify({ runtime: "docker", supported: true, items: c.items })
				: null,
			c ? receivedAt : null,
		)
		.run();
}

// app:1 はレジストリの版が手元と違う(更新あり)。db:1 は同じ(最新)。
async function insertChecks() {
	const now = new Date().toISOString();
	await env.DB.batch([
		env.DB.prepare(
			"INSERT INTO image_checks (ref, arch, head_digest, head_at, platform_digest, platform_of, config_digest, checked_at, error, seen_at) VALUES (?, 'amd64', ?, ?, ?, ?, NULL, ?, NULL, ?)",
		).bind("ghcr.io/ex/app:1", d("2"), now, d("3"), d("2"), now, now),
		env.DB.prepare(
			"INSERT INTO manifest_platforms (repo, digest, arch, status, platform_digest, fetched_at, seen_at) VALUES ('ghcr.io/ex/app', ?, 'amd64', 'ok', ?, ?, ?)",
		).bind(d("b"), d("4"), now, now),
		env.DB.prepare(
			"INSERT INTO image_checks (ref, arch, head_digest, head_at, platform_digest, platform_of, config_digest, checked_at, error, seen_at) VALUES (?, 'amd64', ?, ?, NULL, NULL, NULL, ?, NULL, ?)",
		).bind("ghcr.io/ex/db:1", d("5"), now, now, now),
	]);
}

beforeEach(async () => {
	await env.DB.batch(
		[
			"snapshots",
			"servers",
			"image_checks",
			"manifest_platforms",
			"image_tags",
		].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
	);
});

async function seed() {
	for (const [id, name] of <[string, string][]>[
		["s-web", "web"],
		["s-alma", "alma"],
		["s-vps", "vps"],
		["s-nas", "nas"],
		["s-new", "new"],
	]) {
		await insertServer(id, `${id}.access`);
		await env.DB.prepare("UPDATE servers SET display_name = ? WHERE id = ?")
			.bind(name, id)
			.run();
	}
	await insertServer("s-off", "s-off.access", false);
	await insertChecks();
	await insertSnapshot("s-web", ago(60), {
		packages: {
			state: "ok",
			items: [pkg("zlib", false), pkg("openssl", true)],
		},
		containers: {
			state: "ok",
			items: [
				container("app-web-1", "ghcr.io/ex/app:1", `ghcr.io/ex/app@${d("b")}`, [
					"app",
					"web",
				]),
				container("db-1", "ghcr.io/ex/db:1", `ghcr.io/ex/db@${d("5")}`, [
					"app",
					"db",
				]),
				container("solo", "ghcr.io/ex/app:1", `ghcr.io/ex/app@${d("b")}`, null),
			],
		},
	});
	await insertSnapshot("s-alma", ago(60), {
		packages: { state: "ok", items: [pkg("bash", null), pkg("curl", true)] },
	});
	// 取得失敗: 前回の値で載せる。
	await insertSnapshot("s-nas", ago(60), {
		packages: { state: "failed", items: [pkg("vim", false)] },
	});
	await insertSnapshot("s-vps", ago(STALE_AFTER_SEC + 60), {
		packages: { state: "ok", items: [pkg("glibc", true)] },
	});
	await insertSnapshot("s-off", ago(60), {
		packages: { state: "ok", items: [pkg("off-pkg", true)] },
	});
}

async function updates() {
	const res = await get("/api/updates");
	expect(res.status).toBe(200);
	return res.json<UpdatesResponse>();
}

const brief = (r: UpdateRow) => [
	r.server_name,
	r.kind,
	r.name,
	r.kind === "package" ? r.security : r.image,
];

describe("GET /api/updates", () => {
	it("パッケージと、更新ありのコンテナだけを、セキュリティ、サーバー、種類、名前の順で返す", async () => {
		await seed();
		const body = await updates();
		expect(body.items.map(brief)).toEqual([
			["alma", "package", "curl", true],
			["vps", "package", "glibc", true],
			["web", "package", "openssl", true],
			["alma", "package", "bash", null],
			["nas", "package", "vim", false],
			["web", "package", "zlib", false],
			["web", "container", "app / web", "ghcr.io/ex/app:1"],
			["web", "container", "solo", "ghcr.io/ex/app:1"],
		]);
		// 絞り込みの選択肢は、有効なサーバーすべて(行の無い new を含み、無効化した off を含まない)。
		expect(body.servers.map((s) => s.id).sort()).toEqual([
			"s-alma",
			"s-nas",
			"s-new",
			"s-vps",
			"s-web",
		]);
	});

	it("Stale と取得失敗の行には、その印が付く", async () => {
		await seed();
		const { items } = await updates();
		const of = (name: string) => items.find((r) => r.name === name);
		expect(of("glibc")).toMatchObject({
			server_status: "stale",
			failed: false,
		});
		expect(of("vim")).toMatchObject({ server_status: "online", failed: true });
		expect(of("curl")).toMatchObject({
			server_status: "online",
			failed: false,
		});
	});

	it("利用者でなければ拒否する", async () => {
		await insertServer("s-x", "s-x.access");
		const res = await get(
			"/api/updates",
			await sign(keys, serviceClaims("s-x.access")),
		);
		expect(res.status).toBe(403);
	});

	it("一部だけ取れなかったサーバーを、更新が 0 件でも示す。取得失敗とほかの項目の理由は含めない", async () => {
		for (const id of ["a", "b", "c", "d"])
			await insertServer(id, `${id}.access`);
		const none = { state: "ok" as const, items: [] };
		// 詳細を取れなかったコンテナ(更新があっても、判定不能になる)
		const lost = {
			...container("w", "ghcr.io/ex/app:1", "", null),
			repo_digests: [],
			incomplete: true,
		};
		await insertSnapshot("a", ago(60), {
			packages: none,
			containers: { state: "ok", items: [lost] },
			errors: ["docker"],
		});
		await insertSnapshot("b", ago(60), {
			packages: none,
			containers: none,
			errors: ["disks", "apt", "apt"],
		});
		await insertSnapshot("c", ago(60), {
			packages: { state: "failed", items: [] },
			containers: { state: "failed", items: [] },
			errors: ["dnf", "docker"],
		});
		await insertSnapshot("d", ago(60), {
			packages: none,
			containers: none,
			errors: ["reboot", "logins", "limits"],
		});
		const u = await updates();
		expect(u.items).toEqual([]);
		expect(u.partial.map((p) => [p.server_id, p.kind])).toEqual([
			["a", "container"],
			["b", "package"],
		]);
	});

	it("サーバーが無ければ空", async () => {
		expect(await updates()).toMatchObject({ servers: [], items: [] });
	});
});

describe("ダッシュボードの件数", () => {
	it("Updates n (sec m) は、更新一覧の行数とセキュリティ更新の数に一致する", async () => {
		await seed();
		const list = await (await get("/api/servers")).json<ServerListResponse>();
		const { items } = await updates();
		expect(countUpdates(list.servers)).toEqual({
			total: items.length,
			security: items.filter((r) => r.kind === "package" && r.security === true)
				.length,
		});
		expect(countUpdates(list.servers)).toEqual({ total: 8, security: 3 });
	});
});

describe("絞り込み", () => {
	const row = (
		server_id: string,
		kind: "package" | "container",
		security: boolean | null = false,
	): UpdateRow =>
		kind === "package"
			? {
					server_id,
					server_name: server_id,
					server_status: "online",
					failed: false,
					kind,
					...pkg(`${server_id}-p`, security),
				}
			: {
					server_id,
					server_name: server_id,
					server_status: "online",
					failed: false,
					kind,
					name: `${server_id}-c`,
					image: "x:1",
					image_changed: true,
					newer: null,
				};
	const items = [
		row("a", "package", true),
		row("a", "package", null),
		row("a", "container"),
		row("b", "package", false),
		row("b", "container"),
	];
	const names = (f: string) =>
		filterUpdates(items, parseFilter(new URLSearchParams(f))).map(
			(r) => `${r.name}:${r.kind === "package" ? r.security : "-"}`,
		);

	it("条件なしは全部", () => {
		expect(names("")).toHaveLength(5);
	});
	it("サーバー、種類、セキュリティのみ、とその組み合わせ", () => {
		expect(names("server=b")).toEqual(["b-p:false", "b-c:-"]);
		expect(names("kind=container")).toEqual(["a-c:-", "b-c:-"]);
		// 不明(null)とコンテナは、セキュリティのみに入らない。
		expect(names("sec=1")).toEqual(["a-p:true"]);
		expect(names("server=b&sec=1")).toEqual([]);
		expect(names("server=a&kind=package")).toEqual(["a-p:true", "a-p:null"]);
	});
	it("知らない値は無視し、既定の値は URL に書かない", () => {
		expect(parseFilter(new URLSearchParams("kind=app&sec=yes"))).toEqual({
			server: null,
			kind: null,
			securityOnly: false,
		});
		const f = parseFilter(new URLSearchParams("server=a&kind=package&sec=1"));
		expect(filterQuery(f).toString()).toBe("server=a&kind=package&sec=1");
		expect(
			filterQuery({ server: null, kind: null, securityOnly: false }).toString(),
		).toBe("");
	});
});

describe("並び", () => {
	it("同じサーバーとセキュリティでは、パッケージが先", () => {
		const base = {
			server_id: "a",
			server_name: "a",
			server_status: "online" as const,
			failed: false,
		};
		const c: UpdateRow = {
			...base,
			kind: "container",
			name: "a",
			image: "x",
			image_changed: true,
			newer: null,
		};
		const p: UpdateRow = { ...base, kind: "package", ...pkg("z", false) };
		expect([c, p].sort(compareUpdates)).toEqual([p, c]);
	});
});

describe("新しい版のタグ", () => {
	it("今のタグが最新でも更新に数え、一覧、詳細、更新一覧の件数が揃う", async () => {
		await insertServer("s-web", "s-web.access");
		await insertChecks();
		const now = new Date().toISOString();
		const pin = (name: string, tag: string, digest: string) =>
			container(
				name,
				`ghcr.io/ex/${tag}`,
				`ghcr.io/ex/${tag.split(":")[0]}@${digest}`,
				null,
			);
		// both: タグの中身も変わり、新しい版もある。newer: 新しい版だけ。same: どちらも無い。
		await env.DB.batch([
			...["both:1.0", "newer:1.0", "same:1.0"].map((r) =>
				env.DB.prepare(
					"INSERT INTO image_checks (ref, arch, head_digest, head_at, platform_digest, platform_of, checked_at, seen_at) VALUES (?1, 'amd64', ?2, ?3, ?2, ?2, ?3, ?3)",
				).bind(`ghcr.io/ex/${r}`, d("5"), now),
			),
			env.DB.prepare(
				"INSERT INTO manifest_platforms (repo, digest, arch, status, platform_digest, fetched_at, seen_at) VALUES ('ghcr.io/ex/both', ?1, 'amd64', 'ok', ?1, ?2, ?2)",
			).bind(d("b"), now),
			...(
				[
					["both:1.0", "1.1"],
					["newer:1.0", "2.0"],
					["same:1.0", null],
				] as const
			).map(([r, newer]) =>
				env.DB.prepare(
					"INSERT INTO image_tags (ref, newer, comparable, ok_at, checked_at) VALUES (?1, ?2, 1, ?3, ?3)",
				).bind(`ghcr.io/ex/${r}`, newer, now),
			),
		]);
		await insertSnapshot("s-web", ago(60), {
			containers: {
				state: "ok",
				items: [
					pin("c-both", "both:1.0", d("b")),
					pin("c-newer", "newer:1.0", d("5")),
					pin("c-same", "same:1.0", d("5")),
					pin("c-digest", "app:1", d("b")),
				],
			},
		});

		const { items } = await updates();
		expect(
			items.map((r) =>
				r.kind === "container" ? [r.name, r.image_changed, r.newer] : r.name,
			),
		).toEqual([
			["c-both", true, "1.1"],
			["c-digest", true, null],
			["c-newer", false, "2.0"],
		]);
		const list = await (await get("/api/servers")).json<ServerListResponse>();
		expect(countUpdates(list.servers).total).toBe(3);
		const { server } = await (
			await get("/api/servers/s-web")
		).json<ServerDetailResponse>();
		const data = server.snapshot?.containers.data;
		expect(data?.updates).toBe(3);
		expect(data?.items.find((i) => i.name === "c-newer")?.update).toEqual({
			status: "latest",
			reason: null,
			checked_at: null,
			newer: "2.0",
			newer_note: null,
		});
	});
});
