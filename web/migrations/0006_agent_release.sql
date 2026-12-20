CREATE TABLE `agent_release` (
	`id` integer PRIMARY KEY NOT NULL,
	`version` text,
	`published_at` text,
	`ok_at` text,
	`checked_at` text NOT NULL,
	`error` text,
	CONSTRAINT "agent_release_single_row" CHECK("agent_release"."id" = 1)
);
