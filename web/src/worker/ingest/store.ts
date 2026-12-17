import { lt } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { metrics, snapshots } from "../db/schema";
import type { IngestV1 } from "./schema";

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

/**
 * payload の packages を、snapshots の列にする。
 * - オブジェクト: ok。一覧を保存する。
 * - null(取得失敗): failed。一覧は NULL(既存の行では、呼び出し側が上書きしない)。
 * - 省略(未収集): not_collected。前回の一覧も消す(古い値を今の状態に見せない)。
 */
export function packagesColumns(
	packages: IngestV1["packages"],
	received: string,
): {
	packagesState: "ok" | "failed" | "not_collected";
	packages: string | null;
	packagesOkAt: string | null;
} {
	if (packages === undefined) {
		return {
			packagesState: "not_collected",
			packages: null,
			packagesOkAt: null,
		};
	}
	if (packages === null) {
		return { packagesState: "failed", packages: null, packagesOkAt: null };
	}
	return {
		packagesState: "ok",
		packages: JSON.stringify(packages),
		packagesOkAt: received,
	};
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
		...packagesColumns(payload.packages, received),
	};
	const { serverId: _key, packages, packagesOkAt, ...rest } = row;
	// 取得失敗のときは、前回の一覧とその時刻を残す(docs/spec/ingest-api.md)。
	const update =
		payload.packages === null ? rest : { ...rest, packages, packagesOkAt };

	await db.batch([
		db
			.insert(snapshots)
			.values(row)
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
