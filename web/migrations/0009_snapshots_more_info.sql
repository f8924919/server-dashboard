ALTER TABLE `snapshots` ADD `swap_total_bytes` integer;--> statement-breakpoint
ALTER TABLE `snapshots` ADD `swap_used_bytes` integer;--> statement-breakpoint
ALTER TABLE `snapshots` ADD `clock_synced` integer;--> statement-breakpoint
ALTER TABLE `snapshots` ADD `auto_updates` text;--> statement-breakpoint
ALTER TABLE `snapshots` ADD `logins_state` text DEFAULT 'not_collected' NOT NULL;--> statement-breakpoint
ALTER TABLE `snapshots` ADD `logins` text;--> statement-breakpoint
ALTER TABLE `snapshots` ADD `logins_ok_at` text;--> statement-breakpoint
ALTER TABLE `snapshots` ADD `network_state` text DEFAULT 'not_collected' NOT NULL;--> statement-breakpoint
ALTER TABLE `snapshots` ADD `network` text;--> statement-breakpoint
ALTER TABLE `snapshots` ADD `network_ok_at` text;