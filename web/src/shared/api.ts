// Worker と画面で共有する API の型。
import type { NotifyChoice } from "./notify";

export type ServerStatus = "online" | "stale" | "never";

export type DiskUsage = {
	mount: string;
	total_bytes: number;
	used_bytes: number;
	/** inode の総数を持たないファイルシステムか、古いエージェントなら null。 */
	inodes_total: number | null;
	inodes_used: number | null;
};
export type CollectError = { source: string; message: string };

export type PackageUpdate = {
	name: string;
	current: string;
	candidate: string;
	/** null は判定できなかった。 */
	security: boolean | null;
};

/** ok: 今回集めた。failed: 今回は取得失敗。not_collected: エージェントが集めていない。 */
export type PackagesState = "ok" | "failed" | "not_collected";

export type PackagesData = {
	manager: "apt" | "dnf";
	/** OS のパッケージ情報が最後に更新された時刻(サーバーの判断)。 */
	checked_at: string | null;
	/** この一覧を受け取った時刻。failed のときは前回の時刻。 */
	received_at: string;
	count: number;
	security_count: number;
};

export type PackagesSummary = {
	state: PackagesState;
	/** ok なら今回の値、failed なら前回の値。無ければ null。 */
	data: PackagesData | null;
};

export type PackagesDetail = {
	state: PackagesState;
	data: (PackagesData & { upgradable: PackageUpdate[] }) | null;
};

/**
 * コンテナの更新の判定(docs/spec/ingest-api.md)。
 * available: 更新あり、latest: 最新、unknown: 判定不能(reason)、pending: 確認待ち。
 */
export type ContainerUpdate = {
	status: "available" | "latest" | "unknown" | "pending";
	reason: string | null;
	/** 確認が古いか、最後の確認が失敗したときだけ、確かめた時刻。 */
	checked_at: string | null;
	/** 版を固定したタグより新しい版のタグ。status とは独立(同じタグが最新でも、あり得る)。 */
	newer: string | null;
	/** 一番新しい版を確かめられていない理由。確かめられたか、対象のタグでなければ null。 */
	newer_note: string | null;
};

export type ContainerItem = {
	name: string;
	compose_project: string | null;
	compose_service: string | null;
	image: string;
	image_id: string;
	repo_digests: string[];
	state: string;
	started_at: string | null;
	/** healthcheck の状態。healthcheck が無いか、古いエージェントなら null。 */
	health: "starting" | "healthy" | "unhealthy" | null;
	/** 再起動の方針で起動し直した回数。古いエージェントなら null。 */
	restart_count: number | null;
	/** エージェントが詳細を取れず、一部の項目が無い。 */
	incomplete: boolean;
	update: ContainerUpdate;
};

export type ContainersData = {
	runtime: "docker" | "podman" | "none";
	/** podman と none は false(画面は「未対応」「コンテナなし」)。 */
	supported: boolean;
	/** この値を受け取った時刻。failed のときは前回の時刻。 */
	received_at: string;
	count: number;
	running: number;
	/** 更新があるコンテナの数(shared/updates.ts の hasUpdate)。 */
	updates: number;
	/** 稼働中で、health が unhealthy のコンテナの数。 */
	unhealthy: number;
};

export type ContainersSummary = {
	state: PackagesState;
	data: ContainersData | null;
};

export type ContainersDetail = {
	state: PackagesState;
	data: (ContainersData & { items: ContainerItem[] }) | null;
};

export type FailedUnit = {
	unit: string;
	/** LOAD の状態。not-found は unit のファイルが消えている。 */
	load: string;
	description: string;
};

export type SystemdData = {
	/** この値を受け取った時刻。failed のときは前回の時刻。 */
	received_at: string;
	failed_count: number;
};

export type SystemdSummary = {
	state: PackagesState;
	data: SystemdData | null;
};

