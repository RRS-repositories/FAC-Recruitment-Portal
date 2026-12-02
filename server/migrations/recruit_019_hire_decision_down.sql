-- Undo recruit_019 — back to a portal that stops at the interview.
--
-- Destructive: every recorded post-interview decision goes. Nothing else does
-- — interviews, applications and the audit trail are untouched, so the record
-- of WHO decided WHAT survives in recruit_audit even after the rows here are
-- gone. That is deliberate: undoing a feature should not erase the history of
-- how people were treated while it was live.

DROP INDEX IF EXISTS idx_recruit_onboarding_stage;
DROP INDEX IF EXISTS idx_recruit_onboarding_one_per_interview;

DROP TABLE IF EXISTS recruit_onboarding;

-- Dropped only after the table that uses it, or PostgreSQL refuses.
DROP TYPE IF EXISTS recruit_hire_stage;

ALTER TABLE recruit_interviews
  DROP COLUMN IF EXISTS not_selected_note;

ALTER TABLE recruit_interviews
  DROP COLUMN IF EXISTS not_selected_reason;
