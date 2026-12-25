-- A double tap sends the same submission_id twice. Remove exact
-- duplicates created before this fix, keeping the earliest lead,
-- then let the database itself reject a second insert.
DELETE FROM leads
WHERE submission_id IS NOT NULL
  AND id NOT IN (SELECT MIN(id) FROM leads WHERE submission_id IS NOT NULL GROUP BY submission_id);

CREATE UNIQUE INDEX IF NOT EXISTS leads_submission_id_unique
  ON leads (submission_id)
  WHERE submission_id IS NOT NULL;
