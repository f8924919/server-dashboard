// 通知の判定(docs/spec/notifications.md)。
import { describe, expect, it } from "vitest";
import type { Alert, AlertKind } from "../src/worker/db/schema";
import {
	evaluate,
	MAX_TARGETS,
	type NotifyServer,
	type NotifySnapshot,
	pendingOf,
} from "../src/worker/notify/rules";

const T0 = Date.parse("2026-12-30T00:00:00Z");
const MIN = 60_000;
const iso = (min: number) => new Date(T0 + min * MIN).toISOString();

type Values = {
	units?: string[] | null | "not_collected";
	containers?: Record<string, unknown>[] | null;
	disks?: Record<string, unknown>[];
	errors?: string[];
	/** 名前と状態。 */
	pools?: Record<string, string> | null;
};

function snapshot(at: string, v: Values = {}): NotifySnapshot {
	const section = (value: unknown, previous = '{"failed":[],"items":[]}') =>
		value === "not_collected"
			? ({ state: "not_collected", json: null, okAt: null } as const)
			: value === null
				? // 取得失敗のときは、前回の値が残る(ingest/store.ts)。
					({
						state: "failed",
						json: previous,
						okAt: iso(-60),
					} as const)
				: ({ state: "ok", json: JSON.stringify(value), okAt: at } as const);
	const units = v.units === undefined ? [] : v.units;
	const sd = section(
		Array.isArray(units)
			? {
					failed: units.map((unit) => ({
						unit,
						load: "loaded",
						description: "",
					})),
				}
			: units,
	);
	const ct = section(
		v.containers === null
			? null
			: { runtime: "docker", supported: true, items: v.containers ?? [] },
	);
	const zp = section(
		v.pools === undefined
			? "not_collected"
			: v.pools && {
					items: Object.entries(v.pools).map(([name, state]) => ({
						name,
						state,
					})),
				},
		'{"items":[{"name":"tank","state":"ONLINE"}]}',
	);
	return {
		receivedAt: at,
		disks: JSON.stringify(v.disks ?? []),
		errors: JSON.stringify(
			(v.errors ?? []).map((source) => ({ source, message: "x" })),
		),
		systemdState: sd.state,
		systemd: sd.json,
		systemdOkAt: sd.okAt,
		containersState: ct.state,
		containers: ct.json,
		containersOkAt: ct.okAt,
		zfsPoolsState: zp.state,
		zfsPools: zp.json,
		zfsPoolsOkAt: zp.okAt,
	};
}

/** 1 台を、10 分ごとの回で進める。送ったものは伝えたことにする。 */
class Sim {
	rows: Alert[] = [];
	first = true;
	notify: NotifyServer["notify"] = "all";

	run(
		min: number,
		v: Values | null,
		opts: { lastAt?: number; send?: boolean } = {},
	) {
		const now = new Date(T0 + min * MIN);
		const lastAt = opts.lastAt ?? min;
		const server: NotifyServer = {
			id: "s",
			name: "web-1",
			notify: this.notify,
			stale: v !== null && (min - lastAt) * MIN > 900_000,
			snapshot: v === null ? null : snapshot(iso(lastAt), v),
		};
		const e = evaluate([server], this.rows, now, this.first);
		this.first = false;
		const p = pendingOf(e.rows, now);
		this.rows = e.rows;
		if (opts.send !== false) {
			this.rows = this.rows.map((r) =>
				p.opened.includes(r)
					? { ...r, told: true, sentAt: now.toISOString() }
					: p.closed.includes(r)
						? { ...r, told: false }
						: r,
			);
		}
		const text = (mark: string) => (r: Alert) =>
			`${mark}${r.kind}${r.target && `:${r.target}`}`;
		return [...p.opened.map(text("+")), ...p.closed.map(text("-"))];
	}
	row(kind: AlertKind, target = "") {
		return this.rows.find((r) => r.kind === kind && r.target === target);
	}
}

const up = (name: string, health: string | null, more = {}) => ({
	name,
	state: "running",
	health,
	...more,
});
const disk = (used: number, more = {}) => ({
	mount: "/",
	total_bytes: 1000,
	used_bytes: used,
	inodes_total: null,
	inodes_used: null,
	...more,
});

