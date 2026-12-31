/**
 * 通知の判定(docs/spec/notifications.md)。D1 も時計も読まない、純粋な関数だけを置く。
 *
 * 受信した値から対象ごとの「異常、正常、分からない」を作り(observe)、前の状態と合わせて次の状態を決める(evaluate)。
 * 送るものは、今の状態と、送り先に最後に伝えた状態の差(pendingOf)。
 */
import { isUnhealthy } from "../../shared/health";
import type { NotifyChoice } from "../../shared/notify";
import { knownBadState, poolVerdict } from "../../shared/zfs";
import type { Alert, AlertKind } from "../db/schema";

/** 発生とみなす使用率と、解消とみなす使用率(この値より下)。間は前のまま。 */
export const USAGE_BAD = 0.9;
export const USAGE_GOOD = 0.85;
/** unit が、続けて正常でいる時間。再実行中の unit は、失敗した unit の一覧から消えるため。 */
export const UNIT_CLEAR_MS = 60 * 60 * 1000;
/** 同じ対象の発生を送る間隔。 */
export const QUIET_MS = 6 * 60 * 60 * 1000;
/** 1 台で追う対象の数(stale は別)。 */
export const MAX_TARGETS = 100;

export type NotifySnapshot = {
	receivedAt: string;
	disks: string;
	errors: string;
	systemdState: "ok" | "failed" | "not_collected";
	systemd: string | null;
	systemdOkAt: string | null;
	containersState: "ok" | "failed" | "not_collected";
	containers: string | null;
	containersOkAt: string | null;
	zfsPoolsState: "ok" | "failed" | "not_collected";
	zfsPools: string | null;
	zfsPoolsOkAt: string | null;
};

export type NotifyServer = {
	id: string;
	name: string;
	notify: NotifyChoice;
	stale: boolean;
	/** 未受信なら null。 */
	snapshot: NotifySnapshot | null;
};

type Verdict = "bad" | "good" | "unknown";

/** 1 つの種類の観測。 */
type Observation = {
	/** 値の受信の時刻。 */
	at: string;
	seen: Map<string, { verdict: Verdict; detail?: string }>;
	/** 一覧に無い対象の扱い。一覧に無いだけでは直ったと言えなければ unknown。 */
	absent: "good" | "unknown";
};

export type Observations = Map<AlertKind, Observation>;

export const alertKey = (a: Pick<Alert, "serverId" | "kind" | "target">) =>
	JSON.stringify([a.serverId, a.kind, a.target]);

