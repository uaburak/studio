ALTER TABLE `brand_products` ADD `label_text` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `brand_products` ADD `label_source` text;--> statement-breakpoint
ALTER TABLE `brand_products` ADD `label_read_at` integer;--> statement-breakpoint
ALTER TABLE `brand_products` ADD `label_colors` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `brand_products` ADD `packaging` text DEFAULT 'unknown' NOT NULL;--> statement-breakpoint
ALTER TABLE `brand_products` ADD `photo_kind` text DEFAULT 'unknown' NOT NULL;--> statement-breakpoint
ALTER TABLE `brand_products` ADD `net_quantity` text DEFAULT '' NOT NULL;