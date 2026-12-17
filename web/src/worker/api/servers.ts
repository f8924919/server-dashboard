import { and, asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type {
	CollectError,
	DiskUsage,
	ServerDetailResponse,
	ServerListResponse,
	ServerStatus,
	ServerSummary,
	SnapshotSummary,
} from "../../shared/api";
import { servers, snapshots } from "../db/schema";
import { NEXT_INTERVAL_SEC } from "../ingest/route";

/** 最終受信から送信間隔の 3 倍を超えたら Stale(docs/spec/requirements.md の R2)。 */
export const STALE_AFTER_SEC = NEXT_INTERVAL_SEC * 3;

export function statusOf(receivedAt: string | null, now: Date): ServerStatus {
	if (receivedAt === null) return "never";
	const elapsedMs = now.getTime() - Date.parse(receivedAt);
	return elapsedMs > STALE_AFTER_SEC * 1000 ? "stale" : "online";
}

const STATUS_ORDER: Record<ServerStatus, number> = {
	stale: 0,
	never: 1,
	online: 2,
};

/** ダッシュボードの並び: Stale、未受信、Online。同じ区分の中は表示名の順。 */
export function compareServers(a: ServerSummary, b: ServerSummary): number {
	return (
		STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
		a.display_name.localeCompare(b.display_name, "ja") ||
		a.id.localeCompare(b.id)
	);
}

function parseArray<T>(json: string): T[] {
	try {
		const v: unknown = JSON.parse(json);
		return Array.isArray(v) ? (v as T[]) : [];
	} catch {
		return [];
	}
}

function diskUsedMaxRatio(disks: DiskUsage[]): number | null {
	let max: number | null = null;
	for (const d of disks) {
		if (d.total_bytes <= 0) continue;
		const r = Math.min(d.used_bytes / d.total_bytes, 1);
		if (max === null || r > max) max = r;
	}
	return max;
}

type SnapshotRow = typeof snapshots.$inferSelect;

function toSnapshot(row: SnapshotRow) {
	const disks = parseArray<DiskUsage>(row.disks);
	const errors = parseArray<CollectError>(row.errors);
	const summary: SnapshotSummary = {
		received_at: row.receivedAt,
		collected_at: row.collectedAt,
		agent_version: row.agentVersion,
		hostname: row.hostname,
		os: row.os,
		kernel: row.kernel,
		arch: row.arch,
		uptime_sec: row.uptimeSec,
		reboot_required: row.rebootRequired,
		cpu_percent: row.cpuPercent,
		load: [row.load1, row.load5, row.load15],
		mem_total_bytes: row.memTotalBytes,
		mem_used_bytes: row.memUsedBytes,
		disk_used_max_ratio: diskUsedMaxRatio(disks),
		error_count: errors.length,
	};
	return { summary, disks, errors };
}

/** 有効なサーバーの一覧。無効化したサーバーは出さない(docs/spec/screens.md の ④)。 */
export async function listServers(
	d1: D1Database,
	now: Date,
): Promise<ServerListResponse> {
	const rows = await drizzle(d1)
		.select()
		.from(servers)
		.leftJoin(snapshots, eq(snapshots.serverId, servers.id))
		.where(eq(servers.enabled, true))
		.orderBy(asc(servers.displayName));

	const list: ServerSummary[] = rows.map(({ servers: s, snapshots: snap }) => ({
		id: s.id,
		display_name: s.displayName,
		status: statusOf(snap?.receivedAt ?? null, now),
		snapshot: snap ? toSnapshot(snap).summary : null,
	}));
	list.sort(compareServers);
	return {
		now: now.toISOString(),
		stale_after_sec: STALE_AFTER_SEC,
		servers: list,
	};
}

export async function getServer(
	d1: D1Database,
	id: string,
	now: Date,
): Promise<ServerDetailResponse | null> {
	const [row] = await drizzle(d1)
		.select()
		.from(servers)
		.leftJoin(snapshots, eq(snapshots.serverId, servers.id))
		.where(and(eq(servers.id, id), eq(servers.enabled, true)))
		.limit(1);
	if (!row) return null;

	const snap = row.snapshots ? toSnapshot(row.snapshots) : null;
	return {
		now: now.toISOString(),
		stale_after_sec: STALE_AFTER_SEC,
		server: {
			id: row.servers.id,
			display_name: row.servers.displayName,
			status: statusOf(row.snapshots?.receivedAt ?? null, now),
			snapshot: snap
				? { ...snap.summary, disks: snap.disks, errors: snap.errors }
				: null,
		},
	};
}
