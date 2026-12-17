// Worker と画面で共有する API の型。

export type ServerStatus = "online" | "stale" | "never";

export type DiskUsage = {
	mount: string;
	total_bytes: number;
	used_bytes: number;
};
export type CollectError = { source: string; message: string };

export type SnapshotSummary = {
	/** Worker が受け取った時刻。最終受信と Stale の判定に使う。 */
	received_at: string;
	/** サーバーの時計。表示だけに使う。 */
	collected_at: string;
	agent_version: string;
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
	error_count: number;
};

export type ServerSummary = {
	id: string;
	display_name: string;
	status: ServerStatus;
	snapshot: SnapshotSummary | null;
};

export type ServerListResponse = {
	now: string;
	stale_after_sec: number;
	servers: ServerSummary[];
};

export type ServerDetailResponse = {
	now: string;
	stale_after_sec: number;
	server: ServerSummary & {
		snapshot:
			| (SnapshotSummary & { disks: DiskUsage[]; errors: CollectError[] })
			| null;
	};
};

export type MeResponse = { email: string; role: "viewer" | "operator" };
