ALTER TABLE `snapshots` ADD `systemd_state` text DEFAULT 'not_collected' NOT NULL;--> statement-breakpoint
ALTER TABLE `snapshots` ADD `systemd` text;--> statement-breakpoint
ALTER TABLE `snapshots` ADD `systemd_ok_at` text;