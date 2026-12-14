-- recruit_023 — a role's interview hours override the default, field by field.
--
-- Since recruit_018 a role can have a booking rule of its own, but that row is
-- a full copy of the default: move the default lunch and the India roles keep
-- the old one, because their row carries its own. Decided 4 Dec 2026: there
-- is ONE default, and a role sets only what is different about it. Everything
-- a role leaves unset it takes from the default, and follows the default when
-- the default changes.
--
-- So on a role's row the rule fields may now be NULL, meaning "the default's".
-- The default row must still be complete -- every role falls back to it.
--
-- Also: the last date a candidate may book (`bookable_until`), optional, on
-- the default or on a role. Booking always starts from now; this is only the
-- far end. NULL is no limit beyond max_days_ahead.
--
-- NO ROW IS CHANGED. The India rows keep every value they hold, as their own,
-- and so do not follow the default until somebody sets a field to "Default"
-- on the Settings screen. That is deliberate: production books exactly the
-- same slots before and after, and code from before this migration -- still
-- running until the restart, or put back by a rollback -- finds its rows as
-- it left them rather than NULLs it cannot read.
--
-- No COMMENT ON COLUMN, and no JOIN ... ON: the CRM's migration runner reads
-- `ON <word>` as naming an object (see runnerGuard.test.js).

ALTER TABLE recruit_availability_rules
  ALTER COLUMN weekdays DROP NOT NULL,
  ALTER COLUMN day_start DROP NOT NULL,
  ALTER COLUMN day_end DROP NOT NULL,
  ALTER COLUMN slot_minutes DROP NOT NULL,
  ALTER COLUMN buffer_minutes DROP NOT NULL,
  ALTER COLUMN min_notice_hours DROP NOT NULL,
  ALTER COLUMN max_days_ahead DROP NOT NULL,
  ALTER COLUMN blocks DROP NOT NULL;

-- No default value: adding a nullable column without one changes no row and
-- does not rewrite the table.
ALTER TABLE recruit_availability_rules
  ADD COLUMN IF NOT EXISTS bookable_until date;

-- The default row stays complete.
ALTER TABLE recruit_availability_rules
  DROP CONSTRAINT IF EXISTS recruit_rules_default_complete;
ALTER TABLE recruit_availability_rules
  ADD CONSTRAINT recruit_rules_default_complete CHECK (
    role IS NOT NULL OR (
      weekdays IS NOT NULL AND day_start IS NOT NULL AND day_end IS NOT NULL
      AND slot_minutes IS NOT NULL AND buffer_minutes IS NOT NULL
      AND min_notice_hours IS NOT NULL AND max_days_ahead IS NOT NULL
      AND blocks IS NOT NULL
    )
  );

-- No "at least one working day" check: a role with no working days ('{}') is
-- how production closes a role to bookings (set by hand and by the
-- booking-window cron). Such a check rejected that live row on 14 Dec 2026, so
-- the migration rolled back. The Settings screen still refuses to save an
-- empty list; the database leaves "closed" possible.
ALTER TABLE recruit_availability_rules
  DROP CONSTRAINT IF EXISTS recruit_rules_weekdays_not_empty;
