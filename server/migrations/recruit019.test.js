import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * recruit_019, read as text.
 *
 * The migration cannot be run from here -- there is no database in this suite
 * -- so what is checkable is its shape, and the shape is where this family of
 * migrations has actually gone wrong: a COMMENT ON COLUMN the CRM's runner
 * refused, an enum value used in the transaction that added it, a column with
 * a default that rewrote a live table.
 *
 * runnerGuard.test.js separately runs the CRM runner's own object-name rule
 * over every migration from recruit_016 on, including this one.
 */

const DIR = import.meta.dirname;
const read = (name) => readFileSync(join(DIR, name), 'utf8');
const up = read('recruit_019_hire_decision.sql');
const down = read('recruit_019_hire_decision_down.sql');

/** SQL with the comments taken out, so prose cannot satisfy a check. */
const code = (sql) => sql.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');

test('it does not touch interview_status — the whole point of the design', () => {
  // The spec proposed ALTER TYPE interview_status ADD VALUE. The CRM's runner
  // refuses it (the name is not recruit_-prefixed) and it is the wrong model.
  // If this assertion ever fails, read the header of the migration before
  // "fixing" it.
  assert.doesNotMatch(code(up), /ALTER\s+TYPE\s+interview_status/i);
  assert.doesNotMatch(code(down), /ALTER\s+TYPE\s+interview_status/i);
});

test('every named object starts with recruit_ or idx_recruit_', () => {
  for (const sql of [up, down]) {
    for (const [, name] of code(sql).matchAll(
      /\b(?:CREATE|ALTER|DROP)\s+(?:UNIQUE\s+)?(?:TABLE|TYPE|INDEX)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?([A-Za-z_][\w.]*)/gi,
    )) {
      assert.match(name, /^(recruit_|idx_recruit_)/, name);
    }
  }
});

test('the stage type is created whole, not grown value by value', () => {
  // A new enum value cannot be USED in the transaction that adds it, and the
  // runner applies one file per transaction. Creating the type in one go means
  // later migrations and later code can compare against these values freely.
  assert.doesNotMatch(code(up), /ADD\s+VALUE/i);
  assert.match(code(up), /CREATE TYPE recruit_hire_stage AS ENUM/);

  const values = [...code(up).matchAll(/'(selected|not_selected|documents_submitted|documents_approved|contract_sent|contract_signed|hired)'/g)].map((m) => m[1]);
  assert.deepEqual(values, [
    'selected',
    'not_selected',
    'documents_submitted',
    'documents_approved',
    'contract_sent',
    'contract_signed',
    'hired',
  ]);
});

test('columns added to an existing table are nullable, defaultless and IF NOT EXISTS', () => {
  // The rule protects a live table: a default or NOT NULL on ADD COLUMN
  // rewrites every row, and recruit_interviews is not small. It applies to
  // ALTER TABLE only -- the new table below is free to have defaults.
  const alters = [...code(up).matchAll(/ALTER TABLE (\w+)\s+([\s\S]*?);/g)];
  assert.ok(alters.length > 0, 'there is at least one ALTER TABLE');

  for (const [, table, body] of alters) {
    assert.match(body, /ADD COLUMN IF NOT EXISTS/i, `${table}: missing IF NOT EXISTS`);
    assert.doesNotMatch(body, /DEFAULT|NOT NULL/i, `${table}: a default or NOT NULL would rewrite the table`);
  }
});

test('the foreign keys match the types they point at', () => {
  // recruit_interviews.id is uuid; recruit_admins.id is serial. The spec had
  // interview_id as INTEGER, which fails at apply time rather than at review.
  assert.match(code(up), /interview_id\s+uuid\s+NOT NULL REFERENCES recruit_interviews\(id\)/);
  assert.match(code(up), /decided_by\s+integer\s+REFERENCES recruit_admins\(id\)/);
});

test('one decision per interview is enforced by the database, not by checking first', () => {
  assert.match(
    code(up),
    /CREATE UNIQUE INDEX IF NOT EXISTS idx_recruit_onboarding_one_per_interview\s+ON recruit_onboarding \(interview_id\)/,
  );
});

test('the down migration reverses everything the up migration made', () => {
  for (const object of [
    'idx_recruit_onboarding_stage',
    'idx_recruit_onboarding_one_per_interview',
    'recruit_onboarding',
    'recruit_hire_stage',
    'not_selected_reason',
    'not_selected_note',
  ]) {
    assert.ok(code(down).includes(object), `down migration leaves ${object} behind`);
  }
  // Everything dropped conditionally, so a partial up is undoable.
  const drops = [...code(down).matchAll(/DROP (TABLE|TYPE|INDEX|COLUMN)(\s+IF EXISTS)?/gi)];
  for (const [, what, guard] of drops) {
    assert.ok(guard, `DROP ${what} without IF EXISTS`);
  }
});

test('the audit trail is not dropped with the feature', () => {
  // Undoing a feature must not erase the record of how people were treated
  // while it was live.
  assert.doesNotMatch(code(down), /recruit_audit/i);
});
