CREATE TABLE `client_feedback` (
	`id` text PRIMARY KEY NOT NULL,
	`content_id` text NOT NULL,
	`brand_id` text NOT NULL,
	`version_id` text,
	`user_id` text,
	`author_kind` text NOT NULL,
	`author_name` text NOT NULL,
	`kind` text NOT NULL,
	`body` text NOT NULL,
	`slide_index` integer,
	`x` real,
	`y` real,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`content_id`) REFERENCES `contents`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`brand_id`) REFERENCES `brands`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`version_id`) REFERENCES `content_versions`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "client_feedback_author_check" CHECK("client_feedback"."author_kind" in ('client', 'agency')),
	CONSTRAINT "client_feedback_kind_check" CHECK("client_feedback"."kind" in ('comment', 'changes_requested', 'approved'))
);
--> statement-breakpoint
CREATE INDEX `client_feedback_content_idx` ON `client_feedback` (`content_id`,`id`);--> statement-breakpoint
CREATE INDEX `client_feedback_brand_idx` ON `client_feedback` (`brand_id`,`id`);--> statement-breakpoint
CREATE TABLE `client_shares` (
	`content_id` text PRIMARY KEY NOT NULL,
	`brand_id` text NOT NULL,
	`version_id` text NOT NULL,
	`content_hash` text NOT NULL,
	`mode` text NOT NULL,
	`state` text NOT NULL,
	`title` text,
	`message` text,
	`shared_at` integer NOT NULL,
	`shared_by` text,
	`decided_at` integer,
	`decided_by` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`content_id`) REFERENCES `contents`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`brand_id`) REFERENCES `brands`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`version_id`) REFERENCES `content_versions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`decided_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "client_shares_mode_check" CHECK("client_shares"."mode" in ('approval', 'info')),
	CONSTRAINT "client_shares_state_check" CHECK("client_shares"."state" in ('pending', 'approved', 'changes_requested'))
);
--> statement-breakpoint
CREATE INDEX `client_shares_brand_idx` ON `client_shares` (`brand_id`,`shared_at`);--> statement-breakpoint
CREATE INDEX `client_shares_version_idx` ON `client_shares` (`version_id`);--> statement-breakpoint
CREATE TABLE `client_uploads` (
	`asset_id` text PRIMARY KEY NOT NULL,
	`brand_id` text NOT NULL,
	`user_id` text,
	`note` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`asset_id`) REFERENCES `assets`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`brand_id`) REFERENCES `brands`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `client_uploads_brand_idx` ON `client_uploads` (`brand_id`,`created_at`);