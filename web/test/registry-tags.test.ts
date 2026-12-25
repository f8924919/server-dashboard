// Cron の、新しい版のタグの確認(docs/spec/ingest-api.md の「新しい版のタグ」)。
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ImageTag } from "../src/worker/db/schema";
import { REQUEST_BUDGET } from "../src/worker/registry/check";
import {
	MAX_TAG_PAGES,
	runTagChecks,
	TAG_CONTINUE_MS,
	TAG_RECHECK_MS,
	TAG_REQUEST_BUDGET,
	TAG_RETRY_MS,
} from "../src/worker/registry/tags";
import { FakeRegistry } from "./fake-registry";

const T0 = new Date("2026-12-21T00:41:00.000Z");
const HOUR = 3600_000;
const at = (ms: number) => new Date(T0.getTime() + ms);
const HUB = "registry-1.docker.io";

beforeEach(async () => {
	await env.DB.batch([
		env.DB.prepare("DELETE FROM image_checks"),
		env.DB.prepare("DELETE FROM image_tags"),
	]);
});

/** 照合が済んだ参照。使われ続けている形にするため、seen_at は先の時刻にする。 */
async function use(
	ref: string,
	over: {
		head?: string | null;
		error?: string;
		seenAt?: Date;
		arch?: string;
	} = {},
) {
	await env.DB.prepare(
		"INSERT INTO image_checks (ref, arch, head_digest, error, seen_at) VALUES (?, ?, ?, ?, ?)",
	)
		.bind(
			ref,
			over.arch ?? "amd64",
			over.head === undefined ? "sha256:x" : over.head,
			over.error ?? null,
			(over.seenAt ?? at(1000 * HOUR)).toISOString(),
		)
		.run();
}

const row = (ref: string) =>
	env.DB.prepare(
		"SELECT ref, newer, comparable, cursor, ok_at AS okAt, checked_at AS checkedAt, error FROM image_tags WHERE ref = ?",
	)
		.bind(ref)
		.first<Omit<ImageTag, "comparable"> & { comparable: number }>();

const APP = "ghcr.io/ex/app:2026.11.0";

describe("1 ページに収まる一覧", () => {
	it("新しい版を見つけ、応答の Link やほかのホストには送らない", async () => {
		await use(APP);
		const r = new FakeRegistry();
		r.lists.set("ghcr.io/ex/app", ["2026.8.0", "2026.11.0", "2026.11.1"]);
		const res = await runTagChecks(env.DB, r.fetch, T0);
		expect(res).toEqual({ checked: 1, due: 1, used: 3 });
		expect(await row(APP)).toEqual({
			ref: APP,
			newer: "2026.11.1",
			comparable: 1,
			cursor: null,
			okAt: T0.toISOString(),
			checkedAt: T0.toISOString(),
			error: null,
		});
	});

	it("次の回は全体を読み直し、取り消された版を消す", async () => {
		await use(APP);
		const r = new FakeRegistry();
		r.lists.set("ghcr.io/ex/app", ["2026.11.0", "2026.11.1", "2026.11.2"]);
		await runTagChecks(env.DB, r.fetch, T0);
		r.lists.set("ghcr.io/ex/app", ["2026.11.0", "2026.11.1"]);
		await runTagChecks(env.DB, r.fetch, at(TAG_RECHECK_MS));
		expect((await row(APP))?.newer).toBe("2026.11.1");
	});

	it("比べられるタグが無ければ、そう記録する", async () => {
		const ref = "ghcr.io/ex/app:1.0.0-ls10";
		await use(ref);
		const r = new FakeRegistry();
		r.lists.set("ghcr.io/ex/app", ["1.0.0-ls10", "1.1.0-ls11", "latest"]);
		await runTagChecks(env.DB, r.fetch, T0);
		expect(await row(ref)).toMatchObject({
			newer: null,
			comparable: 0,
			error: null,
		});
	});
});

