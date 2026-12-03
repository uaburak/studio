CREATE TABLE `oauth_flows` (
	`id` text PRIMARY KEY NOT NULL,
	`state_hash` text NOT NULL,
	`platform` text NOT NULL,
	`brand_id` text NOT NULL,
	`user_id` text NOT NULL,
	`client_id` text NOT NULL,
	`redirect_uri` text NOT NULL,
	`secret_ciphertext` text,
	`secret_iv` text,
	`secret_key_version` integer,
	`token_ciphertext` text,
	`token_iv` text,
	`token_key_version` integer,
	`token_expires_at` integer,
	`long_lived` integer DEFAULT false NOT NULL,
	`pages` text DEFAULT '[]' NOT NULL,
	`missing_scopes` text DEFAULT '[]' NOT NULL,
	`connected_account_ids` text DEFAULT '[]' NOT NULL,
	`status` text NOT NULL,
	`error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`brand_id`) REFERENCES `brands`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "oauth_flows_platform_check" CHECK("oauth_flows"."platform" in ('meta', 'linkedin')),
	CONSTRAINT "oauth_flows_status_check" CHECK("oauth_flows"."status" in ('pending', 'exchanging', 'ready', 'connected', 'failed', 'cancelled'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `oauth_flows_state_hash_unique` ON `oauth_flows` (`state_hash`);--> statement-breakpoint
CREATE INDEX `oauth_flows_expires_idx` ON `oauth_flows` (`expires_at`);