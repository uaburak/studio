ALTER TABLE `agent_runs` ADD `scope_user_id` text;--> statement-breakpoint
ALTER TABLE `ai_usage` ADD `brand_id` text;--> statement-breakpoint
CREATE INDEX `ai_usage_brand_time_idx` ON `ai_usage` (`brand_id`,`occurred_at`);--> statement-breakpoint
ALTER TABLE `brands` ADD `ai_monthly_cap_usd` real;