export type SystemdDetail = {
	state: PackagesState;
	data: (SystemdData & { failed: FailedUnit[] }) | null;
};

/** OS のパッケージの自動更新の設定。scope は、分からないか、mode が off なら null。 */
export type AutoUpdates = {
	mode: "apply" | "download" | "off";
	scope: "security" | "all" | null;
};

export type LoginItem = {
	user: string;
	at: string;
	tty: string;
	/** 接続元。記録に無いか、送らない設定(from_included が false)なら null。 */
	from: string | null;
};

export type LoginsDetail = {
	state: PackagesState;
	data: {
		/** この値を受け取った時刻。failed のときは前回の時刻。 */
		received_at: string;
		from_included: boolean;
		items: LoginItem[];
	} | null;
};

export type NetworkInterface = {
	name: string;
	state: string;
	addresses: string[];
	/** 起動からの累計。 */
	rx_errors: number;
	tx_errors: number;
	rx_dropped: number;
	tx_dropped: number;
	/** 前回集めてからの平均と、エラーの増えた数。計算できなければ null。 */
	rx_bytes_per_sec: number | null;
	tx_bytes_per_sec: number | null;
	errors_delta: number | null;
};

export type NetworkDetail = {
	state: PackagesState;
	data: { received_at: string; interfaces: NetworkInterface[] } | null;
};

export type ListenerItem = {
	protocol: "tcp" | "udp";
	port: number;
	addresses: string[];
	/** socket を作った systemd の unit。分からなければ null。 */
	unit: string | null;
	/** Docker のコンテナの名前。コンテナのものでなければ null。 */
	container: string | null;
};

export type ListenersDetail = {
	state: PackagesState;
	data: { received_at: string; items: ListenerItem[] } | null;
};

export type ZfsPool = {
	name: string;
	/** ZFS が示す状態。ONLINE が正常(shared/zfs.ts)。 */
	state: string;
};

export type ZfsPoolsData = {
	received_at: string;
	/** 異常なプールだけ。 */
	bad: ZfsPool[];
};

export type ZfsPoolsSummary = {
	state: PackagesState;
	data: ZfsPoolsData | null;
};

export type ZfsPoolsDetail = {
	state: PackagesState;
	data: (ZfsPoolsData & { items: ZfsPool[] }) | null;
};

export type SnapshotSummary = {
	/** Worker が受け取った時刻。最終受信と Stale の判定に使う。 */
	received_at: string;
	/** サーバーの時計。表示だけに使う。 */
	collected_at: string;
	agent_version: string;
	/** agent_version より新しいリリースがあれば、その版。判定できなければ null。 */
	agent_update: string | null;
	hostname: string;
	os: string;
	kernel: string;
	arch: string;
	uptime_sec: number;
	reboot_required: boolean | null;
	cpu_percent: number;
	load: [number, number, number];
	mem_total_bytes: number;
	mem_used_bytes: number;
	/** 最も使っているマウントの使用率(0〜1)。ディスクが無ければ null。 */
	disk_used_max_ratio: number | null;
	/** inode を最も使っているマウントの使用率(0〜1)。分からなければ null。 */
	inode_used_max_ratio: number | null;
	/** カーネルの時計が同期しているか。古いエージェントなら null。 */
	clock_synced: boolean | null;
	error_count: number;
	packages: PackagesSummary;
	containers: ContainersSummary;
	systemd: SystemdSummary;
	zfs_pools: ZfsPoolsSummary;
};

export type ServerSummary = {
	id: string;
	display_name: string;
	status: ServerStatus;
	snapshot: SnapshotSummary | null;
};

/** エージェントの Release の確認の、失敗の区分。画面の文言は client/agent.tsx。 */
export type AgentReleaseError =
	| "http"
	| "rate_limited"
	| "redirect"
	| "network"
	| "too_large"
	| "invalid"
	/** 付けたトークンを GitHub が拒んだ。 */
	| "auth"
	/** トークンの形が不正なので、要求を送らなかった。 */
	| "token_invalid";

