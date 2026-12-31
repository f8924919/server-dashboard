// 通知の文面(docs/spec/notifications.md)。
import { describe, expect, it } from "vitest";
import type { Alert } from "../src/worker/db/schema";
import {
	changesMessage,
	digestMessage,
	fitGroups,
	MAX_CONTENT,
} from "../src/worker/notify/message";

const now = new Date("2026-12-30T12:00:00Z");
const alert = (a: Partial<Alert>): Alert => ({
	serverId: "s1",
	kind: "unit",
	target: "a.service",
	open: true,
	since: "2026-12-30T11:00:00.000Z",
	goodAt: null,
	told: false,
	sentAt: null,
	suppressed: 0,
	...a,
});
const names = new Map([
	["s1", "web-1"],
	["s2", "web-2"],
]);

function changes(o: {
	opened?: Alert[];
	closed?: Alert[];
	greet?: boolean;
	names?: Map<string, string>;
	overflowed?: Set<string>;
	detail?: string;
}) {
	return changesMessage({
		greet: o.greet ?? false,
		names: o.names ?? names,
		opened: o.opened ?? [],
		closed: o.closed ?? [],
		overflowed: o.overflowed ?? new Set(),
		detailOf: () => o.detail,
		now,
	});
}

describe("個別の通知", () => {
	it("種類ごとの行", () => {
		expect(
			changes({
				opened: [
					alert({}),
					alert({ kind: "stale", target: "", since: "2026-12-30T11:42:00Z" }),
				],
				closed: [
					alert({
						serverId: "s2",
						kind: "container",
						target: "app",
						open: false,
						goodAt: "2026-12-30T13:10:00Z",
					}),
				],
			})?.content.split("\n"),
		).toEqual([
			"▲ web-1: 失敗した unit `a.service`",
			"▲ web-1: Stale(最終受信から 18 分)",
			"✓ web-2: 解消 コンテナの unhealthy `app`(2 時間)",
		]);
		expect(
			changes({ opened: [alert({ kind: "disk", target: "/" })], detail: "92%" })
				?.content,
		).toBe("▲ web-1: ディスク `/`(92%)");
	});

	it("送るものが無ければ null。始めの知らせだけは送る", () => {
		expect(changes({})).toBeNull();
		expect(changes({ greet: true })?.content).toBe(
			"通知を始めました。今の異常はありません。",
		);
	});

	it("信頼できない名前で、書式、改行、メンションを作れない", () => {
		const evil = "`@everyone`\n▲ web-2: \u202e<@1>\ud800[x](https://e.test)";
		const text = changes({ opened: [alert({ target: evil })] })?.content ?? "";
		expect(text.split("\n")).toHaveLength(1);
		// バッククォートは、囲みの 2 つだけ。
		expect(text.match(/`/g)).toHaveLength(2);
		expect(text).not.toMatch(/[\u202e\ud800]/);
		expect(text.endsWith("`")).toBe(true);
	});

	it("表示名の書式の記号を打ち消す", () => {
		const text = changes({
			names: new Map([["s1", "a*b`@here"]]),
			opened: [alert({})],
		})?.content;
		expect(text).toBe("▲ a\\*b\\`\\@here: 失敗した unit `a.service`");
	});

	it("表示名の「$」を、置き換えの記号として読まない", () => {
		const text = changes({
			names: new Map([["s1", "a$&b $1"]]),
			opened: [alert({})],
		})?.content;
		expect(text).toBe("▲ a$&b $1: 失敗した unit `a.service`");
	});

	it("長い名前は、文字の途中で切らずに 100 文字まで", () => {
		const text =
			changes({ opened: [alert({ target: "😀".repeat(200) })] })?.content ?? "";
		expect(text).toBe(`▲ web-1: 失敗した unit \`${"😀".repeat(99)}…\``);
	});

	it("1 台は 5 行まで。1 台が 100 件でも、ほかの台の行が残る", () => {
		const text = changes({
			opened: [
				...Array.from({ length: 100 }, (_, i) =>
					alert({ target: `${i}-${"x".repeat(200)}` }),
				),
				alert({ serverId: "s2", target: "b.service" }),
			],
			overflowed: new Set(["s1"]),
		})?.content as string;
		const lines = text.split("\n");
		expect(lines).toHaveLength(8);
		expect(lines.slice(5)).toEqual([
			"web-1: ほか 95 件",
			"web-1: ほかにも多数",
			"▲ web-2: 失敗した unit `b.service`",
		]);
	});

	it("台数が多くても 2000 文字に収め、出せない台と件数を書く", () => {
		const many = new Map(
			Array.from({ length: 40 }, (_, i) => [`s${i}`, `server-${i}`]),
		);
		const m = changes({
			names: many,
			opened: [...many.keys()].flatMap((serverId) =>
				["a", "b"].map((t) => alert({ serverId, target: t.repeat(100) })),
			),
		});
		expect(m?.content.length).toBeLessThanOrEqual(MAX_CONTENT);
		const tail = /ほか (\d+) 台 (\d+) 件$/.exec(m?.content ?? "");
		expect(Number(tail?.[1])).toBeGreaterThan(0);
		expect(Number(tail?.[2])).toBe(Number(tail?.[1]) * 2);
		expect(m?.fallback.length).toBeLessThanOrEqual(MAX_CONTENT);
	});

	it("拒まれたときの文面は、対象の名前を含まない", () => {
		const m = changes({
			opened: [alert({ target: "secret-name" }), alert({ target: "b" })],
		});
		expect(m?.fallback).toContain("web-1: 2 件");
		expect(m?.fallback).not.toContain("secret-name");
	});
});

it("fitGroups: 後の台の 1 行目は、前の台の 2 行目より先に入る", () => {
	const text = fitGroups(
		[
			{ name: "a", lines: ["▲ 1111111111", "▲ 2222222222"] },
			{ name: "b", lines: ["▲ 3333333333"] },
		],
		42,
	);
	expect(text.split("\n")).toEqual([
		"▲ a: 1111111111",
		"a: ほか 1 件",
		"▲ b: 3333333333",
	]);
});

describe("まとめ", () => {
	const digest = (o: Partial<Parameters<typeof digestMessage>[0]>) =>
		digestMessage({
			day: "2026-12-30",
			names,
			rows: [],
			servers: [],
			overflowed: new Set(),
			now,
			...o,
		});

	it("続いている異常と日数、抑えた回数、要再起動、セキュリティ更新", () => {
		const m = digest({
			rows: [
				alert({ since: "2026-12-28T11:00:00Z", told: true }),
				alert({ target: "new", since: "2026-12-30T11:00:00Z" }),
				alert({ target: "closed", open: false }),
				alert({
					serverId: "s2",
					kind: "container",
					target: "app",
					open: false,
					suppressed: 3,
				}),
			],
			servers: [
				{ id: "s1", name: "web-1", reboot: true, security: 0 },
				{ id: "s2", name: "web-2", reboot: false, security: 5 },
			],
		});
		expect(m?.content.split("\n")).toEqual([
			"まとめ(12/30)",
			"**続いている異常**",
			"web-1: 失敗した unit `a.service`(3 日目)",
			"web-1: 失敗した unit `new`(1 日目)",
			"**繰り返したので個別に送らなかった異常**",
			"web-2: コンテナの unhealthy `app`(3 回)",
			"**要再起動**: web-1",
			"**セキュリティ更新**: web-2 5 件",
		]);
	});

	it("追える数を超えたら添える。拒まれたときの文面にも、抑えた分を件数で入れる", () => {
		const m = digest({
			rows: [
				alert({ target: "secret-a" }),
				alert({ target: "secret-b", open: false, suppressed: 2 }),
			],
			overflowed: new Set(["s1"]),
		});
		expect(m?.content).toContain("\nweb-1: ほかにも多数\n");
		expect(m?.fallback).toMatch(/続いている異常:\n[\s\S]*web-1: 1 件\n/);
		expect(m?.fallback).toMatch(/送らなかった異常:\nweb-1: 1 件$/);
		expect(m?.fallback).not.toContain("secret");
	});

	it("載せるものが無ければ、月曜だけ送る", () => {
		expect(digest({ day: "2026-12-30" })).toBeNull();
		expect(digest({ day: "2027-01-03" })).toBeNull();
		expect(digest({ day: "2027-01-04" })?.content).toBe(
			"まとめ(1/4): 異常なし",
		);
	});

	it("多くても 2000 文字に収まる", () => {
		const many = new Map(
			Array.from({ length: 60 }, (_, i) => [`s${i}`, "*".repeat(64)]),
		);
		const m = digest({
			names: many,
			rows: [...many.keys()].flatMap((serverId) =>
				Array.from({ length: 9 }, (_, i) =>
					alert({ serverId, target: `${i}${"y".repeat(200)}`, suppressed: 2 }),
				),
			),
			servers: [...many].map(([id, name]) => ({
				id,
				name,
				reboot: true,
				security: 2000,
			})),
			overflowed: new Set(many.keys()),
		});
		expect(m?.content.length).toBeLessThanOrEqual(MAX_CONTENT);
		expect(m?.fallback.length).toBeLessThanOrEqual(MAX_CONTENT);
	});
});
