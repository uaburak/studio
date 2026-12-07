CREATE TABLE `directory_accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`google_sub` text NOT NULL,
	`email` text NOT NULL,
	`name` text DEFAULT '' NOT NULL,
	`picture_url` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `directory_accounts_sub_unique` ON `directory_accounts` (`google_sub`);--> statement-breakpoint
CREATE TABLE `directory_computers` (
	`id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`install_hash` text NOT NULL,
	`name` text NOT NULL,
	`platform` text NOT NULL,
	`mac_id` text,
	`routes` text NOT NULL,
	`tunnel_slug` text,
	`tunnel_id` text,
	`tunnel_hostname` text,
	`tunnel_dns_record_id` text,
	`last_seen_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `directory_accounts`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "directory_computers_platform_check" CHECK("directory_computers"."platform" in ('macos', 'windows', 'linux'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `directory_computers_install_unique` ON `directory_computers` (`install_hash`);--> statement-breakpoint
CREATE INDEX `directory_computers_account_idx` ON `directory_computers` (`account_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `directory_login_flows` (
	`id` text PRIMARY KEY NOT NULL,
	`state_hash` text NOT NULL,
	`google_verifier` text NOT NULL,
	`nonce` text NOT NULL,
	`app_redirect` text NOT NULL,
	`app_state` text NOT NULL,
	`app_challenge` text NOT NULL,
	`used_at` integer,
	`code_hash` text,
	`account_id` text,
	`code_expires_at` integer,
	`code_used_at` integer,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `directory_accounts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `directory_login_flows_state_unique` ON `directory_login_flows` (`state_hash`);--> statement-breakpoint
CREATE UNIQUE INDEX `directory_login_flows_code_unique` ON `directory_login_flows` (`code_hash`);--> statement-breakpoint
CREATE INDEX `directory_login_flows_expires_idx` ON `directory_login_flows` (`expires_at`);--> statement-breakpoint
CREATE TABLE `directory_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`token_hash` text NOT NULL,
	`kind` text NOT NULL,
	`computer_id` text,
	`device_name` text,
	`created_at` integer NOT NULL,
	`last_used_at` integer,
	`expires_at` integer NOT NULL,
	`revoked_at` integer,
	FOREIGN KEY (`account_id`) REFERENCES `directory_accounts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`computer_id`) REFERENCES `directory_computers`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "directory_sessions_kind_check" CHECK("directory_sessions"."kind" in ('computer', 'phone'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `directory_sessions_token_unique` ON `directory_sessions` (`token_hash`);--> statement-breakpoint
CREATE INDEX `directory_sessions_account_idx` ON `directory_sessions` (`account_id`);--> statement-breakpoint
CREATE TABLE `pairing_ticket_uses` (
	`jti` text PRIMARY KEY NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `pairing_ticket_uses_expires_idx` ON `pairing_ticket_uses` (`expires_at`);--> statement-breakpoint
ALTER TABLE `devices` ADD `directory_account_id` text;