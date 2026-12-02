import test from 'node:test';
import assert from 'node:assert/strict';

import {
  NOT_SELECTED_REASONS,
  NO_REASON,
  isNotSelectedReason,
  noteForStorage,
  notSelectedReason,
  reasonForStorage,
  reasonTakesNote,
} from '../../shared/notSelectedReasons.js';

test('the five reasons the dropdown offers, in order', () => {
  assert.deepEqual(
    NOT_SELECTED_REASONS.map((r) => [r.code, r.label]),
    [
      ['none', 'No reason'],
      ['another_candidate', 'Another candidate chosen'],
      ['skills', 'Skills not matched'],
      ['culture_fit', 'Culture fit'],
      ['other', 'Other (write your own)'],
    ],
  );
});

/*
 * The property this module exists to hold.
 *
 * Nothing here may carry candidate-facing wording. declineReasons.js has a
 * `sentence` on every entry because those reasons go into the email; these do
 * not, and a `sentence` appearing here later would be how that changed by
 * accident rather than by decision.
 */
test('no reason carries candidate-facing wording', () => {
  for (const reason of NOT_SELECTED_REASONS) {
    assert.deepEqual(
      Object.keys(reason).filter((k) => !['code', 'label', 'takesNote'].includes(k)),
      [],
      `${reason.code} has a field beyond code/label/takesNote — is it being sent to the candidate?`,
    );
  }
});

test('only "other" takes the manager’s own words', () => {
  assert.equal(reasonTakesNote('other'), true);
  for (const code of ['none', 'another_candidate', 'skills', 'culture_fit']) {
    assert.equal(reasonTakesNote(code), false, code);
  }
});

test('a code the dropdown does not offer is not a reason', () => {
  assert.equal(isNotSelectedReason('culture_fit'), true);
  assert.equal(isNotSelectedReason('too_expensive'), false);
  assert.equal(isNotSelectedReason(''), false);
  assert.equal(isNotSelectedReason(undefined), false);
  assert.equal(notSelectedReason('nope'), null);
});

test('no reason given stores null, never an invented one', () => {
  assert.equal(reasonForStorage(NO_REASON), null);
  assert.equal(reasonForStorage(undefined), null);
  assert.equal(reasonForStorage(''), null);
  assert.equal(reasonForStorage('skills'), 'skills');
});

test('a code that is not offered is stored as no reason, not stored raw', () => {
  assert.equal(reasonForStorage('made_up'), null);
});

test('the note is kept for "other" only', () => {
  assert.equal(noteForStorage('other', '  Wanted more call-centre time  '), 'Wanted more call-centre time');
  assert.equal(noteForStorage('other', '   '), null);
  assert.equal(noteForStorage('other', undefined), null);
  // A note sent with any other code is dropped: it would quietly become the
  // place people wrote things about candidates.
  assert.equal(noteForStorage('skills', 'something about them'), null);
  assert.equal(noteForStorage('none', 'something about them'), null);
});

test('the note is capped so a column cannot be filled with an essay', () => {
  const long = 'x'.repeat(900);
  assert.equal(noteForStorage('other', long).length, 500);
});

test('non-string notes do not crash or get stored', () => {
  for (const value of [null, 42, {}, [], true]) {
    const stored = noteForStorage('other', value);
    assert.ok(stored === null || typeof stored === 'string', String(value));
  }
});
