-- recruit_022 — contracts: what was sent, what was signed, and the proof.
--
-- The design is CONTRACT-SIGNING-FLOW.md (kept with the onboarding design
-- notes, outside this repo). Three tables:
--
--   recruit_contracts           one row per contract sent
--   recruit_contract_events     append-only timeline of each contract
--   recruit_contract_evidence   one row per signature: who, when, which bytes
--
-- ── Standalone first ───────────────────────────────────────────────────────
--
-- `onboarding_id` is NULLABLE. The contract module is built and used on its
-- own first, from a Contracts page, with the manager typing the candidate's
-- name and email. Connecting it to onboarding ("Approve & send contract")
-- comes last, and from then on sends set onboarding_id. Nothing here has to
-- change when that happens.
--
-- That is also why contracts keep their own event table rather than writing
-- recruit_audit: recruit_audit.applicant_id is NOT NULL, and a standalone
-- contract has no applicant. When a contract IS linked, the onboarding code
-- writes recruit_audit as well.
--
-- ── Permanent, decided 3 Dec 2026 ──────────────────────────────────────────
--
-- Contract records are kept forever. That is enforced here, not hoped for:
--
--   · Every foreign key INTO these tables' parents is ON DELETE RESTRICT, so
--     deleting an applicant (which cascades to the interview and then to
--     onboarding) FAILS for a hire with a contract, instead of taking the
--     signed record with it.
--   · A trigger refuses DELETE on all three tables, for every role, the
--     owner included. The app role has no DELETE grant on new tables in the
--     first place (recruit_002's default privileges); the trigger also covers
--     whoever runs psql by hand.
--   · Events and evidence are append-only: UPDATE is refused too.
--   · A contract's frozen columns (what was sent, to whom, from which
--     template) cannot change after insert, and a SIGNED contract cannot
--     change at all.
--
-- The retention sweeps never read these tables. lib/contracts/permanence.test.js
-- pins that, without touching the sweeps or their own tests.
--
-- ── Why status is text + CHECK and not an enum ─────────────────────────────
--
-- A new enum value cannot be used in the transaction that adds it, and the
-- runner applies each file in one transaction. A CHECK can be widened in a
-- later file and used in the same one. Its name starts with recruit_ so
-- nothing about it can trip the runner.

-- ── Contracts ───────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS recruit_contracts (
  -- bigserial, not uuid: the evidence folder is named after this id, and a
  -- plain number is the one thing that can never smuggle a path separator.
  id                   bigserial PRIMARY KEY,

  onboarding_id        uuid REFERENCES recruit_onboarding(id) ON DELETE RESTRICT,

  -- Which template, and EXACTLY which bytes. Signing re-hashes the template
  -- and refuses if it has changed since the contract was sent.
  template_key         text NOT NULL,
  template_version     text NOT NULL,
  template_sha256      text NOT NULL CHECK (template_sha256 ~ '^[0-9a-f]{64}$'),

  -- Every merge value, frozen at send, signatory and company date included.
  -- Changing a setting later never changes a contract already sent.
  fields               jsonb NOT NULL,

  candidate_name       text NOT NULL CHECK (length(candidate_name) BETWEEN 1 AND 200),
  candidate_email      text NOT NULL CHECK (length(candidate_email) BETWEEN 3 AND 254),

  status               text NOT NULL DEFAULT 'sent'
    CONSTRAINT recruit_contracts_status_check
    CHECK (status IN ('sent', 'viewed', 'signed', 'expired', 'withdrawn')),

  -- What the candidate was shown. Stored in the evidence store at send.
  unsigned_pdf_key     text NOT NULL,
  unsigned_pdf_sha256  text NOT NULL CHECK (unsigned_pdf_sha256 ~ '^[0-9a-f]{64}$'),

  signed_pdf_key       text,
  signed_pdf_sha256    text CHECK (signed_pdf_sha256 ~ '^[0-9a-f]{64}$'),

  -- The link. Only the sha256 of the token is kept; NULL once the link is
  -- used, withdrawn or expired.
  token_hash           text,
  token_expires_at     timestamptz,

  -- The candidate's own copy, straight after signing. The signing link is
  -- consumed by then, so the success screen downloads through a second,
  -- short-lived token minted in the same statement that signs. sha256 only.
  download_token_hash       text,
  download_token_expires_at timestamptz,

  sent_by              integer REFERENCES recruit_admins(id) ON DELETE RESTRICT,
  sent_at              timestamptz NOT NULL DEFAULT now(),
  first_viewed_at      timestamptz,
  signed_at            timestamptz,
  expired_at           timestamptz,
  withdrawn_at         timestamptz,
  withdrawn_by         integer REFERENCES recruit_admins(id) ON DELETE RESTRICT,
  withdraw_reason      text,
  reminder_sent_at     timestamptz,

  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),

  -- The states must describe themselves completely, so a half-written row is
  -- refused by the database rather than discovered by a manager.
  CONSTRAINT recruit_contracts_signed_complete CHECK (
    status <> 'signed'
    OR (signed_at IS NOT NULL AND signed_pdf_key IS NOT NULL
        AND signed_pdf_sha256 IS NOT NULL AND token_hash IS NULL)
  ),
  CONSTRAINT recruit_contracts_withdrawn_complete CHECK (
    status <> 'withdrawn' OR (withdrawn_at IS NOT NULL AND token_hash IS NULL)
  ),
  CONSTRAINT recruit_contracts_expired_complete CHECK (
    status <> 'expired' OR (expired_at IS NOT NULL AND token_hash IS NULL)
  ),
  -- A link exists only while the contract can still be signed.
  CONSTRAINT recruit_contracts_token_only_when_live CHECK (
    token_hash IS NULL OR status IN ('sent', 'viewed')
  ),
  CONSTRAINT recruit_contracts_token_has_expiry CHECK (
    token_hash IS NULL OR token_expires_at IS NOT NULL
  ),
  -- A copy can only be downloaded of a signed contract, and never for ever.
  CONSTRAINT recruit_contracts_download_only_when_signed CHECK (
    download_token_hash IS NULL
    OR (status = 'signed' AND download_token_expires_at IS NOT NULL)
  )
);

