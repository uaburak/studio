ALTER TABLE `brands` ADD `series_consistency` text DEFAULT 'strict' NOT NULL;--> statement-breakpoint
ALTER TABLE `content_versions` ADD `design` text;