describe("失敗した unit", () => {
	it("失敗し続けても 1 回だけ。毎日の再実行で一覧から短い間消えても、解消にしない", () => {
		const s = new Sim();
		s.run(0, {});
		const sent: string[] = [];
		for (let m = 10; m <= 3 * 1440; m += 10) {
			// 1 日 1 回、30 分の再実行の間だけ一覧から消える。
			const rerun = m % 1440 >= 600 && m % 1440 <= 630;
			sent.push(...s.run(m, { units: rerun ? [] : ["logrotate.service"] }));
		}
		expect(sent).toEqual(["+unit:logrotate.service"]);
		expect(s.row("unit", "logrotate.service")).toMatchObject({
			open: true,
			since: iso(10),
			suppressed: 0,
		});
	});

	it("1 時間続けて正常なら解消。途中で失敗に戻れば数え直す", () => {
		const s = new Sim();
		s.run(0, {});
		expect(s.run(10, { units: ["a"] })).toEqual(["+unit:a"]);
		s.run(20, {});
		s.run(70, {}); // 50 分
		expect(s.run(75, { units: ["a"] })).toEqual([]);
		expect(s.run(80, {})).toEqual([]);
		expect(s.run(139, {})).toEqual([]);
		expect(s.run(140, {})).toEqual(["-unit:a"]);
	});

	it("別の unit は別に通知する", () => {
		const s = new Sim();
		s.run(0, {});
		expect(s.run(10, { units: ["a"] })).toEqual(["+unit:a"]);
		expect(s.run(20, { units: ["a", "b"] })).toEqual(["+unit:b"]);
	});

	it.each([
		["取得失敗", { units: null }],
		["未収集", { units: "not_collected" }],
		["一覧の切り詰め", { units: [], errors: ["systemd"] }],
	] satisfies [string, Values][])("%s の間は、解消にしない", (_, v) => {
		const s = new Sim();
		s.run(0, {});
		s.run(10, { units: ["a"] });
		for (let m = 20; m <= 300; m += 10) expect(s.run(m, v)).toEqual([]);
		expect(s.row("unit", "a")).toMatchObject({ open: true, goodAt: null });
	});

	it.each([
		["取得失敗", { units: null }, {}],
		["未収集", { units: "not_collected" }, {}],
		["一覧の切り詰め", { errors: ["systemd"] }, {}],
		["Stale", {}, { lastAt: 20 }],
	] satisfies [string, Values, { lastAt?: number }][])(
		"%s を挟んだら、続けて正常に数えず、最初から数え直す",
		(_, unknown, opts) => {
			const s = new Sim();
			s.notify = "no_stale";
			s.run(0, {});
			s.run(10, { units: ["a"] });
			s.run(20, {}); // 正常に見え始める
			for (let m = 40; m <= 200; m += 10) s.run(m, unknown, opts);
			expect(s.run(210, {})).toEqual([]);
			expect(s.run(260, {})).toEqual([]);
			expect(s.run(270, {})).toEqual(["-unit:a"]);
		},
	);

	it("ほかの項目の errors では、解消を止めない", () => {
		const s = new Sim();
		s.run(0, {});
		s.run(10, { units: ["a"] });
		s.run(20, { errors: ["containers", "disks"] });
		expect(s.run(80, { errors: ["containers", "disks"] })).toEqual(["-unit:a"]);
	});
});

describe("ZFS のプール", () => {
	const start = (state = "DEGRADED") => {
		const s = new Sim();
		s.run(0, { pools: { tank: "ONLINE" } });
		expect(s.run(10, { pools: { tank: state } })).toEqual(["+pool:tank"]);
		return s;
	};

	it("ONLINE が、受信の違う 2 回続いたら解消", () => {
		const s = start();
		const v = { pools: { tank: "ONLINE" } };
		expect(s.run(20, v)).toEqual([]);
		expect(s.run(30, v, { lastAt: 20 })).toEqual([]);
		expect(s.run(40, v)).toEqual(["-pool:tank"]);
	});

	it("別の異常に変わっても、送り直さない", () => {
		expect(start().run(20, { pools: { tank: "SUSPENDED" } })).toEqual([]);
	});

	it.each([
		["一覧に無い", { pools: { other: "ONLINE" } }],
		["一覧が空", { pools: {} }],
		["読み込みの途中", { pools: { tank: "TRANSITIONING" } }],
		["取得失敗", { pools: null }],
		["未収集", {}],
	] satisfies [string, Values][])("%s なら、解消にしない", (_, v) => {
		const s = start();
		s.run(20, { pools: { tank: "ONLINE" } });
		for (let m = 30; m <= 300; m += 10) expect(s.run(m, v)).toEqual([]);
		expect(s.row("pool", "tank")).toMatchObject({ open: true, goodAt: null });
	});

	it("読み込みの途中は、発生にもしない", () => {
		const s = new Sim();
		s.run(0, {});
		expect(s.run(10, { pools: { tank: "TRANSITIONING" } })).toEqual([]);
	});
});

