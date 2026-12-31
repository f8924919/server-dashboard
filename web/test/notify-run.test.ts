// 通知の Cron の処理。D1 は workerd の本物、送り先は偽(docs/spec/notifications.md)。
import {
	createExecutionContext,
	createScheduledController,
	waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CRONS } from "../src/worker/cron";
import worker from "../src/worker/index";
import { digestDay, runNotify } from "../src/worker/notify/run";
import { insertServer } from "./helpers";
import { applyServerDelete } from "./settings-helpers";

const TOKEN = "dummy-Token_0123456789";
const HOOK = `https://discord.com/api/webhooks/123456789012345678/${TOKEN}`;
const T0 = Date.parse("2026-12-30T00:06:00Z");
const MIN = 60_000;
const at = (min: number) => new Date(T0 + min * MIN);

type Reply = number | Response | Error;
let sent: { url: string; content: string; body: Record<string, unknown> }[];
let replies: Reply[];
let logs: string[];

const fetcher = async (req: Request): Promise<Response> => {
	const body = (await req.json()) as Record<string, unknown>;
	sent.push({ url: req.url, content: String(body.content), body });
	const r = replies.shift() ?? 200;
	if (r instanceof Error) throw r;
	return typeof r === "number" ? new Response("{}", { status: r }) : r;
};

const contents = () => sent.splice(0).map((s) => s.content);

beforeEach(async () => {
	sent = [];
	replies = [];
	logs = [];
	for (const m of ["log", "warn", "error"] as const) {
		vi.spyOn(console, m).mockImplementation((...a) => {
			logs.push(
				a
					.map((x) => (x instanceof Error ? x.stack : JSON.stringify(x)))
					.join(" "),
			);
		});
	}
	await env.DB.batch(
		[
			"alerts",
			"notify_state",
			"metrics",
			"snapshots",
			"audit_log",
			"servers",
		].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
	);
	await insertServer("s1", "s1.access");
});

afterEach(async () => {
	vi.restoreAllMocks();
	// どの経路でも、URL の token をログにも D1 にも残さない。
	expect(logs.join("\n")).not.toContain(TOKEN);
	for (const t of ["alerts", "notify_state", "audit_log"]) {
		const { results } = await env.DB.prepare(`SELECT * FROM ${t}`).all();
		expect(JSON.stringify(results)).not.toContain(TOKEN);
	}
});

type Values = {
	units?: string[];
	security?: number;
	reboot?: boolean;
	server?: string;
};

/** 受信した値を入れる。 */
async function receive(min: number, v: Values = {}) {
	const t = at(min).toISOString();
	await env.DB.prepare(
		`INSERT OR REPLACE INTO snapshots (server_id, received_at, collected_at, schema_version, agent_version, hostname, os, kernel, arch,
		 uptime_sec, reboot_required, cpu_percent, load1, load5, load15, mem_total_bytes, mem_used_bytes, disks, errors,
		 systemd_state, systemd, systemd_ok_at, packages_state, packages, packages_ok_at)
		 VALUES (?1, ?2, ?2, 1, '0.4.0', 'h', 'os', 'k', 'amd64', 1, ?5, 0, 0, 0, 0, 1, 1, '[]', '[]', 'ok', ?3, ?2, 'ok', ?4, ?2)`,
	)
		.bind(
			v.server ?? "s1",
			t,
			JSON.stringify({
				failed: (v.units ?? []).map((unit) => ({
					unit,
					load: "loaded",
					description: "",
				})),
			}),
			JSON.stringify({
				manager: "apt",
				checked_at: null,
				upgradable: Array.from({ length: v.security ?? 0 }, (_, i) => ({
					name: `p${i}`,
					current: "1",
					candidate: "2",
					security: true,
				})),
			}),
			v.reboot ? 1 : 0,
		)
		.run();
}

const run = (min: number, hook: string | undefined = HOOK, d1 = env.DB) =>
	runNotify(d1, fetcher, at(min), hook);

/** 受信して、すぐに Cron を動かす。 */
async function step(min: number, v: Values = {}) {
	await receive(min, v);
	await run(min);
	return contents();
}

const state = () =>
	env.DB.prepare("SELECT * FROM notify_state").first<Record<string, unknown>>();
