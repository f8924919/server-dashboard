CREATE TABLE `metrics` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`server_id` text NOT NULL,
	`received_at` text NOT NULL,
	`cpu_percent` real NOT NULL,
	`mem_used_bytes` integer NOT NULL,
	`mem_total_bytes` integer NOT NULL,
	`disk_used_max_ratio` real,
	FOREIGN KEY (`server_id`) REFERENCES `servers`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `metrics_server_received_idx` ON `metrics` (`server_id`,`received_at`);--> statement-breakpoint
CREATE INDEX `metrics_received_idx` ON `metrics` (`received_at`);--> statement-breakpoint
CREATE TABLE `snapshots` (
	`server_id` text PRIMARY KEY NOT NULL,
	`received_at` text NOT NULL,
	`collected_at` text NOT NULL,
	`schema_version` integer NOT NULL,
	`agent_version` text NOT NULL,
	`hostname` text NOT NULL,
	`os` text NOT NULL,
	`kernel` text NOT NULL,
	`arch` text NOT NULL,
	`uptime_sec` integer NOT NULL,
	`reboot_required` integer,
	`cpu_percent` real NOT NULL,
	`load1` real NOT NULL,
	`load5` real NOT NULL,
	`load15` real NOT NULL,
	`mem_total_bytes` integer NOT NULL,
	`mem_used_bytes` integer NOT NULL,
	`disks` text NOT NULL,
	`errors` text NOT NULL,
	FOREIGN KEY (`server_id`) REFERENCES `servers`(`id`) ON UPDATE no action ON DELETE no action
);
