ALTER TABLE `client_shares` ADD `decision_source` text;--> statement-breakpoint
ALTER TABLE `client_shares` ADD `decision_note` text;--> statement-breakpoint
ALTER TABLE `client_shares` ADD `decided_by_label` text;--> statement-breakpoint
ALTER TABLE `client_shares` ADD `hidden` integer DEFAULT false NOT NULL;