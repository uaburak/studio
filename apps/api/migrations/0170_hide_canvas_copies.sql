-- Canvas saves used to store every picture on the canvas again as `tuval-gorseli.*`, also when the
-- brand had the same file already (the AI picture that was just placed), and with it the paint's
-- low-res copy (≤ 512 px). Both showed in the brand's media next to the picture itself. The files
-- stay (posts' canvas documents refer to them); they only leave the media list
-- (lib/asset-library.ts: generated files named `tuval-kopya.*` / `tuval-onizleme.*`).
--
-- 1. A canvas picture whose bytes an older file of the brand already has.
UPDATE `assets` SET
	`source` = 'generated',
	`original_filename` = replace(`original_filename`, 'tuval-gorseli.', 'tuval-kopya.')
WHERE `deleted_at` IS NULL AND `source` = 'upload' AND `original_filename` LIKE 'tuval-gorseli.%'
	AND EXISTS (
		SELECT 1 FROM `assets` o
		WHERE o.`brand_id` = `assets`.`brand_id` AND o.`sha256` = `assets`.`sha256`
			AND o.`id` < `assets`.`id` AND o.`deleted_at` IS NULL
	);--> statement-breakpoint
-- 2. A low-res copy: stored in the same save (within 5 s) as a picture at least ten times its size.
UPDATE `assets` SET
	`source` = 'generated',
	`original_filename` = replace(`original_filename`, 'tuval-gorseli.', 'tuval-onizleme.')
WHERE `deleted_at` IS NULL AND `source` = 'upload' AND `original_filename` LIKE 'tuval-gorseli.%'
	AND `bytes` < 200000
	AND EXISTS (
		SELECT 1 FROM `assets` b
		WHERE b.`brand_id` = `assets`.`brand_id` AND b.`id` <> `assets`.`id`
			AND abs(b.`created_at` - `assets`.`created_at`) < 5000
			AND b.`bytes` > `assets`.`bytes` * 10
			AND (b.`original_filename` LIKE 'tuval-%' OR b.`original_filename` LIKE 'ai-image-%')
	);
