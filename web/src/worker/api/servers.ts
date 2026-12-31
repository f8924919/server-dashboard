import { and, asc, eq, getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type {
	AutoUpdates,
	CollectError,
	ContainerItem,
	ContainersDetail,
	DiskUsage,
	ListenerItem,
	ListenersDetail,
	LoginsDetail,
	NetworkDetail,
	PackagesDetail,
	PackageUpdate,
	ServerDetailResponse,
	ServerListResponse,
	ServerStatus,
	ServerSummary,
	SnapshotSummary,
	SystemdDetail,
	ZfsPoolsDetail,
} from "../../shared/api";
import { isUnhealthy } from "../../shared/health";
import { isLocalOnly } from "../../shared/listeners";
import { hasUpdate } from "../../shared/updates";
import { poolVerdict } from "../../shared/zfs";
import { agentUpdate, loadAgentRelease, toInfo } from "../agentRelease";
import {
	imageChecks,
	imageTags,
	manifestPlatforms,
	servers,
	snapshots,
} from "../db/schema";
import { NEXT_INTERVAL_SEC } from "../ingest/route";
import {
	autoUpdates as autoUpdatesSchema,
	containers as containersSchema,
	listeners as listenersSchema,
	logins as loginsSchema,
	packages as packagesSchema,
	storedNetwork as storedNetworkSchema,
	systemd as systemdSchema,
	zfsPools as zfsPoolsSchema,
} from "../ingest/schema";
import { checkKey, judge, type Lookups, manifestKey } from "../registry/judge";
import {
	summarizeContainers,
	summarizePackages,
	summarizeSystemd,
	summarizeZfsPools,
} from "./summary";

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

export function parseArray<T>(json: string): T[] {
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

/** inode を最も使っているマウントの使用率。総数が無いものは除く。 */
function inodeUsedMaxRatio(disks: DiskUsage[]): number | null {
	let max: number | null = null;
	for (const d of disks) {
		if (!d.inodes_total || d.inodes_used == null) continue;
		const r = Math.min(d.inodes_used / d.inodes_total, 1);
		if (max === null || r > max) max = r;
	}
	return max;
}

export type FullSnapshotRow = typeof snapshots.$inferSelect;

/** 一覧と更新一覧で読む列。使わない logins、network、listeners の JSON は読まない。 */
const {
	logins: _logins,
	loginsOkAt: _loginsOkAt,
	loginsState: _loginsState,
	network: _network,
	networkOkAt: _networkOkAt,
	networkState: _networkState,
	listeners: _listeners,
	listenersOkAt: _listenersOkAt,
	listenersState: _listenersState,
	...listColumns
} = getTableColumns(snapshots);

export type SnapshotRow = Pick<FullSnapshotRow, keyof typeof listColumns>;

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
			incomplete: i.incomplete ?? false,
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
			updates: items.filter((i) => hasUpdate(i.update)).length,
			unhealthy: items.filter(isUnhealthy).length,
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

type Section = "ok" | "failed" | "not_collected";

/** 保存した JSON を schema で読む。壊れていれば null。 */
function parseStored<T>(
	schema: { safeParse(v: unknown): { success: boolean; data?: T } },
	json: string | null,
): T | null {
	if (json === null) return null;
	try {
		const parsed = schema.safeParse(JSON.parse(json));
		return parsed.success ? (parsed.data ?? null) : null;
	} catch {
		return null;
	}
}

/** 項目の状態と、読めた値と受信の時刻。考え方は readPackages と同じ。 */
function readSection<T>(
	state: Section,
	value: T | null,
	okAt: string | null,
): { state: Section; data: (T & { received_at: string }) | null } {
	if (state === "not_collected") return { state, data: null };
	if (value === null || okAt === null) return { state: "failed", data: null };
	return { state, data: { ...value, received_at: okAt } };
}

export function readLogins(row: FullSnapshotRow): LoginsDetail {
	return readSection(
		row.loginsState,
		parseStored(loginsSchema, row.logins),
		row.loginsOkAt,
	);
}

export function readNetwork(row: FullSnapshotRow): NetworkDetail {
	const stored = parseStored(storedNetworkSchema, row.network);
	return readSection(
		row.networkState,
		stored && { interfaces: stored.interfaces },
		row.networkOkAt,
	);
}

/** 詳細の並び: ほかの機器から届きうるもの、TCP、ポートの順。 */
function compareListeners(a: ListenerItem, b: ListenerItem): number {
	return (
		Number(isLocalOnly(a.addresses)) - Number(isLocalOnly(b.addresses)) ||
		byText(a.protocol, b.protocol) ||
		a.port - b.port
	);
}

export function readListeners(row: FullSnapshotRow): ListenersDetail {
	const stored = parseStored(listenersSchema, row.listeners);
	return readSection(
		row.listenersState,
		stored && { items: [...stored.items].sort(compareListeners) },
		row.listenersOkAt,
	);
}

export function readZfsPools(row: SnapshotRow): ZfsPoolsDetail {
	const stored = parseStored(zfsPoolsSchema, row.zfsPools);
	return readSection(
		row.zfsPoolsState,
		stored && {
			items: stored.items,
			bad: stored.items.filter((p) => poolVerdict(p.state) === "bad"),
		},
		row.zfsPoolsOkAt,
	);
}

/** 判定に使う表を読む。どれも Cron が、使われている参照だけに保つ。 */
export async function loadLookups(d1: D1Database): Promise<Lookups> {
	const db = drizzle(d1);
	const [checks, manifests, tags] = await Promise.all([
		db.select().from(imageChecks),
		db.select().from(manifestPlatforms),
		db.select().from(imageTags),
	]);
	return {
		checks: new Map(checks.map((c) => [checkKey(c.ref, c.arch), c])),
		manifests: new Map(
			manifests.map((m) => [manifestKey(m.repo, m.digest, m.arch), m]),
		),
		tags: new Map(tags.map((t) => [t.ref, t])),
	};
}

/** 一覧と詳細に共通の、スナップショットの値。 */
function snapshotBase(row: SnapshotRow, latestAgent: string | null) {
	const disks = parseArray<DiskUsage>(row.disks).map((d) => ({
		...d,
		// 古いエージェントの行には無い。
		inodes_total: d.inodes_total ?? null,
		inodes_used: d.inodes_used ?? null,
	}));
	const errors = parseArray<CollectError>(row.errors);
	const base: Omit<
		SnapshotSummary,
		"packages" | "containers" | "systemd" | "zfs_pools"
	> = {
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
		inode_used_max_ratio: inodeUsedMaxRatio(disks),
		clock_synced: row.clockSynced,
		error_count: errors.length,
	};
	return { base, disks, errors };
}

/** 一覧の要約。保存した JSON は summary.ts の軽い読み方で読む。 */
function toSummary(
	row: SnapshotRow,
	lookups: Lookups,
	now: Date,
	latestAgent: string | null,
): SnapshotSummary {
	return {
		...snapshotBase(row, latestAgent).base,
		packages: summarizePackages(row),
		containers: summarizeContainers(row, lookups, now),
		systemd: summarizeSystemd(row),
		zfs_pools: summarizeZfsPools(row),
	};
}

function toDetail(
	row: FullSnapshotRow,
	lookups: Lookups,
	now: Date,
	latestAgent: string | null,
) {
	const { base, disks, errors } = snapshotBase(row, latestAgent);
	return {
		...base,
		disks,
		errors,
		packages: readPackages(row),
		containers: readContainers(row, lookups, now),
		systemd: readSystemd(row),
		swap_total_bytes: row.swapTotalBytes,
		swap_used_bytes: row.swapUsedBytes,
		auto_updates: parseStored<AutoUpdates>(autoUpdatesSchema, row.autoUpdates),
		logins: readLogins(row),
		network: readNetwork(row),
		listeners: readListeners(row),
		zfs_pools: readZfsPools(row),
	};
}

/** 有効なサーバーと最新の受信、判定に使う表。 */
export async function loadEnabled(d1: D1Database) {
	const [rows, lookups] = await Promise.all([
		drizzle(d1)
			.select({ servers, snapshots: listColumns })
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
		snapshot: snap ? toSummary(snap, lookups, now, latest) : null,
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
		? toDetail(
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
			snapshot: snap,
		},
	};
}