-- Every candidate opening /contract/:token looks the row up by hash. Unique
-- so a token cannot address two contracts; partial so finished contracts
-- cost nothing to keep in it.
CREATE UNIQUE INDEX IF NOT EXISTS idx_recruit_contracts_token
  ON recruit_contracts (token_hash)
  WHERE token_hash IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_recruit_contracts_download
  ON recruit_contracts (download_token_hash)
  WHERE download_token_hash IS NOT NULL;

-- At most one LIVE contract per hire. Resending means withdrawing first, and
-- two managers clicking Send at once get one contract, not two. Standalone
-- contracts (no onboarding row) are not limited by it.
CREATE UNIQUE INDEX IF NOT EXISTS idx_recruit_contracts_one_live
  ON recruit_contracts (onboarding_id)
  WHERE status IN ('sent', 'viewed') AND onboarding_id IS NOT NULL;

-- A hire's contracts, newest first: the onboarding panel. Standalone
-- contracts are not in it.
CREATE INDEX IF NOT EXISTS idx_recruit_contracts_onboarding
  ON recruit_contracts (onboarding_id, sent_at DESC)
  WHERE onboarding_id IS NOT NULL;

-- The tracker: by status, newest first.
CREATE INDEX IF NOT EXISTS idx_recruit_contracts_status
  ON recruit_contracts (status, sent_at DESC);

-- The reminder and expiry sweeps: live links by expiry.
CREATE INDEX IF NOT EXISTS idx_recruit_contracts_expiry
  ON recruit_contracts (token_expires_at)
  WHERE token_hash IS NOT NULL;

