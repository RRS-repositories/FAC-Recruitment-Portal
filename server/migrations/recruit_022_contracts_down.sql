-- Undo recruit_022 — only while no contract has ever been sent.
--
-- Contract records are permanent (decided 3 Dec 2026), so this rollback
-- REFUSES to run once any contract exists. It is for backing out a deploy
-- that went wrong before the feature was used, nothing more. If contracts
-- exist, the answer is a forward migration, not this file.

DO $$
BEGIN
  IF to_regclass('recruit_contracts') IS NOT NULL
     AND EXISTS (SELECT 1 FROM recruit_contracts) THEN
    RAISE EXCEPTION 'recruit_022 down refused: contracts exist and are permanent records';
  END IF;
END $$;

DROP TRIGGER IF EXISTS recruit_contract_settings_log_append_only ON recruit_contract_settings_log;
DROP TRIGGER IF EXISTS recruit_contract_evidence_append_only ON recruit_contract_evidence;
DROP TRIGGER IF EXISTS recruit_contract_events_append_only ON recruit_contract_events;
DROP TRIGGER IF EXISTS recruit_contracts_guard_trg ON recruit_contracts;

DROP TABLE IF EXISTS recruit_contract_settings_log;
DROP INDEX IF EXISTS idx_recruit_contract_evidence_token;
DROP TABLE IF EXISTS recruit_contract_evidence;
DROP TABLE IF EXISTS recruit_contract_events;
DROP TABLE IF EXISTS recruit_contracts;

DROP FUNCTION IF EXISTS recruit_contract_append_only();
DROP FUNCTION IF EXISTS recruit_contracts_guard();
