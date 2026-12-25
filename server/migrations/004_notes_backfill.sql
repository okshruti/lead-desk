-- Migration 003 copied body into content only where content was already
-- filled, so existing notes stayed empty. 003 already ran in production,
-- so repair the data here instead of editing it.
UPDATE notes SET content = body WHERE content IS NULL;
