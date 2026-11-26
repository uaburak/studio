CREATE TABLE `worker_tokens` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text DEFAULT '00000000-0000-7000-8000-000000000001' NOT NULL,
	`name` text NOT NULL,
	`token_hash` text NOT NULL,
	`created_by` text,
	`created_at` integer NOT NULL,
	`last_seen_at` integer,
	`revoked_at` integer,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `worker_tokens_token_hash_unique` ON `worker_tokens` (`token_hash`);--> statement-breakpoint
CREATE INDEX `worker_tokens_tenant_idx` ON `worker_tokens` (`tenant_id`,`created_at`);