describe("ghcr.io の長い一覧(作られた順)", () => {
	// 新しいメジャーの後に、古い系列の修正版と、大量の commit のタグが続く。
	const commits = (n: number, p: string) =>
		Array.from({ length: n }, (_, i) => `commit-${p}${i}`);
	const REF = "ghcr.io/ex/app:v3.4.15";
	const LIST = [
		"v3.4.14",
		"v4.0.0",
		...commits(40, "a"),
		"v3.4.15",
		...commits(40, "b"),
	];

	function big() {
		const r = new FakeRegistry();
		r.pageSize = 10;
		r.lists.set("ghcr.io/ex/app", [...LIST]);
		return r;
	}
	/** 毎時の Cron を、読み切るまで動かす。 */
	async function runUntilRead(r: FakeRegistry, from = 0) {
		for (let h = 0; h < 10; h++) {
			await runTagChecks(env.DB, r.fetch, at(from + h * HOUR));
			if ((await row(REF))?.error === null) return h + 1;
		}
		throw new Error("読み切らない");
	}

	it("続きから読んで全体を読み切る。今のタグより前に作られた新しい版も見つける", async () => {
		await use(REF);
		const r = big();
		await runTagChecks(env.DB, r.fetch, T0);
		expect(await row(REF)).toMatchObject({ error: "incomplete", okAt: null });
		expect(r.pages).toHaveLength(MAX_TAG_PAGES);
		// 1 回に 27〜30 件ずつ進む
		expect(await runUntilRead(r, HOUR)).toBe(3);
		expect((await row(REF))?.newer).toBe("v4.0.0");
	});

	it("読み切った後は増えた分だけを読み、新しい版を足す", async () => {
		await use(REF);
		const r = big();
		await runUntilRead(r);
		const { cursor, okAt } = (await row(REF)) ?? {};
		expect(cursor).toBe("commit-b38"); // 最後の 1 つ前
		r.pages = [];
		const next = Date.parse(okAt ?? "") - T0.getTime() + TAG_RECHECK_MS;
		await runTagChecks(env.DB, r.fetch, at(next));
		expect(r.pages).toEqual(["commit-b38"]);
		expect(await row(REF)).toMatchObject({
			newer: "v4.0.0",
			error: null,
			okAt: at(next).toISOString(),
		});
		r.lists.set("ghcr.io/ex/app", [...LIST, "v4.0.1"]);
		await runTagChecks(env.DB, r.fetch, at(next + TAG_RECHECK_MS));
		expect((await row(REF))?.newer).toBe("v4.0.1");
	});

	it("目印のタグが消えたら成功にせず、次の回に先頭から読み直す", async () => {
		await use(REF);
		const r = big();
		await runUntilRead(r);
		const okAt = (await row(REF))?.okAt;
		r.lists.set(
			"ghcr.io/ex/app",
			LIST.filter((t) => t !== "commit-b38"),
		);
		await runTagChecks(env.DB, r.fetch, at(100 * HOUR));
		expect(await row(REF)).toMatchObject({
			newer: "v4.0.0",
			cursor: null,
			error: "incomplete",
			okAt,
		});
		r.pages = [];
		await runUntilRead(r, 101 * HOUR);
		expect(r.pages[0]).toBeNull();
	});

	it("途中で失敗しても、読めた分と前に見つけた版を残す", async () => {
		await use(REF);
		const r = big();
		await runTagChecks(env.DB, r.fetch, T0);
		const cursor = (await row(REF))?.cursor;
		r.failures.push({ match: "/tags/list", status: 500 });
		await runTagChecks(env.DB, r.fetch, at(HOUR));
		expect(await row(REF)).toMatchObject({
			newer: "v4.0.0",
			cursor,
			error: "http",
		});
	});
});

