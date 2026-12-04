CREATE TABLE `mac_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`brand_id` text NOT NULL,
	`kind` text NOT NULL,
	`payload` text NOT NULL,
	`requested_by` text,
	`requested_by_kind` text NOT NULL,
	`conversation_id` text,
	`status` text DEFAULT 'queued' NOT NULL,
	`job_id` text,
	`content_id` text,
	`error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`brand_id`) REFERENCES `brands`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`requested_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "mac_requests_kind_check" CHECK("mac_requests"."kind" in ('content.generate')),
	CONSTRAINT "mac_requests_status_check" CHECK("mac_requests"."status" in ('queued', 'accepted', 'done', 'failed', 'cancelled')),
	CONSTRAINT "mac_requests_author_check" CHECK("mac_requests"."requested_by_kind" in ('client', 'member', 'owner'))
);
--> statement-breakpoint
CREATE INDEX `mac_requests_updated_idx` ON `mac_requests` (`updated_at`);--> statement-breakpoint
CREATE INDEX `mac_requests_brand_idx` ON `mac_requests` (`brand_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `mirror_marks` (
	`table_name` text NOT NULL,
	`row_id` text NOT NULL,
	`stamp` integer NOT NULL,
	PRIMARY KEY(`table_name`, `row_id`)
);
--> statement-breakpoint
CREATE TABLE `mirror_tokens` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text DEFAULT '00000000-0000-7000-8000-000000000001' NOT NULL,
	`name` text NOT NULL,
	`token_hash` text NOT NULL,
	`created_by` text,
	`created_at` integer NOT NULL,
	`last_seen_at` integer,
	`revoked_at` integer,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mirror_tokens_token_hash_unique` ON `mirror_tokens` (`token_hash`);--> statement-breakpoint
ALTER TABLE `publishing_settings` ADD `mirror_url` text;--> statement-breakpoint
ALTER TABLE `publishing_settings` ADD `mirror_token_ciphertext` text;--> statement-breakpoint
ALTER TABLE `publishing_settings` ADD `mirror_token_iv` text;--> statement-breakpoint
ALTER TABLE `publishing_settings` ADD `mirror_token_key_version` integer;--> statement-breakpoint
ALTER TABLE `publishing_settings` ADD `mirror_push_cursor` text;--> statement-breakpoint
ALTER TABLE `publishing_settings` ADD `mirror_pull_cursor` text;--> statement-breakpoint
ALTER TABLE `publishing_settings` ADD `mirror_last_at` integer;--> statement-breakpoint
ALTER TABLE `publishing_settings` ADD `mirror_last_ok` integer;--> statement-breakpoint
ALTER TABLE `publishing_settings` ADD `mirror_last_error` text;--> statement-breakpoint
ALTER TABLE `schedules` ADD `rev` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `schedules` ADD `rev_at` integer;--> statement-breakpoint
ALTER TABLE `schedules` ADD `rev_source` text;--> statement-breakpoint
CREATE INDEX `schedules_updated_idx` ON `schedules` (`updated_at`);--> statement-breakpoint
CREATE INDEX `client_feedback_created_idx` ON `client_feedback` (`created_at`);--> statement-breakpoint
CREATE INDEX `client_shares_updated_idx` ON `client_shares` (`updated_at`);--> statement-breakpoint
CREATE INDEX `client_uploads_created_idx` ON `client_uploads` (`created_at`);--> statement-breakpoint
CREATE INDEX `messages_updated_idx` ON `messages` (`updated_at`);