describe("コンテナの unhealthy", () => {
	const start = () => {
		const s = new Sim();
		s.run(0, {});
		expect(s.run(10, { containers: [up("app", "unhealthy")] })).toEqual([
			"+container:app",
		]);
		return s;
	};

	it.each([
		["healthy になった", [up("app", "healthy")]],
		["止まった", [up("app", "unhealthy", { state: "exited" })]],
		["消えた", []],
		["healthcheck を外した", [up("app", null)]],
	])("%s: 受信の違う 2 回で解消", (_, containers) => {
		const s = start();
		expect(s.run(20, { containers })).toEqual([]);
		// 同じ受信をもう一度見ても、確かめたことにしない。
		expect(s.run(30, { containers }, { lastAt: 20 })).toEqual([]);
		expect(s.run(40, { containers })).toEqual(["-container:app"]);
	});

	it.each([
		["起動中", { containers: [up("app", "starting")] }],
		["詳細を取れない", { containers: [up("app", null, { incomplete: true })] }],
		["取得失敗", { containers: null }],
		["切り詰めで一覧に無い", { containers: [], errors: ["containers"] }],
	] satisfies [string, Values][])("%s なら、前のまま", (_, v) => {
		const s = start();
		for (const m of [20, 30, 40, 100]) expect(s.run(m, v)).toEqual([]);
		expect(s.row("container", "app")).toMatchObject({
			open: true,
			goodAt: null,
		});
	});

	it("切り詰めても、一覧にあって正常なら解消。docker の失敗だけなら、消えたものも解消", () => {
		const a = start();
		const v = { containers: [up("app", "healthy")], errors: ["containers"] };
		a.run(20, v);
		expect(a.run(30, v)).toEqual(["-container:app"]);
		const b = start();
		b.run(20, { containers: [], errors: ["docker"] });
		expect(b.run(30, { containers: [], errors: ["docker"] })).toEqual([
			"-container:app",
		]);
	});

	it("一覧で health が分かれば、詳細を取れなくても発生にする", () => {
		const s = new Sim();
		s.run(0, {});
		expect(
			s.run(10, { containers: [up("app", "unhealthy", { incomplete: true })] }),
		).toEqual(["+container:app"]);
	});
});

it.each([
	["起動中", { containers: [up("app", "starting")] }],
	["取得失敗", { containers: null }],
] satisfies [string, Values][])(
	"コンテナ: 正常の間に%sを挟んだら、2 回を数え直す",
	(_, unknown) => {
		const good = { containers: [up("app", "healthy")] };
		const s = new Sim();
		s.run(0, {});
		s.run(10, { containers: [up("app", "unhealthy")] });
		s.run(20, good);
		s.run(30, unknown);
		expect(s.run(40, good)).toEqual([]);
		expect(s.run(50, good)).toEqual(["-container:app"]);
	},
);

describe("ディスクと inode", () => {
	it("90% で発生、85% 未満で解消、間は前のまま", () => {
		const s = new Sim();
		s.run(0, {});
		expect(s.run(10, { disks: [disk(899)] })).toEqual([]);
		expect(s.run(20, { disks: [disk(900)] })).toEqual(["+disk:/"]);
		for (const m of [30, 40, 50]) {
			expect(s.run(m, { disks: [disk(850)] })).toEqual([]);
		}
		s.run(60, { disks: [disk(849)] });
		expect(s.run(70, { disks: [disk(849)] })).toEqual(["-disk:/"]);
	});

	it("inode も同じ。総数が無いときは分からない", () => {
		const s = new Sim();
		s.run(0, {});
		const inode = (total: number | null, used: number | null) => ({
			disks: [disk(1, { inodes_total: total, inodes_used: used })],
		});
		expect(s.run(10, inode(100, 90))).toEqual(["+inode:/"]);
		s.run(20, inode(null, null));
		expect(s.run(30, inode(null, null))).toEqual([]);
		s.run(40, inode(0, 0));
		expect(s.run(50, inode(0, 0))).toEqual([]);
		s.run(60, inode(100, 84));
		expect(s.run(70, inode(100, 84))).toEqual(["-inode:/"]);
	});

	it("マウントが消えたら解消。disks の失敗があれば前のまま", () => {
		const s = new Sim();
		s.run(0, {});
		s.run(10, { disks: [disk(950)] });
		s.run(20, { errors: ["disks"] });
		expect(s.run(30, { errors: ["disks"] })).toEqual([]);
		s.run(40, {});
		expect(s.run(50, {})).toEqual(["-disk:/"]);
	});
});

