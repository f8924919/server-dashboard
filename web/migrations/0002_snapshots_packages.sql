ALTER TABLE `snapshots` ADD `packages_state` text DEFAULT 'not_collected' NOT NULL;--> statement-breakpoint
ALTER TABLE `snapshots` ADD `packages` text;--> statement-breakpoint
ALTER TABLE `snapshots` ADD `packages_ok_at` text;