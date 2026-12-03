CREATE TABLE `music_notices` (
	`brand_id` text PRIMARY KEY NOT NULL,
	`empty_notice_at` integer NOT NULL,
	FOREIGN KEY (`brand_id`) REFERENCES `brands`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `music_tracks` (
	`id` text PRIMARY KEY NOT NULL,
	`brand_id` text,
	`asset_id` text NOT NULL,
	`title` text NOT NULL,
	`moods` text NOT NULL,
	`tempo` text,
	`bpm` real,
	`duration_ms` integer,
	`license` text DEFAULT '' NOT NULL,
	`origin` text NOT NULL,
	`analysis_status` text NOT NULL,
	`analysis_note` text,
	`analyzed_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`brand_id`) REFERENCES `brands`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`asset_id`) REFERENCES `assets`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "music_tracks_tempo_check" CHECK("music_tracks"."tempo" is null or "music_tracks"."tempo" in ('slow', 'medium', 'fast')),
	CONSTRAINT "music_tracks_origin_check" CHECK("music_tracks"."origin" in ('upload', 'generated')),
	CONSTRAINT "music_tracks_analysis_check" CHECK("music_tracks"."analysis_status" in ('pending', 'done', 'failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `music_tracks_asset_unique` ON `music_tracks` (`asset_id`);--> statement-breakpoint
CREATE INDEX `music_tracks_brand_idx` ON `music_tracks` (`brand_id`,`id`);--> statement-breakpoint
ALTER TABLE `ai_settings` ADD `music_generation` integer DEFAULT false NOT NULL;