describe("Stale", () => {
	it("15 分を超えたら発生、2 回の受信で解消。ほかの項目は、その間は前のまま", () => {
		const s = new Sim();
		s.run(0, { units: ["a"] });
		expect(s.run(15, { units: ["a"] }, { lastAt: 0 })).toEqual([]);
		// Stale の間の古い値に異常があっても、新しくは追わない。
		const old = { units: [], containers: [up("app", "unhealthy")] };
		expect(s.run(16, old, { lastAt: 0 })).toEqual(["+stale"]);
		for (let m = 26; m <= 600; m += 10) {
			expect(s.run(m, old, { lastAt: 0 })).toEqual([]);
		}
		expect(s.row("unit", "a")).toMatchObject({ open: true, goodAt: null });
		expect(s.row("container", "app")).toBeUndefined();
		expect(s.run(610, { units: ["a"] })).toEqual([]);
		expect(s.run(620, { units: ["a"] })).toEqual(["-stale"]);
	});

	it("始めの回は Stale も知らせる。受信を見ていないサーバーは、後から知らせない", () => {
		const s = new Sim();
		expect(s.run(100, {}, { lastAt: 0 })).toEqual(["+stale"]);
		// 有効に戻した直後: 行が無く、古い値が Stale に見える。
		const t = new Sim();
		t.first = false;
		expect(t.run(100, {}, { lastAt: 0 })).toEqual([]);
		t.run(110, {});
		expect(t.run(130, {}, { lastAt: 110 })).toEqual(["+stale"]);
	});

	it("未受信のサーバーでは何もしない", () => {
		const s = new Sim();
		expect(s.run(0, null)).toEqual([]);
		expect(s.rows).toEqual([]);
	});
});

describe("サーバーごとの選択", () => {
	const bad = { units: ["a"] };
	it("all は両方、no_stale は Stale 以外、off は何も", () => {
		const out = Object.fromEntries(
			(["all", "no_stale", "off"] as const).map((notify) => {
				const s = new Sim();
				s.notify = notify;
				s.run(0, {});
				return [notify, [...s.run(10, bad), ...s.run(40, bad, { lastAt: 10 })]];
			}),
		);
		expect(out).toEqual({
			all: ["+unit:a", "+stale"],
			no_stale: ["+unit:a"],
			off: [],
		});
	});

	it("始めの回に、もう Stale のサーバーでも、no_stale なら知らせない", () => {
		for (const notify of ["no_stale", "off"] as const) {
			const s = new Sim();
			s.notify = notify;
			expect(s.run(100, {}, { lastAt: 0 })).toEqual([]);
			expect(s.rows).toEqual([]);
		}
	});

	it("途中で変えたら、当たらない行を知らせずに消す", () => {
		const s = new Sim();
		s.run(0, bad);
		expect(s.run(30, bad, { lastAt: 0 })).toEqual(["+stale"]);
		s.notify = "no_stale";
		expect(s.run(40, bad, { lastAt: 0 })).toEqual([]);
		expect(s.rows.map((r) => r.kind)).toEqual(["unit"]);
		s.notify = "off";
		expect(s.run(50, bad)).toEqual([]);
		expect(s.rows).toEqual([]);
	});

	it("無いか無効のサーバーの行を消す", () => {
		const s = new Sim();
		s.run(0, bad);
		const e = evaluate([], s.rows, new Date(T0), false);
		expect(e.rows).toEqual([]);
		expect(e.removed).toHaveLength(2);
	});
});

