-- Undo recruit_020 — back to a decision with no documents attached to it.
--
-- Destructive: every submitted bank detail and every reference to an uploaded
-- ID goes. The FILES themselves are not touched by this — they live under
-- CANDIDATE_DOCS_DIR and nothing in a migration should be deleting from a
-- disk. Removing this migration therefore strands them, which is the right
-- way round: a rollback that silently destroyed documents would be worse than
-- one that leaves them to be swept up deliberately.
--
-- The onboarding rows and their stages survive, so who was selected and who
-- was not is still on record.

DROP INDEX IF EXISTS idx_recruit_onboarding_doc_expiry;
DROP INDEX IF EXISTS idx_recruit_onboarding_doc_token;

ALTER TABLE recruit_onboarding
  DROP COLUMN IF EXISTS reminder_sent_at;

ALTER TABLE recruit_onboarding
  DROP COLUMN IF EXISTS resubmit_requested_at;

ALTER TABLE recruit_onboarding
  DROP COLUMN IF EXISTS resubmit_reason;

ALTER TABLE recruit_onboarding
  DROP COLUMN IF EXISTS documents_approved_by;

ALTER TABLE recruit_onboarding
  DROP COLUMN IF EXISTS documents_approved_at;

ALTER TABLE recruit_onboarding
  DROP COLUMN IF EXISTS documents_submitted_at;

ALTER TABLE recruit_onboarding
  DROP COLUMN IF EXISTS bank_details;

ALTER TABLE recruit_onboarding
  DROP COLUMN IF EXISTS bank_name;

ALTER TABLE recruit_onboarding
  DROP COLUMN IF EXISTS bank_holder_name;

ALTER TABLE recruit_onboarding
  DROP COLUMN IF EXISTS id_document_size_bytes;

ALTER TABLE recruit_onboarding
  DROP COLUMN IF EXISTS id_document_mime;

ALTER TABLE recruit_onboarding
  DROP COLUMN IF EXISTS id_document_key;

ALTER TABLE recruit_onboarding
  DROP COLUMN IF EXISTS doc_token_expires_at;

ALTER TABLE recruit_onboarding
  DROP COLUMN IF EXISTS doc_token_hash;
