import {
	index,
	integer,
	real,
	sqliteTable,
	text,
} from "drizzle-orm/sqlite-core";

/** 登録済みのサーバー。Access の Service Token の Client ID で、取り込みの送り手を決める。 */
export const servers = sqliteTable("servers", {
	id: text("id").primaryKey(),
	displayName: text("display_name").notNull(),
	accessClientId: text("access_client_id").notNull().unique(),
	enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
	createdAt: text("created_at").notNull(),
});

export type Server = typeof servers.$inferSelect;

/** サーバーごとの最新の状態。1 サーバー 1 行。 */
export const snapshots = sqliteTable("snapshots", {
	serverId: text("server_id")
		.primaryKey()
		.references(() => servers.id),
	/** Worker が受け取った時刻。最終受信と Stale の判定に使う。 */
	receivedAt: text("received_at").notNull(),
	/** サーバーの時計。表示だけに使う。 */
	collectedAt: text("collected_at").notNull(),
	schemaVersion: integer("schema_version").notNull(),
	agentVersion: text("agent_version").notNull(),
	hostname: text("hostname").notNull(),
	os: text("os").notNull(),
	kernel: text("kernel").notNull(),
	arch: text("arch").notNull(),
	uptimeSec: integer("uptime_sec").notNull(),
	rebootRequired: integer("reboot_required", { mode: "boolean" }),
	cpuPercent: real("cpu_percent").notNull(),
	load1: real("load1").notNull(),
	load5: real("load5").notNull(),
	load15: real("load15").notNull(),
	memTotalBytes: integer("mem_total_bytes").notNull(),
	memUsedBytes: integer("mem_used_bytes").notNull(),
	/** JSON: [{ mount, total_bytes, used_bytes }] */
	disks: text("disks").notNull(),
	/** JSON: [{ source, message }] */
	errors: text("errors").notNull(),
	/**
	 * パッケージの状態(docs/spec/ingest-api.md)。
	 * ok: 今回集めた。failed: 今回は取得失敗で、packages は前回の値。
	 * not_collected: エージェントが集めていない(payload で省略)。packages は NULL。
	 */
	packagesState: text("packages_state", {
		enum: ["ok", "failed", "not_collected"],
	})
		.notNull()
		.default("not_collected"),
	/** JSON: { manager, checked_at, upgradable[] }。最後に集められた一覧。 */
	packages: text("packages"),
	/** packages を保存した受信の時刻。 */
	packagesOkAt: text("packages_ok_at"),
	/** コンテナの状態。意味は packagesState と同じ。 */
	containersState: text("containers_state", {
		enum: ["ok", "failed", "not_collected"],
	})
		.notNull()
		.default("not_collected"),
	/** JSON: { runtime, supported, items[] }。最後に集められた値。 */
	containers: text("containers"),
	/** containers を保存した受信の時刻。 */
	containersOkAt: text("containers_ok_at"),
});

/** 受信ごとのリソースの値。7 日で消す。 */
export const metrics = sqliteTable(
	"metrics",
	{
		id: integer("id").primaryKey({ autoIncrement: true }),
		serverId: text("server_id")
			.notNull()
			.references(() => servers.id),
		receivedAt: text("received_at").notNull(),
		cpuPercent: real("cpu_percent").notNull(),
		memUsedBytes: integer("mem_used_bytes").notNull(),
		memTotalBytes: integer("mem_total_bytes").notNull(),
		/** 最も使っているマウントの使用率(0〜1)。ディスクが無ければ null。 */
		diskUsedMaxRatio: real("disk_used_max_ratio"),
	},
	(t) => [
		index("metrics_server_received_idx").on(t.serverId, t.receivedAt),
		index("metrics_received_idx").on(t.receivedAt),
	],
);
