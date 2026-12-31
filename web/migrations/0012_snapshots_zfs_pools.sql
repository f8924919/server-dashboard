ALTER TABLE `snapshots` ADD `zfs_pools_state` text DEFAULT 'not_collected' NOT NULL;--> statement-breakpoint
ALTER TABLE `snapshots` ADD `zfs_pools` text;--> statement-breakpoint
ALTER TABLE `snapshots` ADD `zfs_pools_ok_at` text;