-- recruit_020 — the documents a selected candidate submits.
--
-- Extends recruit_onboarding (recruit_019) rather than adding a table: there
-- is one onboarding record per interview and this is more of it, not a
-- different thing. Everything is additive and nullable with no defaults, so
-- adding it rewrites no row.
--
-- ── Why the bank fields are jsonb and not columns ───────────────────────────
--
-- Decided 2 Dec 2026. Only Sales collects documents today, and the intention
-- is that other roles follow -- but the difference between roles is the FIELDS,
-- not a flag. A South African hire gives an account number and a branch code;
-- an Indian hire gives an account number and an IFSC code.
--
-- As columns that means `bank_ifsc` sitting empty on every South African row,
-- `bank_branch_code` empty on every Indian one, and a migration + deploy + CRM
-- mirror every time a role with a new field is switched on. As jsonb, turning
-- a role on is one entry in lib/onboarding/roles.js and nothing here changes.
--
-- The shape is still enforced -- by that registry and the server, which accept
-- only the fields a role declares -- so a typo'd field name never reaches this
-- column either way. What jsonb gives up is Postgres checking that for us; it
-- was already being checked one layer up.
--
-- ── Why the stable fields are NOT in the jsonb ──────────────────────────────
--
-- `bank_holder_name` and `bank_name` are columns because every role has them,
-- a manager reads them at a glance, and neither is encrypted. Only the
-- varying, encrypted fields go in the document. Hybrid on purpose: the stable
-- things typed, the role-specific things flexible.

ALTER TABLE recruit_onboarding
  ADD COLUMN IF NOT EXISTS doc_token_hash text;

ALTER TABLE recruit_onboarding
  ADD COLUMN IF NOT EXISTS doc_token_expires_at timestamptz;

-- The ID document, stored as a plain file like a CV (decided 2 Dec): outside
-- the publicly served root, filesystem permissions, removed by retention.
-- Addressed by a key, never by the candidate's name.
ALTER TABLE recruit_onboarding
  ADD COLUMN IF NOT EXISTS id_document_key text;

ALTER TABLE recruit_onboarding
  ADD COLUMN IF NOT EXISTS id_document_mime text;

ALTER TABLE recruit_onboarding
  ADD COLUMN IF NOT EXISTS id_document_size_bytes integer;

-- Readable, because a manager identifies the record by them and neither is
-- what a thief is after.
ALTER TABLE recruit_onboarding
  ADD COLUMN IF NOT EXISTS bank_holder_name text;

ALTER TABLE recruit_onboarding
  ADD COLUMN IF NOT EXISTS bank_name text;

-- The role's own encrypted fields, keyed by the names in
-- lib/onboarding/roles.js. Each value is `v1.<iv>.<tag>.<ciphertext>`.
--
-- No index on this column, deliberately. Nobody searches by account number,
-- and a GIN index here would be write cost and disk for a query that is never
-- run. Reads are always "this one candidate", by primary key or by token.
ALTER TABLE recruit_onboarding
  ADD COLUMN IF NOT EXISTS bank_details jsonb;

ALTER TABLE recruit_onboarding
  ADD COLUMN IF NOT EXISTS documents_submitted_at timestamptz;

ALTER TABLE recruit_onboarding
  ADD COLUMN IF NOT EXISTS documents_approved_at timestamptz;

ALTER TABLE recruit_onboarding
  ADD COLUMN IF NOT EXISTS documents_approved_by integer REFERENCES recruit_admins(id);

ALTER TABLE recruit_onboarding
  ADD COLUMN IF NOT EXISTS resubmit_reason text;

ALTER TABLE recruit_onboarding
  ADD COLUMN IF NOT EXISTS resubmit_requested_at timestamptz;

-- Set when the expiry nudge goes out, so it goes once. In the same
-- transaction as the queued email, so a tick overlapping the last cannot
-- double-send; the outbox dedupe key is a second guard behind it.
ALTER TABLE recruit_onboarding
  ADD COLUMN IF NOT EXISTS reminder_sent_at timestamptz;

-- ── The one index that matters ──────────────────────────────────────────────
--
-- Every candidate hitting /onboard/:token looks a row up by the hash of their
-- token, and that is the only hot path in this feature. Unique so a token
-- cannot address two rows, and partial so the rows with no token -- every
-- not_selected row, and every selected row before the link is minted -- cost
-- nothing to keep in it.
CREATE UNIQUE INDEX IF NOT EXISTS idx_recruit_onboarding_doc_token
  ON recruit_onboarding (doc_token_hash)
  WHERE doc_token_hash IS NOT NULL;

-- The reminder sweep asks "whose link is about to run out", which is a range
-- over the expiry of rows that still have a token. Partial for the same
-- reason, and it is the only other query that is not by key.
CREATE INDEX IF NOT EXISTS idx_recruit_onboarding_doc_expiry
  ON recruit_onboarding (doc_token_expires_at)
  WHERE doc_token_hash IS NOT NULL AND documents_submitted_at IS NULL;
