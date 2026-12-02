import test from 'node:test';
import assert from 'node:assert/strict';

import { NOT_SELECTED_REASONS, NO_REASON } from '../../../../shared/notSelectedReasons.js';

/**
 * When the Selected / Not Selected buttons may be pressed, and what the
 * dialog may offer.
 *
 * The JSX is not rendered here -- this suite has no DOM -- so what is tested
 * is the decision the row makes about whether to show the buttons at all, as
 * a predicate, plus the normalising that feeds it. Those are the parts that
 * would quietly let a manager press a button the server is going to refuse.
 */

/**
 * The row's own condition, copied from ApplicantRow's Decision cell.
 *
 * Copied deliberately rather than imported: the component cannot be loaded in
 * this environment, and a predicate restated in a test is a predicate someone
 * has to change in two places -- which is exactly the prompt to notice if the
 * rule ever shifts.
 */
const offersButtons = (applicant) =>
  !applicant.hireStage && applicant.interviewStatus === 'attended' && Boolean(applicant.interviewId);

/*
 * A row as ApplicantRow receives it -- already normalised. The normalising
 * itself (hire_stage -> hireStage, and the null default) is asserted in
 * src/lib/normalise.test.js, which has the module hook that makes the `@/`
 * alias loadable; repeating that hook here would be a second copy to maintain.
 */
const row = (over = {}) => ({
  id: 'a1',
  fullName: 'Test Candidate',
  interviewStatus: 'attended',
  interviewId: 'i1',
  hireStage: null,
  ...over,
});

test('attended, undecided: the buttons are offered', () => {
  assert.equal(offersButtons(row()), true);
});

test('every interview state other than attended: no buttons', () => {
  // The server refuses all of these, so offering the button would only produce
  // a 409 the manager has to read.
  for (const status of ['not_invited', 'invited', 'booked', 'no_show', 'cancelled']) {
    assert.equal(offersButtons(row({ interviewStatus: status })), false, status);
  }
});

test('already decided: no buttons, whatever the stage', () => {
  for (const stage of [
    'selected',
    'not_selected',
    'documents_submitted',
    'documents_approved',
    'contract_sent',
    'contract_signed',
    'hired',
  ]) {
    assert.equal(offersButtons(row({ hireStage: stage })), false, stage);
  }
});

test('no interview id: no buttons, because there is nothing to act on', () => {
  // An older server that does not send the id would otherwise draw buttons
  // that post to /interviews/undefined/select.
  assert.equal(offersButtons(row({ interviewId: null })), false);
  assert.equal(offersButtons(row({ interviewId: undefined })), false);
});

// ── The dialog's reason list ────────────────────────────────────────────────

test('the dialog offers exactly the codes the server accepts', () => {
  // Both sides read shared/notSelectedReasons.js, so this asserts the list is
  // reachable through the client's own import path and has not been forked.
  assert.deepEqual(
    NOT_SELECTED_REASONS.map((r) => r.code),
    ['none', 'another_candidate', 'skills', 'culture_fit', 'other'],
  );
  assert.equal(NO_REASON, 'none');
});

test('the default choice is no reason', () => {
  // The dialog opens on NO_REASON: a manager who has not chosen has not given
  // one, and nothing should be invented on their behalf.
  assert.equal(NOT_SELECTED_REASONS[0].code, NO_REASON);
});

test('only "other" asks the manager to write something', () => {
  const needing = NOT_SELECTED_REASONS.filter((r) => r.takesNote).map((r) => r.code);
  assert.deepEqual(needing, ['other']);
});

test('no reason carries wording that could reach a candidate', () => {
  // The same property the server-side test pins, asserted on the client's own
  // copy of the import: if a `sentence` ever appears, the dialog would be the
  // place it started being shown.
  for (const reason of NOT_SELECTED_REASONS) {
    assert.deepEqual(Object.keys(reason).filter((k) => !['code', 'label', 'takesNote'].includes(k)), []);
  }
});
