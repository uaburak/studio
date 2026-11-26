CREATE TABLE `sync_tombstones` (
	`collection` text NOT NULL,
	`row_id` text NOT NULL,
	`scope_id` text,
	`deleted_at` integer NOT NULL,
	PRIMARY KEY(`collection`, `row_id`)
);
--> statement-breakpoint
CREATE INDEX `sync_tombstones_time_idx` ON `sync_tombstones` (`collection`,`deleted_at`);--> statement-breakpoint
ALTER TABLE `assets` ADD `updated_at` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE `assets` SET `updated_at` = coalesce(`deleted_at`, `created_at`);--> statement-breakpoint
CREATE INDEX `assets_brand_updated_idx` ON `assets` (`brand_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `agent_runs_updated_idx` ON `agent_runs` (`updated_at`);--> statement-breakpoint
CREATE INDEX `approval_requests_updated_idx` ON `approval_requests` (`updated_at`);--> statement-breakpoint
CREATE INDEX `asset_analyses_analyzed_idx` ON `asset_analyses` (`analyzed_at`);--> statement-breakpoint
CREATE INDEX `brand_products_brand_updated_idx` ON `brand_products` (`brand_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `brands_updated_idx` ON `brands` (`updated_at`);--> statement-breakpoint
CREATE INDEX `content_plans_brand_updated_idx` ON `content_plans` (`brand_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `contents_brand_updated_idx` ON `contents` (`brand_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `conversations_updated_idx` ON `conversations` (`updated_at`);--> statement-breakpoint
CREATE INDEX `plan_items_updated_idx` ON `plan_items` (`updated_at`);--> statement-breakpoint
CREATE INDEX `schedules_brand_updated_idx` ON `schedules` (`brand_id`,`updated_at`);