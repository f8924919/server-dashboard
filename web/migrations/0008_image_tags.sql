CREATE TABLE `image_tags` (
	`ref` text PRIMARY KEY NOT NULL,
	`newer` text,
	`comparable` integer NOT NULL,
	`cursor` text,
	`ok_at` text,
	`checked_at` text NOT NULL,
	`error` text
);
