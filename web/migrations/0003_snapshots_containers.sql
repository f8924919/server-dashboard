ALTER TABLE `snapshots` ADD `containers_state` text DEFAULT 'not_collected' NOT NULL;--> statement-breakpoint
ALTER TABLE `snapshots` ADD `containers` text;--> statement-breakpoint
ALTER TABLE `snapshots` ADD `containers_ok_at` text;