const rows = async () =>
	(await env.DB.prepare("SELECT * FROM alerts ORDER BY kind, target").all())
		.results as Record<string, unknown>[];

/** 書き込み(batch と、notify_state だけの run)が、n 回目から失敗する D1。 */
function failingWrites(from: number): D1Database {
	let n = 0;
	const fail = () => {
		if (++n >= from) throw new Error("D1_ERROR: write limit");
	};
	return new Proxy(env.DB, {
		get(target, key) {
			if (key === "batch") {
				return (s: D1PreparedStatement[]) => {
					fail();
					return target.batch(s);
				};
			}
			if (key === "prepare") {
				return (sql: string) => {
					const s = target.prepare(sql);
					if (!sql.startsWith("INSERT OR REPLACE INTO notify_state")) return s;
					return {
						bind: (...a: unknown[]) => {
							const b = s.bind(...a);
							b.run = async () => {
								fail();
								return target
									.prepare(sql)
									.bind(...a)
									.run() as never;
							};
							return b;
						},
					};
				};
			}
			const v = Reflect.get(target, key);
			return typeof v === "function" ? v.bind(target) : v;
		},
	});
}

describe("始めと、個別の通知", () => {
	it("始めに 1 通送り、続いている間は送らず、解消で送る", async () => {
		expect(await step(0, { units: ["a"] })).toEqual([
			"通知を始めました。今の異常:\n▲ server s1: 失敗した unit `a`",
		]);
		for (const m of [10, 20, 30]) {
			expect(await step(m, { units: ["a"] })).toEqual([]);
		}
		expect(await step(40)).toEqual([]);
		expect(await step(100)).toEqual([
			"✓ server s1: 解消 失敗した unit `a`(40 分)",
		]);
		expect(await state()).toMatchObject({
			started_at: at(0).toISOString(),
			last_run_at: at(100).toISOString(),
			last_sent_at: at(100).toISOString(),
			error: null,
			unconfirmed: 0,
		});
	});

	it("メンションと埋め込みを止め、保存の確認を待つ形で送る", async () => {
		await receive(0);
		await run(0);
		expect(sent[0]).toMatchObject({
			url: `${HOOK}?wait=true`,
			body: { allowed_mentions: { parse: [] }, flags: 4 },
		});
	});

	it("サーバーが無くても、始めの知らせを 1 回だけ送る", async () => {
		await env.DB.prepare("DELETE FROM servers").run();
		await run(0);
		await run(10);
		expect(contents()).toEqual(["通知を始めました。今の異常はありません。"]);
	});

	it("サーバーごとの選択を D1 から読む", async () => {
		await insertServer("s2", "s2.access");
		await env.DB.batch([
			env.DB.prepare("UPDATE servers SET notify = 'no_stale' WHERE id = 's1'"),
			env.DB.prepare("UPDATE servers SET notify = 'off' WHERE id = 's2'"),
		]);
		await receive(0);
		await receive(0, { server: "s2" });
		await run(0);
		contents();
		await receive(10, { server: "s2", units: ["b"], reboot: true });
		expect(await step(10, { units: ["a"] })).toEqual([
			"▲ server s1: 失敗した unit `a`",
		]);
		await run(60); // どちらも Stale
		expect(contents()).toEqual([]);
	});
});

