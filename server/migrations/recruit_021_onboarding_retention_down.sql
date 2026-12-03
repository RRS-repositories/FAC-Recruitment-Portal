-- Undo recruit_021 — remove the deleted-documents marker.
--
-- Safe to run: it destroys no candidate data. What it does lose is the record
-- that a deletion happened, which is exactly why the audit trail is written
-- independently of this column. `recruit_audit` keeps an
-- `onboarding_documents_deleted` entry per sweep, so rolling this back loses
-- the convenient flag, not the evidence.
--
-- One consequence worth knowing before running it: with the column gone, a
-- record whose documents were already deleted looks like one where nothing
-- was ever submitted. Re-applying recruit_021 does not restore the marks.

ALTER TABLE recruit_onboarding
  DROP COLUMN IF EXISTS documents_deleted_at;
