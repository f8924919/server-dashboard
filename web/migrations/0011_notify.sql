CREATE TABLE `alerts` (
	`server_id` text NOT NULL,
	`kind` text NOT NULL,
	`target` text NOT NULL,
	`open` integer NOT NULL,
	`since` text NOT NULL,
	`good_at` text,
	`told` integer NOT NULL,
	`sent_at` text,
	`suppressed` integer NOT NULL,
	PRIMARY KEY(`server_id`, `kind`, `target`)
);
--> statement-breakpoint
CREATE TABLE `notify_state` (
	`id` integer PRIMARY KEY NOT NULL,
	`started_at` text NOT NULL,
	`last_run_at` text NOT NULL,
	`last_sent_at` text,
	`digest_date` text NOT NULL,
	`error` text,
	`unconfirmed` integer NOT NULL,
	`next_send_at` text,
	`webhook` text NOT NULL,
	`blocked` integer NOT NULL,
	CONSTRAINT "notify_state_single_row" CHECK("notify_state"."id" = 1)
);
--> statement-breakpoint
ALTER TABLE `servers` ADD `notify` text DEFAULT 'all' NOT NULL;