describe("docker.io の一覧(名前の順)", () => {
	it("数字で始まるタグを過ぎたら読み終える", async () => {
		const ref = "docker.io/ex/app:9.0.0";
		await use(ref);
		const r = new FakeRegistry();
		r.pageSize = 3;
		r.lists.set(`${HUB}/ex/app`, [
			...["10.0.0", "8.0.0", "9.0.0", "9.0.1", "k1", "k2"],
			...["k3", "k4", "k5", "k6", "k7", "k8", "latest", "v1"],
		]);
		await runTagChecks(env.DB, r.fetch, T0);
		expect(r.pages).toEqual([null, "9.0.0"]);
		expect(await row(ref)).toMatchObject({
			newer: "10.0.0",
			cursor: null,
			error: null,
		});
	});

	it("v 付きは、v の範囲だけを読む", async () => {
		const ref = "docker.io/ex/app:v9.0.0";
		await use(ref);
		const r = new FakeRegistry();
		r.pageSize = 3;
		r.lists.set(`${HUB}/ex/app`, [
			...["1.0", "2.0", "3.0", "latest", "main", "v10.0.0", "v9.0.0"],
			...["version-1", "w", "x", "y", "z"],
		]);
		await runTagChecks(env.DB, r.fetch, T0);
		expect(r.pages).toEqual(["v"]);
		expect(await row(ref)).toMatchObject({ newer: "v10.0.0", error: null });
	});

	it("長ければ続きから読み、読み切った次は先頭から読み直す", async () => {
		const ref = "docker.io/ex/app:1.0.0";
		await use(ref);
		const r = new FakeRegistry();
		r.pageSize = 2;
		const list = [
			"1.0.0",
			"1.0.1",
			"1.1.0",
			"1.1.1",
			"2.0.0",
			"2.0.1",
			"3.0.0",
		];
		r.lists.set(`${HUB}/ex/app`, list);
		await runTagChecks(env.DB, r.fetch, T0);
		expect(await row(ref)).toMatchObject({
			newer: "2.0.1",
			cursor: "2.0.1",
			error: "incomplete",
			okAt: null,
		});
		await runTagChecks(env.DB, r.fetch, at(HOUR));
		expect(await row(ref)).toMatchObject({
			newer: "3.0.0",
			cursor: null,
			error: null,
		});
		r.pages = [];
		await runTagChecks(env.DB, r.fetch, at(HOUR + TAG_RECHECK_MS));
		expect(r.pages[0]).toBeNull();
	});
});

describe("docker.io で、続きが空のとき", () => {
	const ref = "docker.io/ex/app:1.9.0";
	const first = ["1.9.0", "2.0.0-x", "3.0.0-x"];
	/** 続きが空になった後に足された、前の方に並ぶ版を見つけること。 */
	async function findsLater(r: FakeRegistry, ms: number) {
		expect(await row(ref)).toMatchObject({ error: null, cursor: null });
		r.lists.set(`${HUB}/ex/app`, ["1.10.0", ...first]);
		await runTagChecks(env.DB, r.fetch, at(ms + TAG_RECHECK_MS));
		await runTagChecks(env.DB, r.fetch, at(ms + TAG_RECHECK_MS + HOUR));
		expect(await row(ref)).toMatchObject({ error: null, newer: "1.10.0" });
	}

	it("最後のページがちょうど満杯で、続きが空", async () => {
		await use(ref);
		const r = new FakeRegistry();
		r.pageSize = 3;
		r.linkOnFullPage = true;
		r.lists.set(`${HUB}/ex/app`, first);
		await runTagChecks(env.DB, r.fetch, T0);
		expect(r.pages).toEqual([null, "3.0.0-x"]);
		await findsLater(r, 0);
	});

	it("途中まで読んだ後に、続きのタグが消えた", async () => {
		await use(ref);
		const r = new FakeRegistry();
		r.pageSize = 1;
		r.lists.set(`${HUB}/ex/app`, [...first, "4.0.0-x"]);
		await runTagChecks(env.DB, r.fetch, T0);
		expect(await row(ref)).toMatchObject({
			error: "incomplete",
			cursor: "3.0.0-x",
		});
		r.lists.set(`${HUB}/ex/app`, first);
		await runTagChecks(env.DB, r.fetch, at(HOUR));
		await findsLater(r, HOUR);
	});
});