-- ── Timeline ────────────────────────────────────────────────────────────────
--
-- What the tracker shows, and the audit trail for contracts. Who did it is
-- recorded as a kind plus, for a manager, their admin id; a candidate or the
-- system has none.
CREATE TABLE IF NOT EXISTS recruit_contract_events (
  id              bigserial PRIMARY KEY,
  contract_id     bigint NOT NULL REFERENCES recruit_contracts(id) ON DELETE RESTRICT,
  event           text NOT NULL CHECK (event ~ '^[a-z_]{2,40}$'),
  actor           text NOT NULL CHECK (actor IN ('manager', 'candidate', 'system')),
  actor_admin_id  integer REFERENCES recruit_admins(id) ON DELETE RESTRICT,
  detail          jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT recruit_contract_events_manager_named CHECK (
    (actor = 'manager') = (actor_admin_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_recruit_contract_events_contract
  ON recruit_contract_events (contract_id, created_at);

-- ── Evidence ────────────────────────────────────────────────────────────────
--
-- The same columns the CRM keeps for a signed agreement. There is no typed
-- name: the signature is drawn, so signer_name does not exist rather than
-- sitting NULL forever.
CREATE TABLE IF NOT EXISTS recruit_contract_evidence (
  id                bigserial PRIMARY KEY,
  contract_id       bigint NOT NULL UNIQUE REFERENCES recruit_contracts(id) ON DELETE RESTRICT,
  signed_at         timestamptz NOT NULL,
  client_ip         text,
  user_agent        text,
  -- The hash of the link that was used: proves WHICH emailed link signed,
  -- without keeping anything that could open it again.
  token_sha256      text NOT NULL CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  sent_to_email     text NOT NULL,
  sent_at           timestamptz NOT NULL,
  template_version  text NOT NULL,
  template_sha256   text NOT NULL CHECK (template_sha256 ~ '^[0-9a-f]{64}$'),
  unsigned_sha256   text NOT NULL CHECK (unsigned_sha256 ~ '^[0-9a-f]{64}$'),
  document_sha256   text NOT NULL CHECK (document_sha256 ~ '^[0-9a-f]{64}$'),
  document_key      text NOT NULL,
  signature_sha256  text NOT NULL CHECK (signature_sha256 ~ '^[0-9a-f]{64}$'),
  signature_key     text NOT NULL,
  -- The exact consent sentence the candidate ticked.
  consent_text      text NOT NULL,
  -- Storage outcomes, the presence-gate verdict, the converter used.
  meta              jsonb,
  created_at        timestamptz NOT NULL DEFAULT now()
);

-- A used link's hash is cleared from recruit_contracts, so a second press of
-- Sign -- or the same link opened again -- is recognised here and answered
-- "already signed". Unique: one link signs one contract, once.
CREATE UNIQUE INDEX IF NOT EXISTS idx_recruit_contract_evidence_token
  ON recruit_contract_evidence (token_sha256);

-- ── Who changed the contract settings ──────────────────────────────────────
--
-- The signatory, company details and default terms live in recruit_settings
-- and are changed from time to time. recruit_settings keeps only the current
-- value, and recruit_audit needs an applicant, so changes are logged here:
-- which setting, the value before and after, and who. Append-only, like the
-- timeline. Each contract also freezes the values it was sent with, so this
-- log answers "when did the signatory change", not "what did contract N say".
CREATE TABLE IF NOT EXISTS recruit_contract_settings_log (
  id          bigserial PRIMARY KEY,
  key         text NOT NULL CHECK (key ~ '^contract\.[a-z_.]{3,60}$'),
  before      jsonb,
  after       jsonb NOT NULL,
  admin_id    integer NOT NULL REFERENCES recruit_admins(id) ON DELETE RESTRICT,
  changed_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_recruit_contract_settings_log_key
  ON recruit_contract_settings_log (key, changed_at DESC);

-- ── Enforcement ─────────────────────────────────────────────────────────────

-- Contracts: never deleted; the sent facts never change; a signed contract
-- never changes at all.
CREATE OR REPLACE FUNCTION recruit_contracts_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'recruit_contracts: contract % is a permanent record and cannot be deleted', OLD.id;
  END IF;
  IF OLD.status = 'signed' THEN
    RAISE EXCEPTION 'recruit_contracts: contract % is signed and cannot be changed', OLD.id;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.onboarding_id IS DISTINCT FROM OLD.onboarding_id
     OR NEW.template_key IS DISTINCT FROM OLD.template_key
     OR NEW.template_version IS DISTINCT FROM OLD.template_version
     OR NEW.template_sha256 IS DISTINCT FROM OLD.template_sha256
     OR NEW.fields IS DISTINCT FROM OLD.fields
     OR NEW.candidate_name IS DISTINCT FROM OLD.candidate_name
     OR NEW.candidate_email IS DISTINCT FROM OLD.candidate_email
     OR NEW.unsigned_pdf_key IS DISTINCT FROM OLD.unsigned_pdf_key
     OR NEW.unsigned_pdf_sha256 IS DISTINCT FROM OLD.unsigned_pdf_sha256
     OR NEW.sent_by IS DISTINCT FROM OLD.sent_by
     OR NEW.sent_at IS DISTINCT FROM OLD.sent_at THEN
    RAISE EXCEPTION 'recruit_contracts: what contract % was sent as is frozen', OLD.id;
  END IF;
  -- A finished contract does not come back to life.
  IF OLD.status IN ('expired', 'withdrawn') AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'recruit_contracts: contract % is % and cannot be reopened', OLD.id, OLD.status;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS recruit_contracts_guard_trg ON recruit_contracts;
CREATE TRIGGER recruit_contracts_guard_trg
  BEFORE UPDATE OR DELETE ON recruit_contracts
  FOR EACH ROW EXECUTE FUNCTION recruit_contracts_guard();

-- Events and evidence: append-only.
CREATE OR REPLACE FUNCTION recruit_contract_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '%: rows are append-only (% refused)', TG_TABLE_NAME, TG_OP;
END $$;

DROP TRIGGER IF EXISTS recruit_contract_events_append_only ON recruit_contract_events;
CREATE TRIGGER recruit_contract_events_append_only
  BEFORE UPDATE OR DELETE ON recruit_contract_events
  FOR EACH ROW EXECUTE FUNCTION recruit_contract_append_only();

DROP TRIGGER IF EXISTS recruit_contract_evidence_append_only ON recruit_contract_evidence;
CREATE TRIGGER recruit_contract_evidence_append_only
  BEFORE UPDATE OR DELETE ON recruit_contract_evidence
  FOR EACH ROW EXECUTE FUNCTION recruit_contract_append_only();

DROP TRIGGER IF EXISTS recruit_contract_settings_log_append_only ON recruit_contract_settings_log;
CREATE TRIGGER recruit_contract_settings_log_append_only
  BEFORE UPDATE OR DELETE ON recruit_contract_settings_log
  FOR EACH ROW EXECUTE FUNCTION recruit_contract_append_only();
