-- SPEC-129 Q2, ADR 0016: `artifact_search`, a derived FTS5 index (tokenizer `trigram`, a
-- case-insensitive substring match from 3 characters) over each artifact's name, slug,
-- description, tags and the files of its chosen version (`source_version_id`). One row per
-- artifact, `rowid` = the artifact's rowid. Triggers keep it in sync, so no writer can forget it.
-- The first statement is drizzle-kit's; the rest is hand-written (Drizzle cannot model virtual
-- tables or triggers).
--
-- `tags` is the decoded tags joined by a line feed, never the JSON text, so a search never matches
-- `[`, `"`, `,` or an escape backslash. `content` is the chosen version's files joined by a line
-- feed. A stored file may hold U+0000, and FTS5 stops indexing a value there (SQLite's replace()
-- on text stops at it too), so the NUL is replaced in the JSON text, where it is the escape
-- `\u0000`, before json_extract decodes it: it is indexed as U+FFFD and the text after it stays
-- searchable. An escaped backslash `\\` is set aside first as char(1), which JSON text never holds
-- raw, so a file holding the six characters `\u0000` (JSON `\\u0000`) is indexed as written. A query never holds a control character (the list refuses one), so it never matches
-- across two tags or two files.
--
-- Rollback (the index is derived, nothing is lost): in one transaction, drop the five triggers
-- FIRST, then the table and the index, then forget the migration. Dropping only the table would
-- leave triggers that make every artifact write fail.
--   DROP TRIGGER `artifact_search_artifact_insert`;
--   DROP TRIGGER `artifact_search_artifact_update`;
--   DROP TRIGGER `artifact_search_artifact_delete`;
--   DROP TRIGGER `artifact_search_version_insert`;
--   DROP TRIGGER `artifact_search_version_update`;
--   DROP TABLE `artifact_search`;
--   DROP INDEX `artifacts_source_version_idx`;
--   DELETE FROM `__drizzle_migrations` WHERE `created_at` = (SELECT max(`created_at`) FROM `__drizzle_migrations`);
CREATE INDEX `artifacts_source_version_idx` ON `artifacts` (`source_version_id`);--> statement-breakpoint
CREATE VIRTUAL TABLE `artifact_search` USING fts5(`name`, `slug`, `description`, `tags`, `content`, tokenize = 'trigram');--> statement-breakpoint
CREATE TRIGGER `artifact_search_artifact_insert` AFTER INSERT ON `artifacts` BEGIN
  INSERT INTO `artifact_search` (`rowid`, `name`, `slug`, `description`, `tags`, `content`)
  VALUES (
    NEW.`rowid`, NEW.`name`, NEW.`slug`, NEW.`description`,
    (SELECT group_concat(`value`, char(10)) FROM json_each(NEW.`tags`)),
    (SELECT group_concat(json_extract(`f`.`value`, '$.content'), char(10))
     FROM `artifact_versions` `v`, json_each(replace(replace(replace(`v`.`files`, '\\', char(1)), '\u0000', '\ufffd'), char(1), '\\')) `f`
     WHERE `v`.`id` = NEW.`source_version_id`)
  );
END;--> statement-breakpoint
-- A rescan writes the source fields of every artifact it sees, usually unchanged: only a real
-- change re-indexes the row.
CREATE TRIGGER `artifact_search_artifact_update`
AFTER UPDATE OF `name`, `slug`, `description`, `tags`, `source_version_id` ON `artifacts`
WHEN OLD.`name` IS NOT NEW.`name` OR OLD.`slug` IS NOT NEW.`slug`
  OR OLD.`description` IS NOT NEW.`description` OR OLD.`tags` IS NOT NEW.`tags`
  OR OLD.`source_version_id` IS NOT NEW.`source_version_id`
BEGIN
  DELETE FROM `artifact_search` WHERE `rowid` = OLD.`rowid`;
  INSERT INTO `artifact_search` (`rowid`, `name`, `slug`, `description`, `tags`, `content`)
  VALUES (
    NEW.`rowid`, NEW.`name`, NEW.`slug`, NEW.`description`,
    (SELECT group_concat(`value`, char(10)) FROM json_each(NEW.`tags`)),
    (SELECT group_concat(json_extract(`f`.`value`, '$.content'), char(10))
     FROM `artifact_versions` `v`, json_each(replace(replace(replace(`v`.`files`, '\\', char(1)), '\u0000', '\ufffd'), char(1), '\\')) `f`
     WHERE `v`.`id` = NEW.`source_version_id`)
  );
END;--> statement-breakpoint
CREATE TRIGGER `artifact_search_artifact_delete` AFTER DELETE ON `artifacts` BEGIN
  DELETE FROM `artifact_search` WHERE `rowid` = OLD.`rowid`;
END;--> statement-breakpoint
-- A version inserted after its artifact already points at it, or a future writer that edits a
-- version's files: re-index every artifact whose chosen version it is (versions are immutable
-- today; the index must not depend on it). `artifacts_source_version_idx` keeps the lookup cheap.
CREATE TRIGGER `artifact_search_version_insert` AFTER INSERT ON `artifact_versions` BEGIN
  UPDATE `artifact_search`
  SET `content` = (
    SELECT group_concat(json_extract(`f`.`value`, '$.content'), char(10))
    FROM json_each(replace(replace(replace(NEW.`files`, '\\', char(1)), '\u0000', '\ufffd'), char(1), '\\')) `f`
  )
  WHERE `rowid` IN (SELECT `rowid` FROM `artifacts` WHERE `source_version_id` = NEW.`id`);
END;--> statement-breakpoint
CREATE TRIGGER `artifact_search_version_update` AFTER UPDATE OF `files` ON `artifact_versions`
WHEN OLD.`files` IS NOT NEW.`files`
BEGIN
  UPDATE `artifact_search`
  SET `content` = (
    SELECT group_concat(json_extract(`f`.`value`, '$.content'), char(10))
    FROM json_each(replace(replace(replace(NEW.`files`, '\\', char(1)), '\u0000', '\ufffd'), char(1), '\\')) `f`
  )
  WHERE `rowid` IN (SELECT `rowid` FROM `artifacts` WHERE `source_version_id` = NEW.`id`);
END;--> statement-breakpoint
-- Backfill every existing artifact with the same expressions.
INSERT INTO `artifact_search` (`rowid`, `name`, `slug`, `description`, `tags`, `content`)
SELECT
  `a`.`rowid`, `a`.`name`, `a`.`slug`, `a`.`description`,
  (SELECT group_concat(`value`, char(10)) FROM json_each(`a`.`tags`)),
  (SELECT group_concat(json_extract(`f`.`value`, '$.content'), char(10))
   FROM `artifact_versions` `v`, json_each(replace(replace(replace(`v`.`files`, '\\', char(1)), '\u0000', '\ufffd'), char(1), '\\')) `f`
   WHERE `v`.`id` = `a`.`source_version_id`)
FROM `artifacts` `a`;
