CREATE TABLE `image_checks` (
	`ref` text NOT NULL,
	`arch` text NOT NULL,
	`head_digest` text,
	`head_at` text,
	`platform_digest` text,
	`platform_of` text,
	`config_digest` text,
	`checked_at` text,
	`error` text,
	`seen_at` text NOT NULL,
	PRIMARY KEY(`ref`, `arch`)
);
--> statement-breakpoint
CREATE INDEX `image_checks_checked_idx` ON `image_checks` (`checked_at`);--> statement-breakpoint
CREATE INDEX `image_checks_seen_idx` ON `image_checks` (`seen_at`);--> statement-breakpoint
CREATE TABLE `manifest_platforms` (
	`repo` text NOT NULL,
	`digest` text NOT NULL,
	`arch` text NOT NULL,
	`status` text NOT NULL,
	`platform_digest` text,
	`fetched_at` text NOT NULL,
	`seen_at` text NOT NULL,
	PRIMARY KEY(`repo`, `digest`, `arch`)
);
--> statement-breakpoint
CREATE INDEX `manifest_platforms_seen_idx` ON `manifest_platforms` (`seen_at`);