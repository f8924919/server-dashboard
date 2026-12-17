CREATE TABLE `servers` (
	`id` text PRIMARY KEY NOT NULL,
	`display_name` text NOT NULL,
	`access_client_id` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `servers_access_client_id_unique` ON `servers` (`access_client_id`);