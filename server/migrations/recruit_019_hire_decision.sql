-- recruit_019 — the post-interview decision, and where onboarding lives.
--
-- Until now the portal stopped at the interview: an interview was attended, or
-- not, and nothing recorded what was decided afterwards. This adds the decision
-- and the row the rest of onboarding will hang from.
--
-- Everything here is additive and nullable, with no defaults, so adding it
-- rewrites no row: every existing application and interview reads exactly as
-- it did.
--
-- ── Why NOT a new interview_status value ────────────────────────────────────
--
-- The obvious design is to extend interview_status with 'selected', 'hired' and
-- the rest. Two reasons not to:
--
--   1. The CRM's migration runner refuses any file naming an object that does
--      not begin with recruit_ or idx_recruit_. `ALTER TYPE interview_status`
--      names one that does not, so the file would be rejected mid-deploy --
--      the same way COMMENT ON COLUMN was on 30 Sep. recruit_role got away
--      with it only because of its name.
--   2. It is the wrong model anyway. interview_status says what happened to an
--      INTERVIEW: invited, booked, attended, no_show, cancelled. A candidate
--      can be no-showed, re-booked and interviewed again. Hiring stages on the
--      same column make "no-showed, re-booked, then selected" unrepresentable,
--      and every existing query that reads status = 'booked' (booking.js's
--      TAKEN_FOR, calendar.js, the no-show sweep, rebookExpiry.js) would have
--      to learn seven new values it has no business knowing.
--
-- So the stage lives on its own table, on its own type, named so the runner
-- accepts it.

-- ── The stage a hire has reached ────────────────────────────────────────────
--
-- Created whole rather than grown value by value, because a new enum value
-- cannot be USED in the transaction that added it and the runner applies each
-- file in one transaction. Creating the type here means later files can
-- compare against these values freely.
--
-- Only the first two are reachable in this migration's feature; the rest are
-- declared now so the later onboarding work adds no type changes at all.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'recruit_hire_stage') THEN
    CREATE TYPE recruit_hire_stage AS ENUM (
      'selected',
      'not_selected',
      'documents_submitted',
      'documents_approved',
      'contract_sent',
      'contract_signed',
      'hired'
    );
  END IF;
END $$;

-- ── One row per decision ────────────────────────────────────────────────────
--
-- Keyed on the interview, not the applicant: the decision is about the
-- interview that was attended. A candidate who is interviewed twice (no-show,
-- re-booked) gets a row against the interview that produced the decision.
--
-- interview_id is uuid, matching recruit_interviews.id. recruit_admins.id is
-- serial, so decided_by is integer. Getting these the wrong way round is the
-- kind of thing that only fails once the migration runs.
CREATE TABLE IF NOT EXISTS recruit_onboarding (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  interview_id    uuid NOT NULL REFERENCES recruit_interviews(id) ON DELETE CASCADE,
  stage           recruit_hire_stage NOT NULL,

  -- Who decided, and when. The audit table carries this too; it is here as
  -- well so the dashboard can show it without a join to an append-only log.
  decided_at      timestamptz NOT NULL DEFAULT now(),
  decided_by      integer REFERENCES recruit_admins(id),

  -- Set when the stage moves, so the pipeline can show "selected 3 days ago,
  -- still no documents" without reading the audit trail.
  stage_changed_at timestamptz NOT NULL DEFAULT now(),

  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- One decision per interview. A manager clicking twice, or two managers
-- clicking at once, must not produce two rows -- the endpoint relies on this
-- rather than on checking first.
CREATE UNIQUE INDEX IF NOT EXISTS idx_recruit_onboarding_one_per_interview
  ON recruit_onboarding (interview_id);

-- The pipeline screen reads by stage, newest first.
CREATE INDEX IF NOT EXISTS idx_recruit_onboarding_stage
  ON recruit_onboarding (stage, stage_changed_at DESC);

-- ── Why a candidate was not selected ────────────────────────────────────────
--
-- On the interview rather than the onboarding row, mirroring how a declined
-- application keeps its reason on the applicant: the reason belongs to the
-- thing that was judged. Optional -- "no reason" is a real answer and the
-- email says nothing when none is given.
ALTER TABLE recruit_interviews
  ADD COLUMN IF NOT EXISTS not_selected_reason text;

ALTER TABLE recruit_interviews
  ADD COLUMN IF NOT EXISTS not_selected_note text;
