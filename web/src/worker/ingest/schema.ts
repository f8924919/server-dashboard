import { z } from "zod";

/** docs/spec/ingest-api.md の「検証(Worker)」の制限。エージェント(Go)も同じ値に収める。 */
export const LIMITS = {
	maxBodyBytes: 256 * 1024,
	maxIssues: 20,
	disks: 64,
	errors: 20,
	upgradable: 2000,
	containerItems: 500,
	repoDigests: 16,
	systemdFailed: 100,
	logins: 5,
	interfaces: 16,
	addresses: 16,
	listeners: 200,
	zfsPools: 32,
} as const;

export const CONTAINER_HEALTH = ["starting", "healthy", "unhealthy"] as const;

const str = (max: number) => z.string().max(max);
const anyStr = str(512);
const timestamp = z.iso.datetime({ offset: true }).max(64);
const bytes = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const nonNegative = z.number().finite().min(0);

/** OS のパッケージの自動更新の設定(0.2.0 で足した)。 */
export const autoUpdates = z.object({
	mode: z.enum(["apply", "download", "off"]),
	scope: z.enum(["security", "all"]).nullable(),
});

const host = z.object({
	hostname: str(253),
	os: str(256),
	kernel: str(256),
	arch: str(32),
	uptime_sec: bytes,
	reboot_required: z.boolean().nullable(),
	// ここから下の省略は、null(不明)と同じに扱う(docs/spec/ingest-api.md)。
	clock_synced: z.boolean().nullable().optional(),
	auto_updates: autoUpdates.nullable().optional(),
});

const disk = z.object({
	mount: str(1024),
	total_bytes: bytes,
	used_bytes: bytes,
	inodes_total: bytes.nullable().optional(),
	inodes_used: bytes.nullable().optional(),
});

const resources = z.object({
	cpu_percent: z.number().finite().min(0).max(100),
	load: z.tuple([nonNegative, nonNegative, nonNegative]),
	mem_total_bytes: bytes,
	mem_used_bytes: bytes,
	swap_total_bytes: bytes.nullable().optional(),
	swap_used_bytes: bytes.nullable().optional(),
	disks: z.array(disk).max(LIMITS.disks),
});

const packageUpdate = z.object({
	name: anyStr,
	current: anyStr,
	candidate: anyStr,
	security: z.boolean().nullable(),
});

export const packages = z.object({
	manager: z.enum(["apt", "dnf"]),
	checked_at: timestamp.nullable(),
	upgradable: z.array(packageUpdate).max(LIMITS.upgradable),
});

const container = z.object({
	name: anyStr,
	compose_project: anyStr.nullable(),
	compose_service: anyStr.nullable(),
	image: anyStr,
	image_id: anyStr,
	repo_digests: z.array(anyStr).max(LIMITS.repoDigests),
	state: anyStr,
	started_at: timestamp.nullable(),
	// 0.1.1 で足した。古いエージェントは送らず、保存済みの行にも無い(読む側で null にそろえる)。
	health: z.enum(CONTAINER_HEALTH).nullable().optional(),
	restart_count: bytes.optional(),
	// 詳細を取れず、一部の項目が無い。0.4.0 で足した。
	incomplete: z.boolean().optional(),
});

export const containers = z.discriminatedUnion("runtime", [
	z.object({
		runtime: z.literal("docker"),
		supported: z.literal(true),
		items: z.array(container).max(LIMITS.containerItems),
	}),
	z.object({
		runtime: z.literal("podman"),
		supported: z.literal(false),
		items: z.array(container).max(0),
	}),
	z.object({
		runtime: z.literal("none"),
		supported: z.literal(false),
		items: z.array(container).max(0),
	}),
]);

export const systemd = z.object({
	failed: z
		.array(
			z.object({
				unit: str(256),
				load: str(32),
				description: str(256),
			}),
		)
		.max(LIMITS.systemdFailed),
});

export const logins = z.object({
	from_included: z.boolean(),
	items: z
		.array(
			z.object({
				user: str(64),
				at: timestamp,
				tty: str(64),
				from: str(256).nullable(),
			}),
		)
		.max(LIMITS.logins),
});

const networkInterface = z.object({
	name: str(32),
	state: str(32),
	addresses: z.array(str(64)).max(LIMITS.addresses),
	rx_bytes: bytes,
	tx_bytes: bytes,
	rx_errors: bytes,
	tx_errors: bytes,
	rx_dropped: bytes,
	tx_dropped: bytes,
});

export const network = z.object({
	interfaces: z.array(networkInterface).max(LIMITS.interfaces),
});

/** 保存する network。集めたときの uptime と、前回からの平均を添える(ingest/rates.ts)。 */
export const storedNetwork = z.object({
	uptime_sec: bytes,
	interfaces: z.array(
		networkInterface.extend({
			rx_bytes_per_sec: nonNegative.nullable(),
			tx_bytes_per_sec: nonNegative.nullable(),
			errors_delta: bytes.nullable(),
		}),
	),
});

/** 待ち受けているポート(0.3.0 で足した)。 */
export const listeners = z.object({
	items: z
		.array(
			z.object({
				protocol: z.enum(["tcp", "udp"]),
				port: z.number().int().min(1).max(65535),
				addresses: z.array(str(64)).min(1).max(LIMITS.addresses),
				unit: str(256).nullable(),
				container: anyStr.nullable(),
			}),
		)
		.max(LIMITS.listeners),
});

/** ZFS のプールの状態(0.5.0 で足した)。 */
export const zfsPools = z.object({
	items: z
		.array(z.object({ name: str(256), state: str(32) }))
		.max(LIMITS.zfsPools),
});

const collectError = z.object({ source: str(32), message: str(512) });

/** schema_version 1。知らない項目は捨てる(z.object の既定)。 */
export const ingestV1 = z.object({
	schema_version: z.literal(1),
	agent_version: str(64),
	collected_at: timestamp,
	host,
	resources,
	// 省略 = 集めていない、null = 集めようとして失敗した(docs/spec/ingest-api.md)。
	packages: packages.nullable().optional(),
	containers: containers.nullable().optional(),
	systemd: systemd.nullable().optional(),
	logins: logins.nullable().optional(),
	network: network.nullable().optional(),
	listeners: listeners.nullable().optional(),
	zfs_pools: zfsPools.nullable().optional(),
	errors: z.array(collectError).max(LIMITS.errors).optional(),
});

export type IngestV1 = z.infer<typeof ingestV1>;
