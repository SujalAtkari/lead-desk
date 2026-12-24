-- Restore note content for records affected by the previous migration.
UPDATE notes
SET content = body
WHERE content IS NULL;