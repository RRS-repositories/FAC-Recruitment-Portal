import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * recruit_022, read as text -- there is no database in this suite. Its
 * behaviour (one live contract per hire, deletes refused, frozen columns,
 * append-only timeline and evidence, the down file's refusal) was checked
 * against PostgreSQL 18 when it was written; what is pinned here is the
 * shape that keeps those properties from being edited away.
 *
 * runnerGuard.test.js separately runs the CRM runner's name rule over it.
 */

const DIR = import.meta.dirname;
const up = readFileSync(join(DIR, 'recruit_022_contracts.sql'), 'utf8');
const down = readFileSync(join(DIR, 'recruit_022_contracts_down.sql'), 'utf8');
const code = (sql) => sql.replace(/--[^\n]*/g, ' ');

test('it only creates: no existing table is altered', () => {
  assert.doesNotMatch(code(up), /ALTER\s+TABLE/i);
  assert.doesNotMatch(code(up), /ALTER\s+TYPE/i);
  assert.doesNotMatch(code(up), /\bDROP\s+TABLE/i);
});

test('every foreign key is RESTRICT: no cascade can take a contract with it', () => {
  const refs = [...code(up).matchAll(/REFERENCES\s+\w+\(\w+\)([^,\n]*)/g)];
  assert.ok(refs.length >= 6, `${refs.length} references`);
  for (const [whole, rest] of refs) assert.match(rest, /ON DELETE RESTRICT/, whole);
  assert.doesNotMatch(code(up), /CASCADE/i);
});

test('delete is refused on all three tables, and the timeline and evidence are append-only', () => {
  const sql = code(up);
  assert.match(sql, /BEFORE UPDATE OR DELETE ON recruit_contracts\s+FOR EACH ROW EXECUTE FUNCTION recruit_contracts_guard\(\)/);
  assert.match(sql, /BEFORE UPDATE OR DELETE ON recruit_contract_events\s+FOR EACH ROW EXECUTE FUNCTION recruit_contract_append_only\(\)/);
  assert.match(sql, /BEFORE UPDATE OR DELETE ON recruit_contract_evidence\s+FOR EACH ROW EXECUTE FUNCTION recruit_contract_append_only\(\)/);
  assert.match(sql, /IF TG_OP = 'DELETE' THEN\s+RAISE EXCEPTION/);
  assert.match(sql, /IF OLD\.status = 'signed' THEN\s+RAISE EXCEPTION/);
});

test('what a contract was sent as is frozen', () => {
  for (const column of ['fields', 'template_sha256', 'candidate_email', 'unsigned_pdf_sha256', 'onboarding_id', 'sent_at']) {
    assert.match(code(up), new RegExp(`NEW\\.${column} IS DISTINCT FROM OLD\\.${column}`), column);
  }
});

test('the status set is exactly the five states, as a named CHECK', () => {
  assert.match(
    code(up),
    /CONSTRAINT recruit_contracts_status_check\s+CHECK \(status IN \('sent', 'viewed', 'signed', 'expired', 'withdrawn'\)\)/,
  );
});

test('one live contract per hire, and a link addresses one contract', () => {
  assert.match(code(up), /CREATE UNIQUE INDEX IF NOT EXISTS idx_recruit_contracts_one_live\s+ON recruit_contracts \(onboarding_id\)\s+WHERE status IN \('sent', 'viewed'\) AND onboarding_id IS NOT NULL/);
  assert.match(code(up), /CREATE UNIQUE INDEX IF NOT EXISTS idx_recruit_contracts_token\s+ON recruit_contracts \(token_hash\)\s+WHERE token_hash IS NOT NULL/);
  assert.match(code(up), /CREATE UNIQUE INDEX IF NOT EXISTS idx_recruit_contract_evidence_token/);
});

test('re-runnable: every create is IF NOT EXISTS or OR REPLACE, every trigger dropped first', () => {
  const sql = code(up);
  for (const [stmt] of sql.matchAll(/CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)\s+\S+/gi)) assert.match(stmt, /IF/, stmt);
  for (const [stmt] of sql.matchAll(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+\S+/gi)) assert.match(stmt, /OR REPLACE/, stmt);
  const triggers = [...sql.matchAll(/CREATE TRIGGER (\w+)/g)].map((m) => m[1]);
  for (const name of triggers) assert.match(sql, new RegExp(`DROP TRIGGER IF EXISTS ${name} ON`), name);
});

test('the down file refuses once any contract exists', () => {
  const sql = code(down);
  const refusal = sql.indexOf('RAISE EXCEPTION');
  const firstDrop = sql.search(/\bDROP\b/);
  assert.ok(refusal !== -1 && refusal < firstDrop, 'the refusal runs before anything is dropped');
  assert.match(sql, /EXISTS \(SELECT 1 FROM recruit_contracts\)/);
});
