CREATE TABLE `customer_feedback` (
	`id` text PRIMARY KEY NOT NULL,
	`brand_id` text NOT NULL,
	`content_id` text,
	`parent_id` text,
	`author_kind` text NOT NULL,
	`author_name` text NOT NULL,
	`body` text NOT NULL,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`deleted` integer DEFAULT false NOT NULL,
	`reply_pending` integer DEFAULT false NOT NULL,
	`status_pending` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`received_at` integer NOT NULL,
	FOREIGN KEY (`brand_id`) REFERENCES `brands`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`content_id`) REFERENCES `contents`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `customer_feedback_content_idx` ON `customer_feedback` (`content_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `customer_feedback_brand_status_idx` ON `customer_feedback` (`brand_id`,`status`);--> statement-breakpoint
CREATE INDEX `customer_feedback_parent_idx` ON `customer_feedback` (`parent_id`);