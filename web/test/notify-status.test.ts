// 通知の状態の API と、画面に出す文(docs/spec/screens.md の ④)。
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
	type NotifyStatusResponse,
	summarizeNotify,
} from "../src/shared/notify";
import { runNotify } from "../src/worker/notify/run";
import {
	insertServer,
	type Keys,
	makeKeys,
	serviceClaims,
	sign,
	testApp,
	userClaims,
	viewerClaims,
} from "./helpers";

const TOKEN = "dummy-Token_0123456789";
const HOOK = `https://discord.com/api/webhooks/123456789012345678/${TOKEN}`;
const now = new Date("2026-12-30T00:06:00Z");

let keys: Keys;
let app: ReturnType<typeof testApp>;
beforeAll(async () => {
	keys = await makeKeys();
	app = testApp(keys);
});
beforeEach(async () => {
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
});

const get = async (
	hook?: string,
	claims: Parameters<typeof sign>[1] = userClaims,
) =>
	app.request(
		"http://localhost/api/settings/notify",
		{ headers: { "Cf-Access-Jwt-Assertion": await sign(keys, claims) } },
		{ ...env, ...(hook === undefined ? {} : { DISCORD_WEBHOOK_URL: hook }) },
	);
const run = (status: number, hook = HOOK) =>
	runNotify(env.DB, async () => new Response("{}", { status }), now, hook);

describe("GET /api/settings/notify", () => {
	it("operator だけが読める", async () => {
		await insertServer("s1", "s1.access");
		expect((await get(HOOK, viewerClaims)).status).toBe(403);
		expect((await get(HOOK, serviceClaims("s1.access"))).status).toBe(403);
		expect((await get(HOOK)).status).toBe(200);
	});

	it("未設定、形が不正、まだ動いていない", async () => {
		const body = async (hook?: string) => (await get(hook)).json();
		expect(await body()).toEqual({ webhook: "none", state: null });
		expect(await body(" ")).toEqual({ webhook: "none", state: null });
		expect(await body(HOOK)).toEqual({ webhook: "ok", state: null });
		// 前の URL の記録が残っていても、今の状態として見せない。
		await run(200);
		expect(await body()).toEqual({ webhook: "none", state: null });
		expect(await body(`${HOOK}/slack`)).toEqual({
			webhook: "invalid",
			state: null,
		});
		expect(await body(HOOK.replace("/123", "/999"))).toEqual({
			webhook: "ok",
			state: null,
		});
	});

	it.each([
		[200, { last_sent_at: now.toISOString(), error: null, blocked: false }],
		[404, { last_sent_at: null, error: "not_found", blocked: true }],
		[500, { last_sent_at: null, error: "http", blocked: false }],
	])("送った結果が %i のとき。URL も指紋も返さない", async (status, want) => {
		await run(status);
		const text = await (await get(HOOK)).text();
		expect(JSON.parse(text)).toEqual({
			webhook: "ok",
			state: {
				last_run_at: now.toISOString(),
				unconfirmed: 0,
				next_send_at: null,
				...want,
			},
		});
		expect(text).not.toContain(TOKEN);
		const mark = await env.DB.prepare(
			"SELECT webhook FROM notify_state",
		).first<string>("webhook");
		expect(mark).toMatch(/^[0-9a-f]{16}$/);
		expect(text).not.toContain(mark);
		await env.DB.prepare("DELETE FROM notify_state").run();
	});
});

describe("画面に出す状態", () => {
	const at = (min: number) =>
		new Date(now.getTime() + min * 60_000).toISOString();
	const state = {
		last_run_at: at(-5),
		last_sent_at: null,
		error: null,
		unconfirmed: 0,
		next_send_at: null,
		blocked: false,
	};
	const show = (r: Partial<NotifyStatusResponse>) => {
		const s = summarizeNotify({ webhook: "ok", state, ...r }, now.getTime());
		return `${s.level}: ${s.title}`;
	};

	it.each([
		["idle: 未設定", { webhook: "none", state: null }],
		["warning: Webhook の URL の形が不正", { webhook: "invalid", state: null }],
		["idle: 始まるのを待っています", { state: null }],
		["ok: 動いています", {}],
		["ok: 動いています", { state: { ...state, last_run_at: at(-30) } }],
		[
			"warning: 10 分ごとの確認が動いていない",
			{ state: { ...state, last_run_at: at(-31), error: "http" } },
		],
		[
			"warning: 送れない: Webhook が消えたか、URL が違う",
			{ state: { ...state, error: "not_found", blocked: true } },
		],
		[
			"warning: 最後の送信に失敗: Discord がエラーを返した",
			{ state: { ...state, error: "http" } },
		],
		[
			"warning: 送った結果を記録できていない",
			{ state: { ...state, unconfirmed: 1 } },
		],
		// 送っている途中。
		[
			"ok: 動いています",
			{ state: { ...state, last_run_at: at(-0.5), unconfirmed: 1 } },
		],
	] satisfies [string, Partial<NotifyStatusResponse>][])("%s", (want, r) => {
		expect(show(r)).toBe(want);
	});

	it("待っている間だけ、間隔をあけると添える", () => {
		const detail = (next_send_at: string) =>
			summarizeNotify(
				{ webhook: "ok", state: { ...state, error: "timeout", next_send_at } },
				now.getTime(),
			).detail;
		expect(detail(at(40))).toContain("間隔をあけて");
		expect(detail(at(-1))).toContain("次の回");
	});
});
