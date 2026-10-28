CREATE TABLE `budget` (
	`day` text NOT NULL,
	`kind` text NOT NULL,
	`runs` integer DEFAULT 0 NOT NULL,
	`tokens` integer DEFAULT 0 NOT NULL,
	`usd` real DEFAULT 0 NOT NULL,
	PRIMARY KEY(`day`, `kind`)
);
--> statement-breakpoint
CREATE TABLE `deliveries` (
	`delivery_id` text PRIMARY KEY NOT NULL,
	`event` text,
	`action` text,
	`repo` text,
	`hook_id` text,
	`sender` text,
	`received_at` integer NOT NULL,
	`outcome` text NOT NULL,
	`reason` text,
	`via` text
);
--> statement-breakpoint
CREATE TABLE `issue_state` (
	`repo` text NOT NULL,
	`number` integer NOT NULL,
	`intent` text,
	`confidence` real,
	`body_hash` text,
	`triaged_at` integer,
	PRIMARY KEY(`repo`, `number`)
);
--> statement-breakpoint
CREATE TABLE `job_events` (
	`job_id` text NOT NULL,
	`seq` integer NOT NULL,
	`ts` integer NOT NULL,
	`kind` text NOT NULL,
	`detail` text,
	PRIMARY KEY(`job_id`, `seq`)
);
--> statement-breakpoint
CREATE TABLE `jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`delivery_id` text,
	`kind` text NOT NULL,
	`repo` text NOT NULL,
	`target_number` integer NOT NULL,
	`head_sha` text,
	`dedupe_key` text NOT NULL,
	`priority` integer NOT NULL,
	`status` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`reason` text,
	`payload` text NOT NULL,
	`session_id` text,
	`directory` text,
	`branch` text,
	`created_at` integer NOT NULL,
	`started_at` integer,
	`finished_at` integer,
	`error` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `jobs_dedupe` ON `jobs` (`dedupe_key`,`status`) WHERE status in ('queued', 'running', 'succeeded');--> statement-breakpoint
CREATE INDEX `jobs_status_priority` ON `jobs` (`status`,"priority" desc,`created_at`);