-- Roles and permissions (2026-12-14, "Roller ve yetkiler"). A role belongs to one side: the agency
-- (`member` accounts) or the customer (`client` accounts); `permissions` is JSON text (area id →
-- the actions allowed, contract roles.ts). `users.role_id` null = the side's built-in role.
CREATE TABLE `roles` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`kind` text NOT NULL,
	`system` integer DEFAULT 0 NOT NULL,
	`permissions` text DEFAULT '{}' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "roles_kind_check" CHECK("roles"."kind" in ('member', 'client'))
);
--> statement-breakpoint
CREATE INDEX `roles_tenant_idx` ON `roles` (`tenant_id`,`kind`);--> statement-breakpoint
INSERT INTO `roles` (`id`, `tenant_id`, `name`, `description`, `kind`, `system`, `permissions`, `created_at`, `updated_at`)
SELECT 'role-admin', `id`, 'Admin', 'Verilen markalarda her şeyi yapar.', 'member', 1,
  '{"posts":["view","create","edit","publish","delete"],"plans":["view","create","edit","publish","delete"],"chat":["view","create","edit","delete"],"media":["view","create","edit","delete"],"brand":["view","create","edit","delete"],"comments":["view","create","edit","delete"],"accounts":["view","create","edit","delete"],"performance":["view"]}',
  CAST(strftime('%s', 'now') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM `tenants` WHERE `id` = '00000000-0000-7000-8000-000000000001';--> statement-breakpoint
INSERT INTO `roles` (`id`, `tenant_id`, `name`, `description`, `kind`, `system`, `permissions`, `created_at`, `updated_at`)
SELECT 'role-client', `id`, 'Müşteri', 'Postları görür, onaylar, değişiklik ister, ajansla yazışır.', 'client', 1,
  '{"posts":["view","edit","publish"],"comments":["view","create"],"chat":["view","create"],"uploads":["view","create"],"performance":["view"]}',
  CAST(strftime('%s', 'now') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM `tenants` WHERE `id` = '00000000-0000-7000-8000-000000000001';--> statement-breakpoint
ALTER TABLE `users` ADD `role_id` text REFERENCES roles(id) ON DELETE SET NULL;
