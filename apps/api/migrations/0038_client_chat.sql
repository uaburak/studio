ALTER TABLE `conversations` ADD `audience` text DEFAULT 'owner' NOT NULL;--> statement-breakpoint
ALTER TABLE `conversations` ADD `client_user_id` text REFERENCES users(id) ON UPDATE no action ON DELETE set null;--> statement-breakpoint
ALTER TABLE `conversations` ADD `client_waiting_at` integer;--> statement-breakpoint
CREATE INDEX `conversations_audience_brand_idx` ON `conversations` (`audience`,`brand_id`,`last_activity_at`,`id`);--> statement-breakpoint
ALTER TABLE `messages` ADD `author_kind` text;--> statement-breakpoint
ALTER TABLE `messages` ADD `author_user_id` text REFERENCES users(id) ON UPDATE no action ON DELETE set null;