/** GitHub Releases の、エージェントの最新の版の確認。 */
export type AgentReleaseInfo = {
	/** 最新の x.y.z。リリースが無ければ null。 */
	version: string | null;
	/** その Release のページ。version が null なら null。 */
	url: string | null;
	/** 最後に成功した時刻。一度も成功していなければ null。 */
	ok_at: string | null;
	checked_at: string;
	/** 最後の確認の失敗の区分。成功したら null。 */
	error: AgentReleaseError | null;
	/** 最後の成功から 24 時間を超えた。一度も成功していなければ false。 */
	stale: boolean;
};

export type ServerListResponse = {
	now: string;
	stale_after_sec: number;
	/** 一度も確かめていなければ null。 */
	agent_release: AgentReleaseInfo | null;
	servers: ServerSummary[];
};

export type ServerDetailResponse = {
	now: string;
	stale_after_sec: number;
	agent_release: AgentReleaseInfo | null;
	server: ServerSummary & {
		snapshot:
			| (Omit<
					SnapshotSummary,
					"packages" | "containers" | "systemd" | "zfs_pools"
			  > & {
					disks: DiskUsage[];
					errors: CollectError[];
					packages: PackagesDetail;
					containers: ContainersDetail;
					systemd: SystemdDetail;
					/** スワップが無ければ 0、不明なら null。 */
					swap_total_bytes: number | null;
					swap_used_bytes: number | null;
					auto_updates: AutoUpdates | null;
					logins: LoginsDetail;
					network: NetworkDetail;
					listeners: ListenersDetail;
					zfs_pools: ZfsPoolsDetail;
			  })
			| null;
	};
};

type UpdateRowBase = {
	server_id: string;
	server_name: string;
	server_status: ServerStatus;
	/** 最後の取得に失敗し、前回受け取った値を出している。 */
	failed: boolean;
};

/** 更新一覧(docs/spec/screens.md の ③)の 1 行。 */
export type UpdateRow =
	| (UpdateRowBase & { kind: "package" } & PackageUpdate)
	| (UpdateRowBase & {
			kind: "container";
			/** 「プロジェクト / サービス」。Compose 外はコンテナ名。 */
			name: string;
			image: string;
			/** 同じタグの中身が変わっている。 */
			image_changed: boolean;
			/** より新しい版のタグ。 */
			newer: string | null;
	  });

export type UpdatesResponse = {
	now: string;
	/** 絞り込みの選択肢。有効なサーバーすべて(行の無いサーバーも含む)。 */
	servers: { id: string; display_name: string }[];
	/** 一部だけ取れなかったもの。一覧に無い更新や、セキュリティが不明の更新があるかもしれない。 */
	partial: {
		server_id: string;
		server_name: string;
		kind: UpdateRow["kind"];
	}[];
	items: UpdateRow[];
};

/** 設定の画面のサーバー(docs/spec/screens.md の ④)。無効のサーバーも含む。 */
export type SettingsServer = {
	id: string;
	display_name: string;
	access_client_id: string;
	enabled: boolean;
	notify: NotifyChoice;
	created_at: string;
	last_received_at: string | null;
};

export type SettingsServersResponse = { servers: SettingsServer[] };

export type ServerCreateInput = {
	display_name: string;
	access_client_id: string;
};

export type ServerPatchInput = Partial<
	ServerCreateInput & { enabled: boolean; notify: NotifyChoice }
>;

/** 設定の API の失敗。invalid は項目ごとの理由、conflict は Client ID の重複、changed は同時の変更。 */
export type SettingsError =
	| { error: "invalid"; issues: { field: string; message: string }[] }
	| { error: "conflict"; field: "access_client_id" }
	| { error: "changed" | "not_found" | "forbidden" };

export type MeResponse = { email: string; role: "viewer" | "operator" };
