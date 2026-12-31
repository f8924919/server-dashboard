import { sql } from "drizzle-orm";
import {
	check,
	index,
	integer,
	primaryKey,
	real,
	sqliteTable,
	text,
} from "drizzle-orm/sqlite-core";
import type { AgentReleaseError } from "../../shared/api";
import { NOTIFY_CHOICES, NOTIFY_ERRORS } from "../../shared/notify";

/** 登録済みのサーバー。Access の Service Token の Client ID で、取り込みの送り手を決める。 */
export const servers = sqliteTable("servers", {
	id: text("id").primaryKey(),
	displayName: text("display_name").notNull(),
	accessClientId: text("access_client_id").notNull().unique(),
	enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
	createdAt: text("created_at").notNull(),
	/** 通知するもの(docs/spec/notifications.md)。 */
	notify: text("notify", { enum: NOTIFY_CHOICES }).notNull().default("all"),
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
	/** JSON: [{ mount, total_bytes, used_bytes, inodes_total?, inodes_used? }] */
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
	/** systemd の失敗した unit の状態。意味は packagesState と同じ。 */
	systemdState: text("systemd_state", {
		enum: ["ok", "failed", "not_collected"],
	})
		.notNull()
		.default("not_collected"),
	/** JSON: { failed: [{ unit, load, description }] }。 */
	systemd: text("systemd"),
	/** systemd を保存した受信の時刻。 */
	systemdOkAt: text("systemd_ok_at"),
	// ここから下は、エージェント 0.2.0 で足した項目。古いエージェントの受信では NULL か not_collected。
	/** スワップ。無ければ 0、不明なら NULL。 */
	swapTotalBytes: integer("swap_total_bytes"),
	swapUsedBytes: integer("swap_used_bytes"),
	/** カーネルの時計が同期しているか。不明なら NULL。 */
	clockSynced: integer("clock_synced", { mode: "boolean" }),
	/** JSON: { mode, scope }。不明なら NULL。 */
	autoUpdates: text("auto_updates"),
	/** 直近のログインの状態。意味は packagesState と同じ。 */
	loginsState: text("logins_state", {
		enum: ["ok", "failed", "not_collected"],
	})
		.notNull()
		.default("not_collected"),
	/** JSON: { from_included, items: [{ user, at, tty, from }] }。 */
	logins: text("logins"),
	/** logins を保存した受信の時刻。 */
	loginsOkAt: text("logins_ok_at"),
	/** ネットワークの状態。意味は packagesState と同じ。 */
	networkState: text("network_state", {
		enum: ["ok", "failed", "not_collected"],
	})
		.notNull()
		.default("not_collected"),
	/** JSON: ingest/schema.ts の storedNetwork。前回からの平均を添えてある。 */
	network: text("network"),
	/** network を保存した受信の時刻。平均の計算にも使う。 */
	networkOkAt: text("network_ok_at"),
	/** 待ち受けているポートの状態。考え方は packagesState と同じ。 */
	listenersState: text("listeners_state", {
		enum: ["ok", "failed", "not_collected"],
	})
		.notNull()
		.default("not_collected"),
	/** JSON: { items[] }。 */
	listeners: text("listeners"),
	/** listeners を保存した受信の時刻。 */
	listenersOkAt: text("listeners_ok_at"),
	/** ZFS のプールの状態。考え方は packagesState と同じ。 */
	zfsPoolsState: text("zfs_pools_state", {
		enum: ["ok", "failed", "not_collected"],
	})
		.notNull()
		.default("not_collected"),
	/** JSON: { items: [{ name, state }] }。 */
	zfsPools: text("zfs_pools"),
	/** zfs_pools を保存した受信の時刻。 */
	zfsPoolsOkAt: text("zfs_pools_ok_at"),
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

/** 確認の失敗の区分(docs/spec/ingest-api.md の「コンテナの更新の判定」)。 */
export const CHECK_ERRORS = [
	"unauthorized",
	"not_found",
	"rate_limited",
	"realm_not_allowed",
	"no_platform",
	"ambiguous_platform",
	"http",
	"network",
] as const;
export type CheckError = (typeof CHECK_ERRORS)[number];

/** (参照, arch)ごとの、レジストリの今の状態。Cron が書き、API が判定に読む。 */
export const imageChecks = sqliteTable(
	"image_checks",
	{
		/** 正規化した参照。例 docker.io/library/nginx:latest */
		ref: text("ref").notNull(),
		/** サーバーの host.arch(GOARCH の名前)。 */
		arch: text("arch").notNull(),
		/** 最後に成功した HEAD での、タグの digest。 */
		headDigest: text("head_digest"),
		headAt: text("head_at"),
		/** platformOf(タグの digest)について求めた、その arch の manifest の digest。 */
		platformDigest: text("platform_digest"),
		platformOf: text("platform_of"),
		/** platformDigest の manifest の config の digest。手元の digest がレジストリに無いときだけ求める。 */
		configDigest: text("config_digest"),
		/** 最後に確かめた時刻(成否を問わない)。 */
		checkedAt: text("checked_at"),
		/** 最後の確認の失敗の区分。成功したら NULL。 */
		error: text("error", { enum: CHECK_ERRORS }),
		/** 最後に、どれかのサーバーのコンテナがこの参照を使っていた時刻。 */
		seenAt: text("seen_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.ref, t.arch] }),
		index("image_checks_checked_idx").on(t.checkedAt),
		index("image_checks_seen_idx").on(t.seenAt),
	],
);

export type ImageCheck = typeof imageChecks.$inferSelect;

/** digest で取った manifest(または index)の、その arch の manifest の digest。中身は変わらないので使い回す。 */
export const manifestPlatforms = sqliteTable(
	"manifest_platforms",
	{
		/** 正規化したリポジトリ。例 docker.io/library/nginx */
		repo: text("repo").notNull(),
		digest: text("digest").notNull(),
		arch: text("arch").notNull(),
		/** ok なら platformDigest がある。 */
		status: text("status", {
			enum: ["ok", "not_found", "no_platform", "ambiguous_platform"],
		}).notNull(),
		platformDigest: text("platform_digest"),
		fetchedAt: text("fetched_at").notNull(),
		seenAt: text("seen_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.repo, t.digest, t.arch] }),
		index("manifest_platforms_seen_idx").on(t.seenAt),
	],
);

export type ManifestPlatform = typeof manifestPlatforms.$inferSelect;

/** 新しい版のタグの確認の失敗の区分。incomplete は、一覧を読んでいる途中。 */
export const TAG_CHECK_ERRORS = [...CHECK_ERRORS, "incomplete"] as const;
export type TagCheckError = (typeof TAG_CHECK_ERRORS)[number];

/** 版の形のタグの参照ごとの、より新しい版のタグ(docs/spec/ingest-api.md の「新しい版のタグ」)。Cron が書く。 */
export const imageTags = sqliteTable("image_tags", {
	/** 正規化した参照。image_checks の ref と同じ形。 */
	ref: text("ref").primaryKey(),
	/** 見つかった中で一番新しい版のタグ。無ければ NULL。 */
	newer: text("newer"),
	/** 今のタグのほかに、比べられるタグ(同じ形)があったか。 */
	comparable: integer("comparable", { mode: "boolean" }).notNull(),
	/** 次に一覧を読み始める位置(last に入れるタグ)。先頭からなら NULL。 */
	cursor: text("cursor"),
	/** 最後に、一覧を読み切った時刻。 */
	okAt: text("ok_at"),
	/** 最後に確かめた時刻(成否を問わない)。 */
	checkedAt: text("checked_at").notNull(),
	/** 最後の確認の失敗の区分。読み切ったら NULL。 */
	error: text("error", { enum: TAG_CHECK_ERRORS }),
});

export type ImageTag = typeof imageTags.$inferSelect;

export const AUDIT_ACTIONS = [
	"server.create",
	"server.update",
	"server.disable",
	"server.enable",
	"server.delete",
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/** 設定の変更の記録(docs/arch.md)。消さない。変更と同じ batch で書く。 */
export const auditLog = sqliteTable(
	"audit_log",
	{
		id: integer("id").primaryKey({ autoIncrement: true }),
		at: text("at").notNull(),
		/** 変更した利用者の email。 */
		actor: text("actor").notNull(),
		action: text("action", { enum: AUDIT_ACTIONS }).notNull(),
		/** 対象のサーバーの id。将来サーバーを消しても記録を残すため、外部キーにしない。 */
		targetId: text("target_id").notNull(),
		/** JSON: 変わった項目の { before, after }。 */
		detail: text("detail").notNull(),
	},
	(t) => [index("audit_log_at_idx").on(t.at)],
);

export const AGENT_RELEASE_ERRORS = [
	"http",
	"rate_limited",
	"redirect",
	"network",
	"too_large",
	"invalid",
	"auth",
	"token_invalid",
] as const satisfies readonly AgentReleaseError[];

/** GitHub Releases の、エージェントの最新の版(agent/vX.Y.Z)。1 行だけ。毎時の Cron が書く。 */
export const agentRelease = sqliteTable(
	"agent_release",
	{
		id: integer("id").primaryKey(),
		/** 最新の x.y.z。リリースが無ければ NULL。 */
		version: text("version"),
		publishedAt: text("published_at"),
		/** 最後に成功した時刻。 */
		okAt: text("ok_at"),
		/** 最後に確かめた時刻(成否を問わない)。 */
		checkedAt: text("checked_at").notNull(),
		/** 最後の確認の失敗の区分。成功したら NULL。 */
		error: text("error", { enum: AGENT_RELEASE_ERRORS }),
	},
	(t) => [check("agent_release_single_row", sql`${t.id} = 1`)],
);

export type AgentRelease = typeof agentRelease.$inferSelect;

export const ALERT_KINDS = [
	"stale",
	"unit",
	"container",
	"disk",
	"inode",
	"pool",
] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

/**
 * 通知の対象ごとの状態(docs/spec/notifications.md)。Cron が書く。
 * 外部キーにしない。この表を知らない前の版のコードに戻したとき、サーバーの削除が外部キーで失敗するため。
 */
export const alerts = sqliteTable(
	"alerts",
	{
		serverId: text("server_id").notNull(),
		kind: text("kind", { enum: ALERT_KINDS }).notNull(),
		/** unit、コンテナ、マウント、プールの名前。stale は空。 */
		target: text("target").notNull(),
		/** 異常が続いているか。 */
		open: integer("open", { mode: "boolean" }).notNull(),
		/** 今か、最後の異常の始まり。 */
		since: text("since").notNull(),
		/** 異常が続いている間に、正常に見え始めた受信の時刻。異常に見えたら NULL に戻す。 */
		goodAt: text("good_at"),
		/** 送り先に、最後に異常と伝えたか。open との差が、次に送るもの。 */
		told: integer("told", { mode: "boolean" }).notNull(),
		/** 発生を最後に送った時刻。 */
		sentAt: text("sent_at"),
		/** 伝えないまま解消した回数。まとめに載せたら引く。 */
		suppressed: integer("suppressed").notNull(),
	},
	(t) => [primaryKey({ columns: [t.serverId, t.kind, t.target] })],
);

export type Alert = typeof alerts.$inferSelect;

/** 通知の Cron の状態。1 行だけ。Webhook を設定していない間は行が無い。 */
export const notifyState = sqliteTable(
	"notify_state",
	{
		id: integer("id").primaryKey(),
		startedAt: text("started_at").notNull(),
		lastRunAt: text("last_run_at").notNull(),
		lastSentAt: text("last_sent_at"),
		/** まとめを済ませた最後の日(日本時間 8 時で区切る)。 */
		digestDate: text("digest_date").notNull(),
		/** 最後の送信の失敗の区分。送れたら NULL。 */
		error: text("error", { enum: NOTIFY_ERRORS }),
		/** 送ろうとして、結果を書けていない回数。 */
		unconfirmed: integer("unconfirmed").notNull(),
		/** この時刻までは送らない。 */
		nextSendAt: text("next_send_at"),
		/** 今の Webhook の URL の指紋(notify/discord.ts)。変わったら、始めからになる。 */
		webhook: text("webhook").notNull(),
		/** 使えなくなった Webhook か。URL が変わるまで送らない。 */
		blocked: integer("blocked", { mode: "boolean" }).notNull(),
	},
	(t) => [check("notify_state_single_row", sql`${t.id} = 1`)],
);

export type NotifyState = typeof notifyState.$inferSelect;
