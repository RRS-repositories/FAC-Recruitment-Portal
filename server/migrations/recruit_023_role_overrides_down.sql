-- Undo recruit_023 — role rows back to full copies of the default.
--
-- Every value a role inherited is written into its row first, so each role
-- keeps the hours it has at this moment; it simply stops following the
-- default afterwards. The last-bookable dates are dropped: before 023 there
-- was nowhere to keep them.

UPDATE recruit_availability_rules r
   SET weekdays         = COALESCE(r.weekdays, d.weekdays),
       day_start        = COALESCE(r.day_start, d.day_start),
       day_end          = COALESCE(r.day_end, d.day_end),
       slot_minutes     = COALESCE(r.slot_minutes, d.slot_minutes),
       buffer_minutes   = COALESCE(r.buffer_minutes, d.buffer_minutes),
       min_notice_hours = COALESCE(r.min_notice_hours, d.min_notice_hours),
       max_days_ahead   = COALESCE(r.max_days_ahead, d.max_days_ahead),
       blocks           = COALESCE(r.blocks, d.blocks),
       updated_at       = now()
  FROM recruit_availability_rules d
 WHERE r.role IS NOT NULL
   AND d.role IS NULL
   AND d.interviewer_id = r.interviewer_id;

-- A role row left incomplete (no default to copy from) cannot satisfy the
-- NOT NULLs below; such a row was never usable, since a role falls back to
-- the default.
DELETE FROM recruit_availability_rules
 WHERE role IS NOT NULL
   AND (weekdays IS NULL OR day_start IS NULL OR day_end IS NULL OR slot_minutes IS NULL
        OR buffer_minutes IS NULL OR min_notice_hours IS NULL OR max_days_ahead IS NULL
        OR blocks IS NULL);

ALTER TABLE recruit_availability_rules
  DROP CONSTRAINT IF EXISTS recruit_rules_weekdays_not_empty;
ALTER TABLE recruit_availability_rules
  DROP CONSTRAINT IF EXISTS recruit_rules_default_complete;
ALTER TABLE recruit_availability_rules
  DROP COLUMN IF EXISTS bookable_until;

ALTER TABLE recruit_availability_rules
  ALTER COLUMN weekdays SET NOT NULL,
  ALTER COLUMN day_start SET NOT NULL,
  ALTER COLUMN day_end SET NOT NULL,
  ALTER COLUMN slot_minutes SET NOT NULL,
  ALTER COLUMN buffer_minutes SET NOT NULL,
  ALTER COLUMN min_notice_hours SET NOT NULL,
  ALTER COLUMN max_days_ahead SET NOT NULL,
  ALTER COLUMN blocks SET NOT NULL;
