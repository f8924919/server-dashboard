import { eq, lt } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { metrics, snapshots } from "../db/schema";
import { carryDigests, needsCarry } from "./carry";
import { type StoredNetwork, withRates } from "./rates";
import { type IngestV1, storedNetwork } from "./schema";

export const METRICS_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function diskUsedMaxRatio(
	disks: IngestV1["resources"]["disks"],
): number | null {
	let max: number | null = null;
	for (const d of disks) {
		if (d.total_bytes <= 0) continue;
		const ratio = Math.min(d.used_bytes / d.total_bytes, 1);
		if (max === null || ratio > max) max = ratio;
	}
	return max;
}

type SectionState = "ok" | "failed" | "not_collected";

/**
 * payload の packages、containers、systemd、logins、network、listeners、zfs_pools(省略、null、オブジェクトの 3 通り)を、列の値にする。
 * - オブジェクト: ok。値を保存する。
 * - null(取得失敗): failed。値は NULL(既存の行では、呼び出し側が上書きしない)。
 * - 省略(未収集): not_collected。前回の値も消す(古い値を今の状態に見せない)。
 */
export function sectionColumns(
	value: unknown,
	received: string,
): { state: SectionState; json: string | null; okAt: string | null } {
	if (value === undefined) {
		return { state: "not_collected", json: null, okAt: null };
	}
	if (value === null) return { state: "failed", json: null, okAt: null };
	return { state: "ok", json: JSON.stringify(value), okAt: received };
}

/** 前回集められた network。無いか、壊れていれば null(平均を計算しない)。 */
async function previousNetwork(
	d1: D1Database,
	serverId: string,
): Promise<{ network: StoredNetwork; receivedAt: Date } | null> {
	const [row] = await drizzle(d1)
		.select({ network: snapshots.network, okAt: snapshots.networkOkAt })
		.from(snapshots)
		.where(eq(snapshots.serverId, serverId));
	if (!row?.network || !row.okAt) return null;
	try {
		const parsed = storedNetwork.safeParse(JSON.parse(row.network));
		return parsed.success
			? { network: parsed.data, receivedAt: new Date(row.okAt) }
			: null;
	} catch {
		return null;
	}
}

/** 前回集められた containers の JSON。無ければ null。 */
async function previousContainers(
	d1: D1Database,
	serverId: string,
): Promise<string | null> {
	const [row] = await drizzle(d1)
		.select({ containers: snapshots.containers })
		.from(snapshots)
		.where(eq(snapshots.serverId, serverId));
	return row?.containers ?? null;
}

/** 記録先の serverId は、認証で決まった行のものだけを渡す(payload からは決めない)。 */
export async function storeIngest(
	d1: D1Database,
	serverId: string,
	payload: IngestV1,
	receivedAt: Date,
) {
	const db = drizzle(d1);
	const received = receivedAt.toISOString();
	const { host, resources } = payload;
	const row = {
		serverId,
		receivedAt: received,
		collectedAt: payload.collected_at,
		schemaVersion: payload.schema_version,
		agentVersion: payload.agent_version,
		hostname: host.hostname,
		os: host.os,
		kernel: host.kernel,
		arch: host.arch,
		uptimeSec: host.uptime_sec,
		rebootRequired: host.reboot_required,
		cpuPercent: resources.cpu_percent,
		load1: resources.load[0],
		load5: resources.load[1],
		load15: resources.load[2],
		memTotalBytes: resources.mem_total_bytes,
		memUsedBytes: resources.mem_used_bytes,
		disks: JSON.stringify(resources.disks),
		errors: JSON.stringify(payload.errors ?? []),
		swapTotalBytes: resources.swap_total_bytes ?? null,
		swapUsedBytes: resources.swap_used_bytes ?? null,
		clockSynced: host.clock_synced ?? null,
		autoUpdates: host.auto_updates ? JSON.stringify(host.auto_updates) : null,
	};
	const pk = sectionColumns(payload.packages, received);
	const ct = sectionColumns(
		needsCarry(payload.containers)
			? carryDigests(payload.containers, await previousContainers(d1, serverId))
			: payload.containers,
		received,
	);
	const sd = sectionColumns(payload.systemd, received);
	const lg = sectionColumns(payload.logins, received);
	const nw = sectionColumns(
		payload.network &&
			withRates(
				await previousNetwork(d1, serverId),
				payload.network,
				host.uptime_sec,
				receivedAt,
			),
		received,
	);
	const ls = sectionColumns(payload.listeners, received);
	const zp = sectionColumns(payload.zfs_pools, received);
	const values = {
		...row,
		packagesState: pk.state,
		packages: pk.json,
		packagesOkAt: pk.okAt,
		containersState: ct.state,
		containers: ct.json,
		containersOkAt: ct.okAt,
		systemdState: sd.state,
		systemd: sd.json,
		systemdOkAt: sd.okAt,
		loginsState: lg.state,
		logins: lg.json,
		loginsOkAt: lg.okAt,
		networkState: nw.state,
		network: nw.json,
		networkOkAt: nw.okAt,
		listenersState: ls.state,
		listeners: ls.json,
		listenersOkAt: ls.okAt,
		zfsPoolsState: zp.state,
		zfsPools: zp.json,
		zfsPoolsOkAt: zp.okAt,
	};
	// 取得失敗のときは、前回の値とその時刻を残す(docs/spec/ingest-api.md)。
	const { serverId: _key, ...update } = {
		...row,
		packagesState: pk.state,
		containersState: ct.state,
		systemdState: sd.state,
		loginsState: lg.state,
		networkState: nw.state,
		listenersState: ls.state,
		zfsPoolsState: zp.state,
		...(pk.state === "failed"
			? {}
			: { packages: pk.json, packagesOkAt: pk.okAt }),
		...(ct.state === "failed"
			? {}
			: { containers: ct.json, containersOkAt: ct.okAt }),
		...(sd.state === "failed"
			? {}
			: { systemd: sd.json, systemdOkAt: sd.okAt }),
		...(lg.state === "failed" ? {} : { logins: lg.json, loginsOkAt: lg.okAt }),
		...(nw.state === "failed"
			? {}
			: { network: nw.json, networkOkAt: nw.okAt }),
		...(ls.state === "failed"
			? {}
			: { listeners: ls.json, listenersOkAt: ls.okAt }),
		...(zp.state === "failed"
			? {}
			: { zfsPools: zp.json, zfsPoolsOkAt: zp.okAt }),
	};

	await db.batch([
		db
			.insert(snapshots)
			.values(values)
			.onConflictDoUpdate({ target: snapshots.serverId, set: update }),
		db.insert(metrics).values({
			serverId,
			receivedAt: received,
			cpuPercent: resources.cpu_percent,
			memUsedBytes: resources.mem_used_bytes,
			memTotalBytes: resources.mem_total_bytes,
			diskUsedMaxRatio: diskUsedMaxRatio(resources.disks),
		}),
	]);
}

/** 7 日より古い metrics を消す。境界ちょうどの行は残す。 */
export async function pruneMetrics(d1: D1Database, now: Date) {
	const cutoff = new Date(now.getTime() - METRICS_RETENTION_MS).toISOString();
	await drizzle(d1).delete(metrics).where(lt(metrics.receivedAt, cutoff));
}
