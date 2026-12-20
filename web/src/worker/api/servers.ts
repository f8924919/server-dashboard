import { and, asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type {
	CollectError,
	ContainerItem,
	ContainersDetail,
	DiskUsage,
	PackagesDetail,
	PackageUpdate,
	ServerDetailResponse,
	ServerListResponse,
	ServerStatus,
	ServerSummary,
	SnapshotSummary,
	SystemdDetail,
} from "../../shared/api";
import { agentUpdate, loadAgentRelease, toInfo } from "../agentRelease";
import {
	imageChecks,
	manifestPlatforms,
	servers,
	snapshots,
} from "../db/schema";
import { NEXT_INTERVAL_SEC } from "../ingest/route";
import {
	containers as containersSchema,
	packages as packagesSchema,
	systemd as systemdSchema,
} from "../ingest/schema";
import { checkKey, judge, type Lookups, manifestKey } from "../registry/judge";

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

/**
 * 更新の区分: セキュリティ更新あり 0、更新あり 1、その他 2。failed は前回の値で決める。
 * Stale と未受信は、それぞれが 1 つの区分なので、中は表示名の順(区分を分けない)。
 */
function updatesRank(s: ServerSummary): number {
	if (s.status !== "online") return 2;
	const d = s.snapshot?.packages.data;
	if (d && d.security_count > 0) return 0;
	if (d && d.count > 0) return 1;
	return (s.snapshot?.containers.data?.updates ?? 0) > 0 ? 1 : 2;
}

/**
 * ダッシュボードの並び(docs/spec/screens.md): Stale、未受信、セキュリティ更新あり、更新あり、その他。
 * 同じ区分の中は表示名の順。
 */
export function compareServers(a: ServerSummary, b: ServerSummary): number {
	return (
		STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
		updatesRank(a) - updatesRank(b) ||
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

export type SnapshotRow = typeof snapshots.$inferSelect;

export const SECURITY_ORDER = (s: boolean | null) =>
	s === true ? 0 : s === null ? 1 : 2;

/** 詳細の並び: セキュリティ(true、不明、false)、名前の順。 */
export function comparePackages(a: PackageUpdate, b: PackageUpdate): number {
	return (
		SECURITY_ORDER(a.security) - SECURITY_ORDER(b.security) ||
		(a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
	);
}

export const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** 詳細の並び: Compose のプロジェクト(Compose 外は最後)、サービス、コンテナ名の順。 */
export function compareContainers(a: ContainerItem, b: ContainerItem): number {
	if (a.compose_project === null || b.compose_project === null) {
		if (a.compose_project !== b.compose_project) {
			return a.compose_project === null ? 1 : -1;
		}
	} else if (a.compose_project !== b.compose_project) {
		return byText(a.compose_project, b.compose_project);
	}
	return (
		byText(a.compose_service ?? "", b.compose_service ?? "") ||
		byText(a.name, b.name)
	);
}

/** 保存したコンテナの JSON を読む。壊れていれば failed として扱う(readPackages と同じ)。 */
export function readContainers(
	row: SnapshotRow,
	lookups: Lookups,
	now: Date,
): ContainersDetail {
	if (row.containersState === "not_collected") {
		return { state: "not_collected", data: null };
	}
	if (row.containers === null || row.containersOkAt === null) {
		return { state: "failed", data: null };
	}
	let parsed: ReturnType<typeof containersSchema.safeParse>;
	try {
		parsed = containersSchema.safeParse(JSON.parse(row.containers));
	} catch {
		return { state: "failed", data: null };
	}
	if (!parsed.success) return { state: "failed", data: null };
	const c = parsed.data;
	const items: ContainerItem[] = c.items
		.map((i) => ({
			...i,
			// 古いエージェントの行には無い(docs/spec/ingest-api.md)。
			health: i.health ?? null,
			restart_count: i.restart_count ?? null,
			update: judge(i, row.arch, lookups, now),
		}))
		.sort(compareContainers);
	return {
		state: row.containersState === "ok" ? "ok" : "failed",
		data: {
			runtime: c.runtime,
			supported: c.supported,
			received_at: row.containersOkAt,
			count: items.length,
			running: items.filter((i) => i.state === "running").length,
			updates: items.filter((i) => i.update.status === "available").length,
			unhealthy: items.filter((i) => i.health === "unhealthy").length,
			items,
		},
	};
}

/** 保存した systemd の JSON を読む。壊れていれば failed として扱う(readPackages と同じ)。 */
export function readSystemd(row: SnapshotRow): SystemdDetail {
	if (row.systemdState === "not_collected") {
		return { state: "not_collected", data: null };
	}
	if (row.systemd === null || row.systemdOkAt === null) {
		return { state: "failed", data: null };
	}
	let parsed: ReturnType<typeof systemdSchema.safeParse>;
	try {
		parsed = systemdSchema.safeParse(JSON.parse(row.systemd));
	} catch {
		return { state: "failed", data: null };
	}
	if (!parsed.success) return { state: "failed", data: null };
	const failed = [...parsed.data.failed].sort((a, b) => byText(a.unit, b.unit));
	return {
		state: row.systemdState === "ok" ? "ok" : "failed",
		data: {
			received_at: row.systemdOkAt,
			failed_count: failed.length,
			failed,
		},
	};
}

/**
 * 保存した JSON を読む。書くときに検証済みだが、読むときにも形を確かめる。
 * 壊れていれば failed として扱い、API 全体を失敗させない。
 */
export function readPackages(row: SnapshotRow): PackagesDetail {
	if (row.packagesState === "not_collected") {
		return { state: "not_collected", data: null };
	}
	if (row.packages === null || row.packagesOkAt === null) {
		return { state: "failed", data: null };
	}
	let parsed: ReturnType<typeof packagesSchema.safeParse>;
	try {
		parsed = packagesSchema.safeParse(JSON.parse(row.packages));
	} catch {
		return { state: "failed", data: null };
	}
	if (!parsed.success) return { state: "failed", data: null };
	const p = parsed.data;
	const upgradable = [...p.upgradable].sort(comparePackages);
	return {
		state: row.packagesState === "ok" ? "ok" : "failed",
		data: {
			manager: p.manager,
			checked_at: p.checked_at,
			received_at: row.packagesOkAt,
			count: upgradable.length,
			security_count: upgradable.filter((u) => u.security === true).length,
			upgradable,
		},
	};
}

/** 判定に使う表を読む。どちらも Cron が、使われている参照だけに保つ。 */
export async function loadLookups(d1: D1Database): Promise<Lookups> {
	const db = drizzle(d1);
	const [checks, manifests] = await Promise.all([
		db.select().from(imageChecks),
		db.select().from(manifestPlatforms),
	]);
	return {
		checks: new Map(checks.map((c) => [checkKey(c.ref, c.arch), c])),
		manifests: new Map(
			manifests.map((m) => [manifestKey(m.repo, m.digest, m.arch), m]),
		),
	};
}

function toSnapshot(
	row: SnapshotRow,
	lookups: Lookups,
	now: Date,
	latestAgent: string | null,
) {
	const disks = parseArray<DiskUsage>(row.disks);
	const errors = parseArray<CollectError>(row.errors);
	const packages = readPackages(row);
	const containers = readContainers(row, lookups, now);
	const systemd = readSystemd(row);
	const summary: Omit<SnapshotSummary, "packages" | "containers" | "systemd"> =
		{
			received_at: row.receivedAt,
			collected_at: row.collectedAt,
			agent_version: row.agentVersion,
			agent_update: agentUpdate(row.agentVersion, latestAgent),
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
	const packagesSummary: SnapshotSummary["packages"] = {
		state: packages.state,
		data: packages.data && {
			manager: packages.data.manager,
			checked_at: packages.data.checked_at,
			received_at: packages.data.received_at,
			count: packages.data.count,
			security_count: packages.data.security_count,
		},
	};
	const containersSummary: SnapshotSummary["containers"] = {
		state: containers.state,
		data: containers.data && {
			runtime: containers.data.runtime,
			supported: containers.data.supported,
			received_at: containers.data.received_at,
			count: containers.data.count,
			running: containers.data.running,
			updates: containers.data.updates,
			unhealthy: containers.data.unhealthy,
		},
	};
	const systemdSummary: SnapshotSummary["systemd"] = {
		state: systemd.state,
		data: systemd.data && {
			received_at: systemd.data.received_at,
			failed_count: systemd.data.failed_count,
		},
	};
	return {
		summary: {
			...summary,
			packages: packagesSummary,
			containers: containersSummary,
			systemd: systemdSummary,
		},
		detail: { ...summary, disks, errors, packages, containers, systemd },
	};
}

/** 有効なサーバーと最新の受信、判定に使う表。 */
export async function loadEnabled(d1: D1Database) {
	const [rows, lookups] = await Promise.all([
		drizzle(d1)
			.select()
			.from(servers)
			.leftJoin(snapshots, eq(snapshots.serverId, servers.id))
			.where(eq(servers.enabled, true))
			.orderBy(asc(servers.displayName)),
		loadLookups(d1),
	]);
	return { rows, lookups };
}

/** 有効なサーバーの一覧。無効化したサーバーは出さない(docs/spec/screens.md の ④)。 */
export async function listServers(
	d1: D1Database,
	now: Date,
): Promise<ServerListResponse> {
	const [{ rows, lookups }, release] = await Promise.all([
		loadEnabled(d1),
		loadAgentRelease(d1),
	]);
	const latest = release?.version ?? null;

	const list: ServerSummary[] = rows.map(({ servers: s, snapshots: snap }) => ({
		id: s.id,
		display_name: s.displayName,
		status: statusOf(snap?.receivedAt ?? null, now),
		snapshot: snap ? toSnapshot(snap, lookups, now, latest).summary : null,
	}));
	list.sort(compareServers);
	return {
		now: now.toISOString(),
		stale_after_sec: STALE_AFTER_SEC,
		agent_release: toInfo(release, now),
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

	const release = await loadAgentRelease(d1);
	const snap = row.snapshots
		? toSnapshot(
				row.snapshots,
				await loadLookups(d1),
				now,
				release?.version ?? null,
			)
		: null;
	return {
		now: now.toISOString(),
		stale_after_sec: STALE_AFTER_SEC,
		agent_release: toInfo(release, now),
		server: {
			id: row.servers.id,
			display_name: row.servers.displayName,
			status: statusOf(row.snapshots?.receivedAt ?? null, now),
			snapshot: snap ? snap.detail : null,
		},
	};
}
