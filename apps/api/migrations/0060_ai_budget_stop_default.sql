ALTER TABLE `ai_settings` ADD `stop_at_budget_set_at` integer;--> statement-breakpoint
-- U8: "Bütçe dolunca dur" is the default for the first budget unless the owner chose it before.
-- Stored values stay as they are; this only records which rows were chosen explicitly: a switch
-- that is on (the old default was off) or a change recorded in the audit log (0032 on).
UPDATE `ai_settings` SET `stop_at_budget_set_at` = coalesce(
	(SELECT max(`at`) FROM `audit_log` WHERE `action` = 'ai.budget' AND json_extract(`detail`, '$.stopAtBudget') IS NOT NULL),
	CASE WHEN `stop_at_budget` = 1 THEN `updated_at` END
) WHERE `stop_at_budget_set_at` IS NULL;
