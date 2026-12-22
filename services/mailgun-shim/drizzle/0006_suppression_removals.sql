CREATE TABLE `suppression_removals` (
	`domain` text NOT NULL,
	`recipient` text NOT NULL,
	`removed_at` real NOT NULL,
	PRIMARY KEY(`domain`, `recipient`)
);--> statement-breakpoint
ALTER TABLE `events` ADD `queue_id` text;--> statement-breakpoint
CREATE INDEX `idx_events_recipient_time` ON `events` (`domain`,`recipient`,`timestamp`);