describe("繰り返しを抑える", () => {
	const app = (h: string) => ({ containers: [up("app", h)] });
	it("6 時間は発生を送らず、伝えずに解消した回数を数える", () => {
		const s = new Sim();
		s.run(0, {});
		expect(s.run(10, app("unhealthy"))).toEqual(["+container:app"]);
		s.run(20, app("healthy"));
		expect(s.run(30, app("healthy"))).toEqual(["-container:app"]);
		for (const base of [40, 80]) {
			expect(s.run(base, app("unhealthy"))).toEqual([]);
			s.run(base + 10, app("healthy"));
			expect(s.run(base + 20, app("healthy"))).toEqual([]);
		}
		expect(s.row("container", "app")).toMatchObject({ suppressed: 2 });
	});

	it("6 時間を過ぎてまだ続いていれば送る", () => {
		const s = new Sim();
		s.run(0, {});
		s.run(10, app("unhealthy"));
		s.run(20, app("healthy"));
		s.run(30, app("healthy"));
		for (let m = 40; m < 370; m += 10) {
			expect(s.run(m, app("unhealthy"))).toEqual([]);
		}
		expect(s.run(370, app("unhealthy"))).toEqual(["+container:app"]);
	});

	it("解消を送る前に再発しても、次の解消を伝える", () => {
		const s = new Sim();
		s.run(0, {});
		s.run(10, app("unhealthy"));
		s.run(20, app("healthy"));
		expect(s.run(30, app("healthy"), { send: false })).toEqual([
			"-container:app",
		]);
		// 伝えてあるのは「異常」のままなので、再発は送らない。
		expect(s.run(40, app("unhealthy"))).toEqual([]);
		s.run(50, app("healthy"));
		expect(s.run(60, app("healthy"))).toEqual(["-container:app"]);
	});

	it("抑えた回数のある行は、6 時間を過ぎても、まとめに載るまで残す", () => {
		const s = new Sim();
		s.run(0, {});
		for (const base of [10, 40]) {
			s.run(base, app("unhealthy"));
			s.run(base + 10, app("healthy"));
			s.run(base + 20, app("healthy"));
		}
		s.run(1000, app("healthy"));
		expect(s.row("container", "app")).toMatchObject({ suppressed: 1 });
	});

	it("まだ伝えていない発生が正常に見え始めたら、送らずに待つ", () => {
		const s = new Sim();
		s.run(0, {});
		expect(s.run(10, app("unhealthy"), { send: false })).toHaveLength(1);
		expect(s.run(20, app("healthy"))).toEqual([]);
		expect(s.run(30, app("healthy"))).toEqual([]);
		expect(s.row("container", "app")).toMatchObject({ suppressed: 1 });
	});

	it("済んだ行は、6 時間の後に消す。Stale の行は残す", () => {
		const s = new Sim();
		s.run(0, {});
		s.run(10, app("unhealthy"));
		s.run(20, app("healthy"));
		s.run(30, app("healthy"));
		s.run(360, app("healthy"));
		expect(s.row("container", "app")).toBeDefined();
		s.run(370, app("healthy"));
		expect(s.rows.map((r) => r.kind)).toEqual(["stale"]);
	});
});

describe("上限と壊れた値", () => {
	const names = (n: number, p = "u") =>
		Array.from({ length: n }, (_, i) => `${p}${i}`);

	it("1 台 100 件まで。追っているものを優先し、上限の外へ出たものを解消にしない", () => {
		const s = new Sim();
		s.run(0, {});
		expect(s.run(10, { units: names(MAX_TARGETS) })).toHaveLength(MAX_TARGETS);
		// 新しいものが先に並んでも、前からの 100 件は続いている扱い。
		const mixed = { units: [...names(50, "new"), ...names(MAX_TARGETS)] };
		for (const m of [20, 90, 160]) expect(s.run(m, mixed)).toEqual([]);
		const e = evaluate(
			[
				{
					id: "s",
					name: "web-1",
					notify: "all",
					stale: false,
					snapshot: snapshot(iso(170), mixed),
				},
			],
			s.rows,
			new Date(T0 + 170 * MIN),
			false,
		);
		expect([...e.overflowed]).toEqual(["s"]);
		// 正常に戻った行も、消えるまでは数える。
		const swap = { units: [...names(50), ...names(50, "new")] };
		for (const m of [170, 230]) s.run(m, swap);
		expect(s.rows.filter((r) => !r.open && r.kind === "unit")).toHaveLength(50);
		expect(s.row("unit", "new0")).toBeUndefined();
		// Stale は上限の外。
		expect(s.run(260, mixed, { lastAt: 230 })).toEqual(["+stale"]);
	});

	it.each([
		["systemd", { systemd: "{" }],
		["systemd の形", { systemd: '{"failed":[1]}' }],
	])("壊れた %s は、分からないとみなす", (_, broken) => {
		const s = new Sim();
		s.run(0, {});
		s.run(10, { units: ["a"] });
		for (const m of [20, 200]) {
			const e = evaluate(
				[
					{
						id: "s",
						name: "web-1",
						notify: "all",
						stale: false,
						snapshot: { ...snapshot(iso(m)), ...broken },
					},
				],
				s.rows,
				new Date(T0 + m * MIN),
				false,
			);
			expect(e.rows.find((r) => r.kind === "unit")).toMatchObject({
				open: true,
				goodAt: null,
			});
		}
	});
});
