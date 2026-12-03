import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * Contract records are permanent (decided 3 Dec 2026). The database enforces
 * it with triggers and RESTRICT keys; this pins the code side, by reading
 * the source:
 *
 *   · no retention sweep ever mentions a contract table or the evidence
 *     store, so no future "tidy-up" can reach them by accident;
 *   · no server code deletes from a contract table, or rewrites an event or
 *     evidence row.
 *
 * The sweeps and their own tests are not modified -- this only reads them.
 */

const SERVER = path.join(import.meta.dirname, '..', '..');

function sources(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'var' || name === 'fixtures') continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sources(full));
    else if (name.endsWith('.js') && !name.endsWith('.test.js')) out.push(full);
  }
  return out;
}

const code = (file) => readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');

test('the retention sweeps never touch contracts', () => {
  const sweeps = [path.join(SERVER, 'lib', 'retention.js'), path.join(SERVER, 'lib', 'onboarding', 'retention.js')];
  for (const file of sweeps) {
    const src = code(file);
    assert.doesNotMatch(src, /recruit_contract/, path.relative(SERVER, file));
    assert.doesNotMatch(src, /contracts\/|evidenceStore|CONTRACT_EVIDENCE_DIR/, path.relative(SERVER, file));
  }
});

test('no server code deletes a contract, or rewrites its timeline or evidence', () => {
  const offenders = [];
  for (const file of sources(SERVER)) {
    const src = code(file);
    if (/DELETE\s+FROM\s+recruit_contract/i.test(src)
      || /UPDATE\s+recruit_contract_(events|evidence)/i.test(src)
      || /TRUNCATE[^;]*recruit_contract/i.test(src)) {
      offenders.push(path.relative(SERVER, file));
    }
  }
  assert.deepEqual(offenders, []);
});

test('the evidence store has no way to delete', () => {
  const src = code(path.join(import.meta.dirname, 'evidenceStore.js'));
  assert.doesNotMatch(src, /\b(unlink|rm|rmdir|rename|truncate)\b/);
});
