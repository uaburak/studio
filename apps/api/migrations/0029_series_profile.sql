CREATE TABLE `brand_series_profiles` (
	`brand_id` text PRIMARY KEY NOT NULL,
	`profile` text,
	`settings` text,
	`computed_at` integer,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`brand_id`) REFERENCES `brands`(`id`) ON UPDATE no action ON DELETE no action
);
