/**
 * 一覧(GET /api/servers)のための、保存した JSON の軽い読み方。
 *
 * 一覧は件数しか使わないので、詳細の読み方(readPackages など)のように zod で全体を検証し、
 * 並べ替えることはしない。各項目の型だけを確かめ、型が違えば詳細と同じく failed にする。
 * 文字列の長さや時刻の形式は確かめない(保存する前に ingest/schema.ts で検証済み)。
 * 本番で一覧の CPU 時間の多くを、読むときの zod の検証が占めていたため分けた。
 */
import type {
	ContainersSummary,
	PackagesSummary,
	SystemdSummary,
	ZfsPool,
	ZfsPoolsSummary,
} from "../../shared/api";
import { isUnhealthy } from "../../shared/health";
import { hasUpdate } from "../../shared/updates";
import { poolVerdict } from "../../shared/zfs";
import { CONTAINER_HEALTH } from "../ingest/schema";
import { judge, type Lookups } from "../registry/judge";
import type { SnapshotRow } from "./servers";

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj =>
	typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isStrOrNull = (v: unknown) => v === null || typeof v === "string";
const isCount = (v: unknown) =>
	typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function parse(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

const FAILED = { state: "failed", data: null } as const;

export function summarizePackages(
	row: Pick<SnapshotRow, "packagesState" | "packages" | "packagesOkAt">,
): PackagesSummary {
	if (row.packagesState === "not_collected") {
		return { state: "not_collected", data: null };
	}
	if (row.packages === null || row.packagesOkAt === null) return FAILED;
	const p = parse(row.packages);
	if (
		!isObj(p) ||
		(p.manager !== "apt" && p.manager !== "dnf") ||
		!isStrOrNull(p.checked_at) ||
		!Array.isArray(p.upgradable)
	) {
		return FAILED;
	}
	let security = 0;
	for (const u of p.upgradable) {
		if (
			!isObj(u) ||
			!isStr(u.name) ||
			!isStr(u.current) ||
			!isStr(u.candidate) ||
			(u.security !== true && u.security !== false && u.security !== null)
		) {
			return FAILED;
		}
		if (u.security === true) security++;
	}
	return {
		state: row.packagesState === "ok" ? "ok" : "failed",
		data: {
			manager: p.manager,
			checked_at: p.checked_at as string | null,
			received_at: row.packagesOkAt,
			count: p.upgradable.length,
			security_count: security,
		},
	};
}

const HEALTH: readonly unknown[] = CONTAINER_HEALTH;

function isContainer(i: unknown): i is Obj & {
	image: string;
	image_id: string;
	repo_digests: string[];
	state: string;
	incomplete?: boolean;
} {
	return (
		isObj(i) &&
		isStr(i.name) &&
		isStrOrNull(i.compose_project) &&
		isStrOrNull(i.compose_service) &&
		isStr(i.image) &&
		isStr(i.image_id) &&
		Array.isArray(i.repo_digests) &&
		i.repo_digests.every(isStr) &&
		isStr(i.state) &&
		isStrOrNull(i.started_at) &&
		// 0.1.1 で足した項目。古いエージェントの行には無い。
		(i.health === undefined ||
			i.health === null ||
			HEALTH.includes(i.health)) &&
		(i.restart_count === undefined || isCount(i.restart_count)) &&
		(i.incomplete === undefined || typeof i.incomplete === "boolean")
	);
}

export function summarizeContainers(
	row: SnapshotRow,
	lookups: Lookups,
	now: Date,
): ContainersSummary {
	if (row.containersState === "not_collected") {
		return { state: "not_collected", data: null };
	}
	if (row.containers === null || row.containersOkAt === null) return FAILED;
	const c = parse(row.containers);
	if (!isObj(c) || !Array.isArray(c.items)) return FAILED;
	const docker = c.runtime === "docker" && c.supported === true;
	const other =
		(c.runtime === "podman" || c.runtime === "none") &&
		c.supported === false &&
		c.items.length === 0;
	if (!docker && !other) return FAILED;

	let running = 0;
	let updates = 0;
	let unhealthy = 0;
	for (const i of c.items) {
		if (!isContainer(i)) return FAILED;
		if (i.state === "running") running++;
		if (isUnhealthy(i)) unhealthy++;
		if (hasUpdate(judge(i, row.arch, lookups, now))) updates++;
	}
	return {
		state: row.containersState === "ok" ? "ok" : "failed",
		data: {
			runtime: c.runtime as "docker" | "podman" | "none",
			supported: c.supported as boolean,
			received_at: row.containersOkAt,
			count: c.items.length,
			running,
			updates,
			unhealthy,
		},
	};
}

export function summarizeSystemd(row: SnapshotRow): SystemdSummary {
	if (row.systemdState === "not_collected") {
		return { state: "not_collected", data: null };
	}
	if (row.systemd === null || row.systemdOkAt === null) return FAILED;
	const s = parse(row.systemd);
	if (!isObj(s) || !Array.isArray(s.failed)) return FAILED;
	for (const u of s.failed) {
		if (
			!isObj(u) ||
			!isStr(u.unit) ||
			!isStr(u.load) ||
			!isStr(u.description)
		) {
			return FAILED;
		}
	}
	return {
		state: row.systemdState === "ok" ? "ok" : "failed",
		data: { received_at: row.systemdOkAt, failed_count: s.failed.length },
	};
}

export function summarizeZfsPools(row: SnapshotRow): ZfsPoolsSummary {
	if (row.zfsPoolsState === "not_collected") {
		return { state: "not_collected", data: null };
	}
	if (row.zfsPools === null || row.zfsPoolsOkAt === null) return FAILED;
	const z = parse(row.zfsPools);
	if (!isObj(z) || !Array.isArray(z.items)) return FAILED;
	const bad: ZfsPool[] = [];
	for (const p of z.items) {
		if (!isObj(p) || !isStr(p.name) || !isStr(p.state)) return FAILED;
		if (poolVerdict(p.state) === "bad") {
			bad.push({ name: p.name, state: p.state });
		}
	}
	return {
		state: row.zfsPoolsState === "ok" ? "ok" : "failed",
		data: { received_at: row.zfsPoolsOkAt, bad },
	};
}