describe("調べる参照", () => {
	it("対象でない参照には、要求を送らない", async () => {
		await use("docker.io/library/postgres:16-alpine");
		await use("docker.io/library/nginx:latest");
		await use("ghcr.io/ex/a:1.0.0", { head: null });
		await use("ghcr.io/ex/b:1.0.0", { error: "unauthorized" });
		await use("ghcr.io/ex/c:1.0.0", { error: "not_found" });
		await use("ghcr.io/ex/d:1.0.0", { seenAt: at(-25 * HOUR) });
		const r = new FakeRegistry();
		expect(await runTagChecks(env.DB, r.fetch, T0)).toEqual({
			checked: 0,
			due: 0,
			used: 0,
		});
		expect(r.log).toEqual([]);
	});

	it("arch が違っても 1 回だけ。照合が一時的に失敗していても調べる", async () => {
		await use(APP, { arch: "amd64" });
		await use(APP, { arch: "arm64", error: "rate_limited" });
		const r = new FakeRegistry();
		r.lists.set("ghcr.io/ex/app", ["2026.11.0"]);
		expect((await runTagChecks(env.DB, r.fetch, T0)).checked).toBe(1);
		expect(r.pages).toHaveLength(1);
	});

	it("照合の行が消えた参照の結果を消す", async () => {
		await use(APP);
		const r = new FakeRegistry();
		r.lists.set("ghcr.io/ex/app", ["2026.11.1"]);
		await runTagChecks(env.DB, r.fetch, T0);
		expect(await row(APP)).not.toBeNull();
		await env.DB.prepare("DELETE FROM image_checks").run();
		await runTagChecks(env.DB, r.fetch, at(HOUR));
		expect(await row(APP)).toBeNull();
	});
});

describe("間隔と上限", () => {
	const cases: [string, number | null, number][] = [
		["読み切った", null, TAG_RECHECK_MS],
		["見つからない", 404, TAG_RECHECK_MS],
		["失敗した", 500, TAG_RETRY_MS],
		["回数制限の", 429, TAG_CONTINUE_MS],
	];
	it.each(cases)("%s ときの間隔", async (_, status, interval) => {
		await use(APP);
		const r = new FakeRegistry();
		r.lists.set("ghcr.io/ex/app", ["2026.11.0"]);
		if (status) r.failures.push({ match: "/tags/list", status });
		await runTagChecks(env.DB, r.fetch, T0);
		const due = async (ms: number) =>
			(await runTagChecks(env.DB, r.fetch, at(ms))).due;
		expect(await due(interval - 1)).toBe(0);
		expect(await due(interval)).toBe(1);
	});
	it("読んでいる途中なら、次の毎時の回に続ける", () => {
		expect(TAG_CONTINUE_MS).toBeLessThan(HOUR);
	});

	it("無料プランの上限(50)に、照合と GitHub の 1 回を合わせて収まる", () => {
		expect(REQUEST_BUDGET + 1 + TAG_REQUEST_BUDGET).toBeLessThanOrEqual(50);
	});

	it("上限を超えず、残りは次の回に、まだのものから調べる", async () => {
		const refs = ["a", "b", "c", "d"].map((n) => `ghcr.io/ex/${n}:1.0.0`);
		const r = new FakeRegistry();
		for (const [i, ref] of refs.entries()) {
			await use(ref);
			r.lists.set(`ghcr.io/ex/${"abcd"[i]}`, ["1.0.0", "1.0.1"]);
		}
		const seen: string[] = [];
		for (let h = 0; h < 4; h++) {
			r.log = [];
			const res = await runTagChecks(env.DB, r.fetch, at(h * HOUR));
			expect(res.used).toBe(r.log.length);
			// 匿名の 1 回と、参照ごとの token と一覧。途中で上限に当たって捨てる要求が無い。
			if (res.checked > 0) expect(res.used).toBe(1 + 2 * res.checked);
			expect(r.log.length).toBeLessThanOrEqual(TAG_REQUEST_BUDGET);
			seen.push(...r.log.flatMap((l) => l.match(/ex\/(.)\/tags/)?.[1] ?? []));
		}
		expect([...new Set(seen)].sort()).toEqual(["a", "b", "c", "d"]);
		for (const ref of refs) expect((await row(ref))?.newer).toBe("1.0.1");
	});

	it("途中で止められても、それまでに調べた参照の結果が残る", async () => {
		await use("ghcr.io/ex/a:1.0.0");
		await use("ghcr.io/ex/b:1.0.0");
		const r = new FakeRegistry();
		r.lists.set("ghcr.io/ex/a", ["1.0.0", "1.0.1"]);
		let stopped = () => {};
		const reached = new Promise<void>((ok) => {
			stopped = ok;
		});
		// b の要求が返ってこない(CPU の上限で止められたのと同じく、後の処理が動かない)。
		void runTagChecks(
			env.DB,
			(req) => {
				if (!decodeURIComponent(req.url).includes("ex/b")) return r.fetch(req);
				stopped();
				return new Promise<Response>(() => {});
			},
			T0,
		);
		await reached;
		expect((await row("ghcr.io/ex/a:1.0.0"))?.newer).toBe("1.0.1");
	});

	it("回数制限を返したレジストリには、その回はもう送らない", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		await use("ghcr.io/ex/a:1.0.0");
		await use("ghcr.io/ex/b:1.0.0");
		const r = new FakeRegistry();
		r.failures.push({ match: "/tags/list", status: 429 });
		const res = await runTagChecks(env.DB, r.fetch, T0);
		expect(res).toMatchObject({ checked: 1, due: 2 });
		expect((await row("ghcr.io/ex/a:1.0.0"))?.error).toBe("rate_limited");
		warn.mockRestore();
	});
});

