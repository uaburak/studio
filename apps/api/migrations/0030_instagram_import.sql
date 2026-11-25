CREATE TABLE `instagram_imports` (
	`social_account_id` text NOT NULL,
	`media_id` text NOT NULL,
	`brand_id` text NOT NULL,
	`content_id` text,
	`schedule_id` text,
	`media_type` text NOT NULL,
	`product_type` text,
	`permalink` text,
	`posted_at` integer NOT NULL,
	`asset_ids` text NOT NULL,
	`job_id` text,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`social_account_id`, `media_id`),
	FOREIGN KEY (`social_account_id`) REFERENCES `social_accounts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`brand_id`) REFERENCES `brands`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`content_id`) REFERENCES `contents`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`schedule_id`) REFERENCES `schedules`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `instagram_imports_brand_idx` ON `instagram_imports` (`brand_id`,`posted_at`);--> statement-breakpoint
CREATE INDEX `instagram_imports_content_idx` ON `instagram_imports` (`content_id`);