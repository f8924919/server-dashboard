ALTER TABLE `snapshots` ADD `listeners_state` text DEFAULT 'not_collected' NOT NULL;--> statement-breakpoint
ALTER TABLE `snapshots` ADD `listeners` text;--> statement-breakpoint
ALTER TABLE `snapshots` ADD `listeners_ok_at` text;