CREATE TABLE `suppression_removals` (
	`domain` text NOT NULL,
	`recipient` text NOT NULL,
	`removed_at` real NOT NULL,
	PRIMARY KEY(`domain`, `recipient`)
);