describe("おかしな応答", () => {
	/** /tags/list の応答だけを差し替える。 */
	const withBody = (make: () => Response) => {
		const r = new FakeRegistry();
		r.lists.set("ghcr.io/ex/ok", ["1.0.0", "1.0.1"]);
		return async (req: Request) => {
			const res = await r.fetch(req);
			return req.url.includes("/ex/bad/tags/list") && res.status !== 401
				? make()
				: res;
		};
	};
	const broken = () =>
		new Response(
			new ReadableStream({
				start(c) {
					c.enqueue(new TextEncoder().encode('{"tags":["1.0.0",'));
				},
				pull(c) {
					c.error(new Error("切れた"));
				},
			}),
		);
	const next = { Link: '</v2/x>; rel="next"' };
	const cases: [string, () => Response][] = [
		["本文が途中で切れる", broken],
		["JSON でない", () => new Response("<html>")],
		["tags が配列でない", () => Response.json({ tags: "1.0.0" })],
		[
			"空なのに続きがある",
			() => Response.json({ tags: [] }, { headers: next }),
		],
		[
			"同じページを返し続ける",
			() => Response.json({ tags: ["1.0.0"] }, { headers: next }),
		],
		[
			"転送",
			() =>
				new Response(null, {
					status: 307,
					headers: { Location: "https://evil.example/" },
				}),
		],
	];
	it.each(cases)(
		"%s: その参照の失敗として記録し、ほかを続ける",
		async (_, make) => {
			await use("ghcr.io/ex/bad:1.0.0");
			await use("ghcr.io/ex/ok:1.0.0");
			await runTagChecks(env.DB, withBody(make), T0);
			expect(await row("ghcr.io/ex/bad:1.0.0")).toMatchObject({
				error: "http",
				okAt: null,
				newer: null,
			});
			await runTagChecks(env.DB, withBody(make), at(HOUR));
			expect((await row("ghcr.io/ex/ok:1.0.0"))?.newer).toBe("1.0.1");
		},
	);

	it("文字列でない要素と、タグの文法に合わない要素は捨てる", async () => {
		await use("ghcr.io/ex/bad:1.0.0");
		await runTagChecks(
			env.DB,
			withBody(() =>
				Response.json({ tags: [null, 2, { a: 1 }, "9.0.0\n", "a&b", "1.0.2"] }),
			),
			T0,
		);
		expect((await row("ghcr.io/ex/bad:1.0.0"))?.newer).toBe("1.0.2");
	});
});
