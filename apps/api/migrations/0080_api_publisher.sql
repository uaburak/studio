ALTER TABLE `schedules` ADD `publisher` text;--> statement-breakpoint
ALTER TABLE `schedules` ADD `publish_next_at` integer;--> statement-breakpoint
ALTER TABLE `schedules` ADD `publish_resumes` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `schedules` ADD `publish_media` text;--> statement-breakpoint
ALTER TABLE `schedules` ADD `publish_lease` text;--> statement-breakpoint
ALTER TABLE `schedules` ADD `publish_lease_until` integer;--> statement-breakpoint
ALTER TABLE `schedules` ADD `cloud_check_after` integer;--> statement-breakpoint
CREATE INDEX `schedules_publisher_idx` ON `schedules` (`publisher`,`status`,`publish_next_at`);