describe("設定と行の片付け", () => {
	it.each([undefined, "", "  "])(
		"未設定(%j)なら送らず、状態を空にする",
		async (hook) => {
			await step(0, { units: ["a"] });
			await runNotify(env.DB, fetcher, at(10), hook);
			expect(contents()).toEqual([]);
			expect(await rows()).toEqual([]);
			expect(await state()).toBeNull();
		},
	);

	it.each([
		`http://discord.com/api/webhooks/1/${TOKEN}`,
		`https://discord.com.example.test/api/webhooks/1/${TOKEN}`,
		`https://example.test/api/webhooks/1/${TOKEN}`,
		`https://discord.com/api/webhooks/1/${TOKEN}/slack`,
		`https://discord.com/api/webhooks/1/${TOKEN}?x=1`,
		`https://user@discord.com/api/webhooks/1/${TOKEN}`,
	])("形が不正(%s)なら送らず、状態も変えない", async (hook) => {
		await step(0, { units: ["a"] });
		const before = [await rows(), await state()];
		await run(10, hook);
		expect(contents()).toEqual([]);
		expect([await rows(), await state()]).toEqual(before);
		expect(logs.join()).toContain("形が不正");
	});

	it("無効にしたサーバーと消したサーバーの行は、送らずに消える", async () => {
		await insertServer("s2", "s2.access", false);
		await step(0, { units: ["a"] });
		await env.DB.prepare(
			"INSERT INTO alerts SELECT 's2', kind, target, open, since, good_at, told, sent_at, suppressed FROM alerts",
		).run();
		await env.DB.prepare("UPDATE servers SET enabled = 0").run();
		const n = await applyServerDelete(
			env.DB,
			"s2",
			{
				display_name: "server s2",
				access_client_id: "s2.access",
				notify: "all",
			},
			"owner@example.com",
			at(5),
		);
		expect(n).toBe(1);
		expect(new Set((await rows()).map((r) => r.server_id))).toEqual(
			new Set(["s1"]),
		);
		await run(10);
		expect(contents()).toEqual([]);
		expect(await rows()).toEqual([]);
		// 有効に戻した直後の古い値で、Stale を知らせない。
		await env.DB.prepare("UPDATE servers SET enabled = 1").run();
		await run(60);
		expect(contents()).toEqual([]);
	});
});

describe("送れなかったとき", () => {
	it("次の回に送り直し、送れたら 1 回だけ", async () => {
		await step(0);
		replies = [500];
		expect(await step(10, { units: ["a"] })).toHaveLength(1);
		expect(await state()).toMatchObject({ error: "http", unconfirmed: 0 });
		expect(await step(20, { units: ["a"] })).toEqual([
			"▲ server s1: 失敗した unit `a`",
		]);
		expect(await step(30, { units: ["a"] })).toEqual([]);
		expect(await state()).toMatchObject({ error: null });
	});

	it("解消の送信に失敗した後に再発しても、最後の解消が届く", async () => {
		await step(0, { units: ["a"] });
		await step(10);
		replies = [500];
		expect(await step(70)).toHaveLength(1);
		expect(await step(80, { units: ["a"] })).toEqual([]);
		await step(90);
		expect(await step(150)).toEqual([
			"✓ server s1: 解消 失敗した unit `a`(10 分)",
		]);
	});

	it("送る前の書き込みに失敗したら、送らない", async () => {
		await step(0);
		await receive(10, { units: ["a"] });
		await expect(run(10, HOOK, failingWrites(1))).rejects.toThrow("D1_ERROR");
		expect(contents()).toEqual([]);
	});

	it("送った後の書き込みに失敗し続けたら、3 回で間隔を 1 時間に広げる", async () => {
		await step(0);
		const count = async (m: number) => {
			await receive(m, { units: ["a"] });
			await run(m, HOOK, failingWrites(2)).catch(() => {});
			return contents().length;
		};
		const n = [];
		for (let m = 10; m <= 100; m += 10) n.push(await count(m));
		expect(n).toEqual([1, 1, 1, 0, 0, 0, 0, 0, 1, 0]);
		// 書けるようになれば、次の 1 通で終わる。
		expect(await step(150, { units: ["a"] })).toHaveLength(1);
		expect(await step(160, { units: ["a"] })).toEqual([]);
	});

	it("時間切れと通信の失敗は、届いたか分からないものとして同じに扱う", async () => {
		await step(0);
		const timeout = () => new DOMException(`${HOOK} timed out`, "TimeoutError");
		const n = [];
		for (let m = 10; m <= 60; m += 10) {
			replies = [m === 20 ? new TypeError(`fetch ${HOOK}`) : timeout()];
			n.push((await step(m, { units: ["a"] })).length);
			if (m <= 20) {
				expect(await state()).toMatchObject({
					error: m === 20 ? "network" : "timeout",
				});
			}
		}
		expect(n).toEqual([1, 1, 1, 0, 0, 0]);
	});

	it("429 は Retry-After を待つ", async () => {
		await step(0);
		replies = [
			new Response("{}", { status: 429, headers: { "retry-after": "1500" } }),
		];
		const v = { units: ["a"] };
		expect(await step(10, v)).toHaveLength(1);
		expect(await step(20, v)).toEqual([]);
		expect(await step(30, v)).toEqual([]);
		expect(await step(40, v)).toHaveLength(1);
		expect(await step(50, v)).toEqual([]);
	});

	it.each([
		[401, "unauthorized"],
		[404, "not_found"],
	])(
		"%i なら URL が変わるまで送らず、変わったら送る",
		async (status, error) => {
			await step(0);
			replies = [status];
			const v = { units: ["a"] };
			expect(await step(10, v)).toHaveLength(1);
			expect(await state()).toMatchObject({ error });
			for (const m of [20, 30, 400]) expect(await step(m, v)).toEqual([]);
			await receive(410, v);
			await run(410, HOOK.replace("/123", "/999"));
			expect(contents()).toEqual([
				"通知を始めました。今の異常:\n▲ server s1: 失敗した unit `a`",
			]);
			expect(await state()).toMatchObject({ error: null, blocked: 0 });
		},
	);

	it("送り先を差し替えたら、始めの知らせで、続いている異常を、送れるまで伝え直す", async () => {
		const v = { units: ["a"] };
		await step(0, v);
		const next = HOOK.replace("/123", "/999");
		const out = [];
		replies = [500]; // 新しい送り先への 1 通目は失敗する
		for (const m of [10, 20, 30]) {
			await receive(m, v);
			await run(m, next);
			out.push(...sent.map((s) => s.url), ...contents());
		}
		expect(out).toEqual([
			`${next}?wait=true`,
			"通知を始めました。今の異常:\n▲ server s1: 失敗した unit `a`",
			`${next}?wait=true`,
			"通知を始めました。今の異常:\n▲ server s1: 失敗した unit `a`",
		]);
	});

	it("400 なら、名前を含まない文面で送り直して、伝えたことにする", async () => {
		await step(0);
		replies = [400, 200];
		const v = { units: ["bad-name"] };
		const [first, second] = await step(10, v);
		expect(first).toContain("bad-name");
		expect(second).toContain("server s1: 1 件");
		expect(second).not.toContain("bad-name");
		expect(await step(20, v)).toEqual([]);
	});

	it("名前を含まない文面も 400 なら、1 時間あける", async () => {
		await step(0);
		replies = [400, 400];
		const v = { units: ["a"] };
		expect(await step(10, v)).toHaveLength(2);
		expect(await step(60, v)).toEqual([]);
		expect(await step(70, v)).toHaveLength(1);
	});

	it("転送には従わず、失敗にする", async () => {
		await step(0);
		replies = [
			new Response(null, {
				status: 302,
				headers: { location: "https://example.test/" },
			}),
		];
		expect(await step(10, { units: ["a"] })).toHaveLength(1);
		expect(await state()).toMatchObject({ error: "http" });
	});
});

