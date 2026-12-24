-- Preserve existing leads while clearing duplicate submission IDs.
-- Keep the submission ID on the oldest lead.
UPDATE leads
SET submission_id = NULL
WHERE submission_id IS NOT NULL
  AND id NOT IN (
    SELECT MIN(id)
    FROM leads
    WHERE submission_id IS NOT NULL
    GROUP BY submission_id
  );

-- Prevent duplicate leads for future form submissions.
-- NULL submission IDs remain allowed for older API clients.
CREATE UNIQUE INDEX idx_leads_submission_id
ON leads (submission_id)
WHERE submission_id IS NOT NULL;