/** D1 の主キーに使うので、壊れたサロゲートと制御文字(NUL を含む)を、読み書きで変わらない文字にする。 */
function normalize(name: string): string {
	return name.replace(/[\p{Cc}\p{Cs}]/gu, "\ufffd");
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj =>
	typeof v === "object" && v !== null && !Array.isArray(v);

function parse(text: string | null): unknown {
	if (text === null) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** オブジェクトの配列。形が違えば null(分からない)。 */
function objects(v: unknown): Obj[] | null {
	return Array.isArray(v) && v.every(isObj) ? v : null;
}

function usage(total: unknown, used: unknown) {
	if (typeof total !== "number" || typeof used !== "number" || total <= 0) {
		return { verdict: "unknown" } as const;
	}
	const ratio = Math.min(used / total, 1);
	return {
		verdict:
			ratio >= USAGE_BAD ? "bad" : ratio < USAGE_GOOD ? "good" : "unknown",
		detail: `${Math.floor(ratio * 100)}%`,
	} as const;
}

/** 受信した値から、種類ごとの観測を作る。分からない種類は入れない。 */
export function observe(server: NotifyServer): Observations {
	const out: Observations = new Map();
	const snap = server.snapshot;
	if (snap === null) return out;
	if (server.notify !== "no_stale") {
		out.set("stale", {
			at: snap.receivedAt,
			seen: new Map([["", { verdict: server.stale ? "bad" : "good" }]]),
			absent: "unknown",
		});
	}
	// Stale の間は、ほかの値は古いので見ない。
	if (server.stale) return out;

	const errors = objects(parse(snap.errors));
	const truncated = (source: string) =>
		errors?.some((e) => e.source === source) ? "unknown" : "good";

	if (snap.systemdState === "ok" && snap.systemdOkAt !== null) {
		const s = parse(snap.systemd);
		const failed = isObj(s) ? objects(s.failed) : null;
		if (failed?.every((u) => typeof u.unit === "string")) {
			out.set("unit", {
				at: snap.systemdOkAt,
				seen: new Map(
					failed.map((u) => [normalize(u.unit as string), { verdict: "bad" }]),
				),
				absent: truncated("systemd"),
			});
		}
	}

	if (snap.containersState === "ok" && snap.containersOkAt !== null) {
		const c = parse(snap.containers);
		const items = isObj(c) ? objects(c.items) : null;
		if (
			items?.every(
				(i) => typeof i.name === "string" && typeof i.state === "string",
			)
		) {
			const seen: Observation["seen"] = new Map();
			for (const i of items) {
				seen.set(normalize(i.name as string), { verdict: health(i) });
			}
			// docker の失敗は詳細だけのもので、一覧からは落ちない。落ちるのは切り詰めたとき。
			out.set("container", {
				at: snap.containersOkAt,
				seen,
				absent: truncated("containers"),
			});
		}
	}

	if (snap.zfsPoolsState === "ok" && snap.zfsPoolsOkAt !== null) {
		const z = parse(snap.zfsPools);
		const items = isObj(z) ? objects(z.items) : null;
		if (
			items?.every(
				(p) => typeof p.name === "string" && typeof p.state === "string",
			)
		) {
			const isBad = (p: Obj) => poolVerdict(p.state as string) === "bad";
			out.set("pool", {
				at: snap.zfsPoolsOkAt,
				// 同じ名前が重なったら(正常な ZFS では起きない)、異常な方を採る。
				seen: new Map(
					[...items.filter((p) => !isBad(p)), ...items.filter(isBad)].map(
						(p) => [
							normalize(p.name as string),
							{
								verdict: poolVerdict(p.state as string),
								detail: knownBadState(p.state as string),
							},
						],
					),
				),
				// 壊れて読み込めなくなったプールも、一覧から消える。
				absent: "unknown",
			});
		}
	}

	const disks = objects(parse(snap.disks));
	if (disks?.every((d) => typeof d.mount === "string")) {
		const absent = truncated("disks");
		const of = (total: string, used: string) =>
			new Map(
				disks.map((d) => [
					normalize(d.mount as string),
					usage(d[total], d[used]),
				]),
			);
		out.set("disk", {
			at: snap.receivedAt,
			seen: of("total_bytes", "used_bytes"),
			absent,
		});
		out.set("inode", {
			at: snap.receivedAt,
			seen: of("inodes_total", "inodes_used"),
			absent,
		});
	}
	return out;
}

function health(i: Obj): Verdict {
	const state = i.state as string;
	const h = i.health as "starting" | "healthy" | "unhealthy" | null | undefined;
	if (isUnhealthy({ state, health: h ?? null })) return "bad";
	// 止めたコンテナの health は意味を持たない(shared/health.ts)。
	if (state !== "running") return "good";
	if (h === "starting") return "unknown";
	// 詳細を取れなかったなら不明。取れていて無いなら、healthcheck を外した。
	return h == null && i.incomplete === true ? "unknown" : "good";
}

export type Evaluation = {
	/** 評価した後の、すべての行。 */
	rows: Alert[];
	/** 変わったか、足した行。 */
	changed: Alert[];
	/** 消す行。 */
	removed: Alert[];
	/** 上限で追えなかった対象があるサーバー。 */
	overflowed: Set<string>;
	/** 今の観測の補足(使用率、プールの状態)。送られた文字をそのまま入れない。alertKey ごと。 */
	details: Map<string, string>;
};

const ms = (iso: string) => Date.parse(iso);

/** 1 つの観測で、行を進める。変わらなければ同じ値を返す。 */
function advance(row: Alert, verdict: Verdict, at: string): Alert {
	if (verdict === "bad") {
		if (!row.open) return { ...row, open: true, since: at, goodAt: null };
		return row.goodAt === null ? row : { ...row, goodAt: null };
	}
	if (!row.open) return row;
	// 分からない間は「続けて正常」に数えない。次に正常に見えたところから数え直す。
	if (verdict === "unknown") {
		return row.goodAt === null ? row : { ...row, goodAt: null };
	}
	if (row.goodAt === null) return { ...row, goodAt: at };
	const passed = ms(at) - ms(row.goodAt);
	if (passed <= 0 || (row.kind === "unit" && passed < UNIT_CLEAR_MS)) {
		return row;
	}
	return {
		...row,
		open: false,
		suppressed: row.suppressed + (row.told ? 0 : 1),
	};
}

/**
 * 前の行と今の観測から、次の行を決める。
 * first は、通知を始めた回。このときだけ、受信を見たことのないサーバーの Stale も対象にする。
 */
export function evaluate(
	servers: NotifyServer[],
	before: Alert[],
	now: Date,
	first: boolean,
): Evaluation {
	const out: Evaluation = {
		rows: [],
		changed: [],
		removed: [],
		overflowed: new Set(),
		details: new Map(),
	};
	const watched = new Map(
		servers.filter((s) => s.notify !== "off").map((s) => [s.id, s]),
	);

	for (const row of before) {
		const server = watched.get(row.serverId);
		if (!server || (row.kind === "stale" && server.notify === "no_stale")) {
			out.removed.push(row);
		}
	}

	for (const server of watched.values()) {
		const observations = observe(server);
		const known = new Set<string>();
		let count = 0;
		for (const row of before) {
			if (row.serverId !== server.id) continue;
			if (row.kind === "stale" && server.notify === "no_stale") continue;
			const key = alertKey(row);
			known.add(key);
			const o = observations.get(row.kind);
			// 観測が無い種類(Stale の間、取得失敗、未収集、壊れた値)も、分からない。
			const verdict =
				o?.seen.get(row.target)?.verdict ?? o?.absent ?? "unknown";
			const next = advance(row, verdict, o?.at ?? "");
			if (isDone(next, now)) {
				out.removed.push(row);
				continue;
			}
			if (next !== row) out.changed.push(next);
			out.rows.push(next);
			if (row.kind !== "stale") count++;
		}
		for (const [kind, o] of observations) {
			for (const [target, { verdict, detail }] of o.seen) {
				const base = { serverId: server.id, kind, target };
				const key = alertKey(base);
				if (detail !== undefined) out.details.set(key, detail);
				if (known.has(key)) continue;
				if (kind === "stale") {
					// 正常の行は「受信を見た」印。印の無い Stale は、有効に戻した直後などの古い値。
					if (verdict === "bad" && !first) continue;
				} else {
					if (verdict !== "bad") continue;
					if (count >= MAX_TARGETS) {
						out.overflowed.add(server.id);
						continue;
					}
					count++;
				}
				const row: Alert = {
					...base,
					open: verdict === "bad",
					since: o.at,
					goodAt: null,
					told: false,
					sentAt: null,
					suppressed: 0,
				};
				out.changed.push(row);
				out.rows.push(row);
			}
		}
	}
	return out;
}

const quiet = (row: Alert, now: Date) =>
	row.sentAt !== null && now.getTime() - ms(row.sentAt) < QUIET_MS;

/** もう覚えておかなくてよい行か。stale の行は「受信を見た」印なので残す。 */
function isDone(row: Alert, now: Date): boolean {
	return (
		row.kind !== "stale" &&
		!row.open &&
		!row.told &&
		row.suppressed === 0 &&
		!quiet(row, now)
	);
}

/** Stale を先にする。1 台の行を省くときに、隠れないように。 */
export const staleFirst = (rows: Alert[]) => [
	...rows.filter((r) => r.kind === "stale"),
	...rows.filter((r) => r.kind !== "stale"),
];

/** 個別に送るもの。正常に見え始めた発生は、解消を待つ間は送らない。 */
export function pendingOf(rows: Alert[], now: Date) {
	return {
		opened: staleFirst(rows).filter(
			(r) => r.open && !r.told && r.goodAt === null && !quiet(r, now),
		),
		closed: rows.filter((r) => !r.open && r.told),
	};
}