describe("1 日 1 回のまとめ", () => {
	// T0 は日本時間の 12/30 9:06。次の区切りは 12/31 8:00(1374 分後)。
	const NEXT = 1380;

	it("日は日本時間 8 時で区切る", () => {
		expect(digestDay(new Date("2026-12-30T22:59:59Z"))).toBe("2026-12-30");
		expect(digestDay(new Date("2026-12-30T23:00:00Z"))).toBe("2026-12-31");
	});

	it("続いている異常、要再起動、セキュリティ更新を、1 日 1 回送る", async () => {
		const v = { units: ["a"], security: 2, reboot: true };
		await step(0, v);
		expect(await step(NEXT - 10, v)).toEqual([]);
		expect(await step(NEXT, v)).toEqual([
			"まとめ(12/31)\n**続いている異常**\nserver s1: 失敗した unit `a`(1 日目)\n**要再起動**: server s1\n**セキュリティ更新**: server s1 2 件",
		]);
		for (const m of [10, 20, 600]) {
			expect(await step(NEXT + m, v)).toEqual([]);
		}
		expect(await step(NEXT + 1440, v)).toHaveLength(1);
	});

	it("載せるものが無い日も済みにし、後から起きた異常をまとめで送らない", async () => {
		await step(0);
		expect(await step(NEXT)).toEqual([]);
		expect(await step(NEXT + 60, { units: ["a"] })).toEqual([
			"▲ server s1: 失敗した unit `a`",
		]);
		expect(await step(NEXT + 70, { units: ["a"] })).toEqual([]);
	});

	it("off のサーバーは載せない。送る前に書けなければ、送らない", async () => {
		await insertServer("s2", "s2.access");
		await env.DB.prepare(
			"UPDATE servers SET notify = 'off' WHERE id = 's2'",
		).run();
		await step(0);
		const v = { units: ["a"], security: 1, reboot: true };
		await receive(NEXT - 10, { ...v, server: "s2" });
		await receive(NEXT, { ...v, server: "s2" });
		expect(await step(NEXT, { reboot: true })).toEqual([
			"まとめ(12/31)\n**要再起動**: server s1",
		]);
		for (const m of [10, 20]) {
			await receive(NEXT + m, { reboot: true });
			await run(NEXT + m);
		}
		await run(NEXT + 1430); // Stale になったことを、先に伝えておく
		contents();
		await receive(NEXT + 1440, { reboot: true });
		// 1 回目は判定の結果、2 回目がまとめの前の書き込み。
		await expect(run(NEXT + 1440, HOOK, failingWrites(2))).rejects.toThrow(
			"D1_ERROR",
		);
		expect(contents()).toEqual([]);
	});

	it("1 台の異常が多くても、Stale を先に出す", async () => {
		// 種類の並びで Stale より前になる container を多くする。
		await step(0);
		await env.DB.prepare("DELETE FROM alerts").run();
		const insert = `INSERT INTO alerts VALUES ('s1', ?1, ?2, 1, ?3, NULL, 1, ?3, 0)`;
		await env.DB.batch([
			...["1", "2", "3", "4", "5", "6"].map((t) =>
				env.DB.prepare(insert).bind("container", t, at(0).toISOString()),
			),
			env.DB.prepare(insert).bind("stale", "", at(0).toISOString()),
		]);
		await run(NEXT);
		const lines = contents()[0]?.split("\n") ?? [];
		expect(lines[2]).toBe("server s1: Stale(1 日目)");
		expect(lines.at(-1)).toBe("server s1: ほか 2 件");
	});

	it("失敗したら次の回に送り、抑えた回数は送れてから 0 に戻す", async () => {
		await step(0);
		await step(NEXT - 10);
		await env.DB.prepare(
			`INSERT INTO alerts VALUES ('s1', 'container', 'app', 0, ?1, ?1, 0, ?1, 3)`,
		)
			.bind(at(NEXT - 20).toISOString())
			.run();
		replies = [500];
		expect(await step(NEXT)).toHaveLength(1);
		const [text] = await step(NEXT + 10);
		expect(text).toContain("`app`(3 回)");
		expect(await step(NEXT + 20)).toEqual([]);
		expect((await rows())[0]).toMatchObject({ target: "app", suppressed: 0 });
	});

	it("同じ回に変化があれば、個別の通知を先に、別の 1 通で送る", async () => {
		await step(0);
		const out = await step(NEXT, { units: ["a"] });
		expect(out).toHaveLength(2);
		expect(out[0]).toMatch(/^▲ /);
		expect(out[1]).toMatch(/^まとめ/);
	});

	it("Stale のサーバーの、古い要再起動と更新は載せない", async () => {
		await step(0, { security: 2, reboot: true });
		await run(NEXT);
		expect(contents()).toEqual([
			"▲ server s1: Stale(最終受信から 23 時間)",
			"まとめ(12/31)\n**続いている異常**\nserver s1: Stale(1 日目)",
		]);
	});
});

describe("Cron の入口", () => {
	const scheduled = async (hook?: string) => {
		const spy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation((x) => fetcher(x as Request));
		const ctx = createExecutionContext();
		await worker.scheduled(
			createScheduledController({ cron: CRONS.notify }),
			hook === undefined ? env : { ...env, DISCORD_WEBHOOK_URL: hook },
			ctx,
		);
		await waitOnExecutionContext(ctx);
		spy.mockRestore();
		return sent.splice(0).map((s) => s.url);
	};

	it("Secret があれば Discord にだけ送り、無ければ何も送らない", async () => {
		expect(await scheduled()).toEqual([]);
		expect(await scheduled(HOOK)).toEqual([`${HOOK}?wait=true`]);
	});
});
