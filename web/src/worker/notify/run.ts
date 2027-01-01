/**
 * 通知の Cron の処理(docs/spec/notifications.md)。
 *
 * 送る前に、次の状態と「送ろうとした」ことを D1 に書く。書けなければ送らないので、
 * D1 の書き込みの上限に達しても、同じ通知を送り続けない。伝えた状態は、送れてから書く。
 */
import { asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { statusOf } from "../api/servers";
import { summarizePackages } from "../api/summary";
import {
	type Alert,
	alerts,
	type NotifyState,
	notifyState,
	servers,
	snapshots,
} from "../db/schema";
import type { Fetcher } from "../registry/client";
import { fingerprint, readWebhook, type SendResult, send } from "./discord";
import {
	changesMessage,
	type DigestServer,
	digestMessage,
	type Message,
} from "./message";
import {
	alertKey,
	evaluate,
	type NotifyServer,
	pendingOf,
	staleFirst,
} from "./rules";

const HOUR = 60 * 60 * 1000;
/** 結果を書けない送信がこの回数続いたら、次の送信までの間隔を広げる。 */
const MAX_UNCONFIRMED = 3;

/** まとめの日。日本時間 8 時(UTC 23 時)で区切り、日本時間の日付で表す。 */
export const digestDay = (now: Date) =>
	new Date(now.getTime() + HOUR).toISOString().slice(0, 10);

const after = (now: Date, ms: number) =>
	new Date(now.getTime() + ms).toISOString();

const snapshotColumns = {
	receivedAt: snapshots.receivedAt,
	rebootRequired: snapshots.rebootRequired,
	disks: snapshots.disks,
	errors: snapshots.errors,
	systemdState: snapshots.systemdState,
	systemd: snapshots.systemd,
	systemdOkAt: snapshots.systemdOkAt,
	containersState: snapshots.containersState,
	containers: snapshots.containers,
	containersOkAt: snapshots.containersOkAt,
	zfsPoolsState: snapshots.zfsPoolsState,
	zfsPools: snapshots.zfsPools,
	zfsPoolsOkAt: snapshots.zfsPoolsOkAt,
};

async function loadServers(d1: D1Database, now: Date) {
	const rows = await drizzle(d1)
		.select({
			id: servers.id,
			name: servers.displayName,
			notify: servers.notify,
			snapshot: snapshotColumns,
		})
		.from(servers)
		.leftJoin(snapshots, eq(snapshots.serverId, servers.id))
		.where(eq(servers.enabled, true))
		.orderBy(asc(servers.displayName), asc(servers.id));
	return rows.map((r) => ({
		...r,
		stale: statusOf(r.snapshot?.receivedAt ?? null, now) === "stale",
	})) satisfies NotifyServer[];
}

/** まとめに載せる、要再起動とセキュリティ更新。Stale のサーバーの値は古いので載せない。 */
async function loadDigestServers(
	d1: D1Database,
	watched: Awaited<ReturnType<typeof loadServers>>,
): Promise<DigestServer[]> {
	const packages = await drizzle(d1)
		.select({
			serverId: snapshots.serverId,
			packagesState: snapshots.packagesState,
			packages: snapshots.packages,
			packagesOkAt: snapshots.packagesOkAt,
		})
		.from(snapshots);
	const byId = new Map(packages.map((p) => [p.serverId, p]));
	return watched
		.filter((s) => !s.stale && s.snapshot !== null)
		.map((s) => {
			const p = byId.get(s.id);
			return {
				id: s.id,
				name: s.name,
				reboot: s.snapshot?.rebootRequired === true,
				security: p ? (summarizePackages(p).data?.security_count ?? 0) : 0,
			};
		});
}

const compact = (a: Alert) => ({
	s: a.serverId,
	k: a.kind,
	t: a.target,
	o: a.open ? 1 : 0,
	since: a.since,
	good: a.goodAt,
	told: a.told ? 1 : 0,
	sent: a.sentAt,
	n: a.suppressed,
});

/** 行ごとではなく 1 文で書く(D1 の 1 回の起動あたりのクエリの数を抑える)。 */
function upsertAlerts(d1: D1Database, rows: Alert[]): D1PreparedStatement[] {
	if (rows.length === 0) return [];
	return [
		d1
			.prepare(
				`INSERT INTO alerts (server_id, kind, target, open, since, good_at, told, sent_at, suppressed)
				 SELECT value ->> 's', value ->> 'k', value ->> 't', value ->> 'o', value ->> 'since',
				        value ->> 'good', value ->> 'told', value ->> 'sent', value ->> 'n'
				 FROM json_each(?1) WHERE true
				 ON CONFLICT (server_id, kind, target) DO UPDATE SET
				   open = excluded.open, since = excluded.since, good_at = excluded.good_at,
				   told = excluded.told, sent_at = excluded.sent_at, suppressed = excluded.suppressed`,
			)
			.bind(JSON.stringify(rows.map(compact))),
	];
}

function deleteAlerts(d1: D1Database, rows: Alert[]): D1PreparedStatement[] {
	if (rows.length === 0) return [];
	return [
		d1
			.prepare(
				`DELETE FROM alerts WHERE (server_id, kind, target) IN
				 (SELECT value ->> 's', value ->> 'k', value ->> 't' FROM json_each(?1))`,
			)
			.bind(JSON.stringify(rows.map(compact))),
	];
}

function writeState(d1: D1Database, s: NotifyState): D1PreparedStatement {
	return d1
		.prepare(
			`INSERT OR REPLACE INTO notify_state
			 (id, started_at, last_run_at, last_sent_at, digest_date, error, unconfirmed, next_send_at, webhook, blocked)
			 VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.bind(
			s.startedAt,
			s.lastRunAt,
			s.lastSentAt,
			s.digestDate,
			s.error,
			s.unconfirmed,
			s.nextSendAt,
			s.webhook,
			s.blocked ? 1 : 0,
		);
}

/** 送ろうとする前の状態。結果を書けなかったときに、次の回が分かるようにする。 */
function claim(s: NotifyState, now: Date): NotifyState {
	const unconfirmed = s.unconfirmed + 1;
	return {
		...s,
		unconfirmed,
		nextSendAt: unconfirmed >= MAX_UNCONFIRMED ? after(now, HOUR) : null,
	};
}

/** 送った結果を状態に入れる。 */
function settle(s: NotifyState, r: SendResult, now: Date): NotifyState {
	switch (r.kind) {
		case "sent":
			return {
				...s,
				lastSentAt: now.toISOString(),
				error: null,
				unconfirmed: 0,
				nextSendAt: null,
				blocked: false,
			};
		case "unknown":
			return { ...s, error: r.error };
		case "failed":
			return {
				...s,
				error: r.error,
				unconfirmed: 0,
				nextSendAt:
					// 件数だけの文面も拒まれた。すぐに直るものではない。
					r.error === "rejected"
						? after(now, HOUR)
						: r.retryAfterSec
							? after(now, r.retryAfterSec * 1000)
							: null,
				blocked: r.blocked === true,
			};
	}
}

export async function runNotify(
	d1: D1Database,
	fetcher: Fetcher,
	now: Date,
	rawWebhook: string | undefined,
): Promise<void> {
	const webhook = readWebhook(rawWebhook);
	if (webhook.kind === "none") {
		// 次に設定したときに、始めからになるようにする。
		await d1.batch([
			d1.prepare("DELETE FROM alerts"),
			d1.prepare("DELETE FROM notify_state"),
		]);
		return;
	}
	if (webhook.kind === "invalid") {
		console.warn("DISCORD_WEBHOOK_URL の形が不正なので、通知しない");
		return;
	}
	const { url } = webhook;
	const mark = await fingerprint(url);

	const db = drizzle(d1);
	const [list, known, [stored]] = await Promise.all([
		loadServers(d1, now),
		db.select().from(alerts),
		db.select().from(notifyState),
	]);
	const at = now.toISOString();
	const day = digestDay(now);
	const start: NotifyState = {
		id: 1,
		startedAt: at,
		lastRunAt: at,
		lastSentAt: null,
		// 始めた日のまとめは送らない。最初の 1 通に、今の異常を載せるため。
		digestDate: day,
		error: null,
		unconfirmed: 0,
		nextSendAt: null,
		webhook: mark,
		blocked: false,
	};
	// 送り先が変わったら、まだ何も伝えていないので、始めの知らせからやり直す。
	const moved = stored !== undefined && stored.webhook !== mark;
	let state: NotifyState =
		stored && !moved ? { ...stored, lastRunAt: at } : start;
	const before = moved
		? known.map((a) => ({ ...a, told: false, sentAt: null }))
		: known;
	const watched = list.filter((s) => s.notify !== "off");
	const names = new Map(watched.map((s) => [s.id, s.name]));
	const result = evaluate(list, before, now, stored === undefined);
	let rows = result.rows;

	const canSend =
		!state.blocked &&
		(state.nextSendAt === null ||
			Date.parse(state.nextSendAt) <= now.getTime());
	const { opened, closed } = pendingOf(rows, now);
	const changes = canSend
		? changesMessage({
				greet: state.lastSentAt === null,
				names,
				opened,
				closed,
				overflowed: result.overflowed,
				detailOf: (a) => result.details.get(alertKey(a)),
				now,
			})
		: null;

	if (changes) state = claim(state, now);
	await d1.batch([
		...upsertAlerts(d1, moved ? rows : result.changed),
		...deleteAlerts(d1, result.removed),
		writeState(d1, state),
	]);
	if (!canSend) return;

	if (changes) {
		const r = await deliver(fetcher, url, changes);
		state = settle(state, r, now);
		if (r.kind !== "sent") {
			console.warn(`通知を送れなかった: ${r.error}`);
			await writeState(d1, state).run();
			return;
		}
		const told = new Map<string, Alert>();
		for (const a of opened) {
			told.set(alertKey(a), { ...a, told: true, sentAt: at });
		}
		for (const a of closed) told.set(alertKey(a), { ...a, told: false });
		await d1.batch([
			...upsertAlerts(d1, [...told.values()]),
			writeState(d1, state),
		]);
		console.log(`通知: 発生 ${opened.length} 件、解消 ${closed.length} 件`);
		rows = rows.map((a) => told.get(alertKey(a)) ?? a);
	}

	if (state.digestDate === day) return;
	const digest = digestMessage({
		day,
		names,
		rows: staleFirst(rows),
		servers: await loadDigestServers(d1, watched),
		overflowed: result.overflowed,
		now,
	});
	if (!digest) {
		await writeState(d1, { ...state, digestDate: day }).run();
		return;
	}
	state = claim(state, now);
	await writeState(d1, state).run();
	const r = await deliver(fetcher, url, digest);
	state = settle(state, r, now);
	if (r.kind !== "sent") {
		console.warn(`まとめを送れなかった: ${r.error}`);
		await writeState(d1, state).run();
		return;
	}
	await d1.batch([
		...upsertAlerts(
			d1,
			rows
				.filter((a) => a.suppressed > 0)
				.map((a) => ({ ...a, suppressed: 0 })),
		),
		writeState(d1, { ...state, digestDate: day }),
	]);
	console.log("通知: まとめを送った");
}

/** 送る。本文が拒まれたら、対象の名前を含まない文面で 1 回だけ送り直す。 */
async function deliver(
	fetcher: Fetcher,
	url: string,
	message: Message,
): Promise<SendResult> {
	const r = await send(fetcher, url, message.content);
	return r.kind === "failed" && r.error === "rejected"
		? send(fetcher, url, message.fallback)
		: r;
}
