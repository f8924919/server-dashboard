/** 通知の文面(docs/spec/notifications.md)。名前は信頼できない入力として扱う。 */
import type { Alert, AlertKind } from "../db/schema";

/** Discord の上限は 2000 文字。 */
export const MAX_CONTENT = 2000;
const MAX_NAME = 100;
const LINES_PER_SERVER = 5;

const LABELS: Record<AlertKind, string> = {
	stale: "Stale",
	unit: "失敗した unit",
	container: "コンテナの unhealthy",
	disk: "ディスク",
	inode: "inode",
	pool: "ZFS のプール",
};

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** 1 行に収め、向きを変える文字なども除いて、文字の途中で切らずに短くする。 */
function clean(text: string): string {
	const chars = [
		...text
			.replace(/\p{Cs}/gu, "\ufffd")
			.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
			.trim(),
	];
	return chars.length > MAX_NAME
		? `${chars.slice(0, MAX_NAME - 1).join("")}…`
		: chars.join("");
}

/** コードの書式。中ではリンク、メンション、ほかの書式が効かない。 */
const code = (text: string) => `\`${clean(text).replaceAll("`", "'") || "?"}\``;

/** 表示名。書式の記号を打ち消す。 */
export const serverName = (name: string) =>
	clean(name).replace(/[\\`*_~|<>@#[\]()]/g, "\\$&") || "?";

function span(ms: number): string {
	if (ms >= DAY) return `${Math.floor(ms / DAY)} 日`;
	if (ms >= HOUR) return `${Math.floor(ms / HOUR)} 時間`;
	return `${Math.max(1, Math.floor(ms / 60_000))} 分`;
}

const what = (a: Alert) =>
	a.kind === "stale" ? LABELS.stale : `${LABELS[a.kind]} ${code(a.target)}`;

function openedLine(a: Alert, detail: string | undefined, now: Date): string {
	const note =
		a.kind === "stale"
			? `最終受信から ${span(now.getTime() - Date.parse(a.since))}`
			: detail;
	return `▲ ${what(a)}${note ? `(${note})` : ""}`;
}

function closedLine(a: Alert): string {
	const end = a.goodAt ?? a.since;
	return `✓ 解消 ${what(a)}(${span(Date.parse(end) - Date.parse(a.since))})`;
}

const ongoingLine = (a: Alert, now: Date) =>
	`${what(a)}(${Math.floor((now.getTime() - Date.parse(a.since)) / DAY) + 1} 日目)`;

export type Group = {
	name: string;
	lines: string[];
	/** 追える数を超えた対象がある。 */
	more?: boolean;
};

/**
 * サーバーごとの行を limit 文字に収める。1 台は 5 行まで。
 * 1 台の行が多くてもほかの台を押し出さないよう、全部の台の 1 行目、2 行目…の順に入れる。
 */
export function fitGroups(groups: Group[], limit: number): string {
	const shown = groups.map(() => 0);
	const render = () => {
		const out: string[] = [];
		let servers = 0;
		let lines = 0;
		groups.forEach((g, i) => {
			const n = shown[i] ?? 0;
			const rest = g.lines.length - n;
			if (n === 0) {
				servers++;
				lines += rest;
				return;
			}
			const name = serverName(g.name);
			for (const line of g.lines.slice(0, n)) {
				// 表示名の「$」を置き換えの記号として読ませない。
				out.push(line.replace(/^(?:[▲✓] )?/, (mark) => `${mark}${name}: `));
			}
			if (rest > 0) out.push(`${name}: ほか ${rest} 件`);
			if (g.more) out.push(`${name}: ほかにも多数`);
		});
		if (servers > 0) out.push(`ほか ${servers} 台 ${lines} 件`);
		return out.join("\n");
	};
	for (let k = 1; k <= LINES_PER_SERVER; k++) {
		groups.forEach((g, i) => {
			if (g.lines.length < k || shown[i] !== k - 1) return;
			shown[i] = k;
			if (render().length > limit) shown[i] = k - 1;
		});
	}
	return render();
}

/** サーバーの順を保って、行をサーバーごとにまとめる。 */
function group(
	names: Map<string, string>,
	items: { serverId: string; line: string }[],
	overflowed: Set<string>,
): Group[] {
	const out: Group[] = [];
	for (const [id, name] of names) {
		const lines = items.filter((i) => i.serverId === id).map((i) => i.line);
		if (lines.length > 0) out.push({ name, lines, more: overflowed.has(id) });
	}
	return out;
}

export type Message = {
	content: string;
	/** content が拒まれたときに送る、対象の名前を含まない文面。 */
	fallback: string;
};

/** 名前のどれかが拒まれたときのための、件数だけの文面。 */
function countsOnly(head: string[], groups: Group[], limit: number): string {
	const body = fitGroups(
		groups.map((g) => ({ name: g.name, lines: [`${g.lines.length} 件`] })),
		limit,
	);
	return [
		...head,
		"送り先に拒まれたので、件数だけを送ります。詳しくは画面で見てください。",
		body,
	]
		.filter((s) => s !== "")
		.join("\n");
}

/** 個別の通知。送るものが無く、始めの知らせでもなければ null。 */
export function changesMessage(input: {
	greet: boolean;
	names: Map<string, string>;
	opened: Alert[];
	closed: Alert[];
	overflowed: Set<string>;
	detailOf: (a: Alert) => string | undefined;
	now: Date;
}): Message | null {
	const { greet, names, opened, closed, overflowed, detailOf, now } = input;
	const items = [
		...opened.map((a) => ({
			serverId: a.serverId,
			line: openedLine(a, detailOf(a), now),
		})),
		...closed.map((a) => ({ serverId: a.serverId, line: closedLine(a) })),
	];
	if (items.length === 0 && !greet) return null;
	const head = greet
		? [
				items.length > 0
					? "通知を始めました。今の異常:"
					: "通知を始めました。今の異常はありません。",
			]
		: [];
	const groups = group(names, items, overflowed);
	return {
		content: [...head, fitGroups(groups, MAX_CONTENT - 100)]
			.filter((s) => s !== "")
			.join("\n"),
		fallback: countsOnly(head, groups, MAX_CONTENT - 200),
	};
}

export type DigestServer = {
	id: string;
	name: string;
	reboot: boolean;
	security: number;
};

/** 「a、b」の形で limit 文字に収める。 */
function joinNames(items: string[], limit: number): string {
	let out = "";
	for (const [i, item] of items.entries()) {
		const next = out === "" ? item : `${out}、${item}`;
		if (next.length > limit) return `${out} ほか ${items.length - i} 台`.trim();
		out = next;
	}
	return out;
}

/** 1 日 1 回のまとめ。day は YYYY-MM-DD。載せるものが無ければ、月曜だけ「異常なし」、ほかの日は null。 */
export function digestMessage(input: {
	day: string;
	names: Map<string, string>;
	rows: Alert[];
	servers: DigestServer[];
	overflowed: Set<string>;
	now: Date;
}): Message | null {
	const { day, names, rows, servers, overflowed, now } = input;
	const ongoing = group(
		names,
		rows
			.filter((a) => a.open)
			.map((a) => ({ serverId: a.serverId, line: ongoingLine(a, now) })),
		overflowed,
	);
	const repeated = group(
		names,
		rows
			.filter((a) => a.suppressed > 0)
			.map((a) => ({
				serverId: a.serverId,
				line: `${what(a)}(${a.suppressed} 回)`,
			})),
		new Set(),
	);
	const reboot = servers.filter((s) => s.reboot);
	const security = servers.filter((s) => s.security > 0);

	const [, month, date] = day.split("-").map(Number);
	const title = `まとめ(${month}/${date})`;
	const tail: string[] = [];
	if (reboot.length > 0) {
		tail.push(
			`**要再起動**: ${joinNames(
				reboot.map((s) => serverName(s.name)),
				250,
			)}`,
		);
	}
	if (security.length > 0) {
		tail.push(
			`**セキュリティ更新**: ${joinNames(
				security.map((s) => `${serverName(s.name)} ${s.security} 件`),
				250,
			)}`,
		);
	}
	if (ongoing.length + repeated.length + tail.length === 0) {
		const monday = new Date(`${day}T00:00:00Z`).getUTCDay() === 1;
		if (!monday) return null;
		const content = `${title}: 異常なし`;
		return { content, fallback: content };
	}
	const parts = [title];
	if (ongoing.length > 0) {
		parts.push("**続いている異常**", fitGroups(ongoing, 850));
	}
	if (repeated.length > 0) {
		parts.push(
			"**繰り返したので個別に送らなかった異常**",
			fitGroups(repeated, 400),
		);
	}
	return {
		content: [...parts, ...tail].join("\n"),
		fallback: [
			countsOnly([title, "続いている異常:"], ongoing, 700),
			...(repeated.length > 0
				? [
						"繰り返したので個別に送らなかった異常:",
						fitGroups(
							repeated.map((g) => ({
								name: g.name,
								lines: [`${g.lines.length} 件`],
							})),
							400,
						),
					]
				: []),
			...tail,
		].join("\n"),
	};
}
