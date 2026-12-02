import test from 'node:test';
import assert from 'node:assert/strict';

import { getTemplate } from '../lib/templates.js';
import { TEMPLATE_COUNT } from './index.js';
import { NOT_SELECTED_REASONS } from '../../shared/notSelectedReasons.js';

/**
 * The two emails the post-interview decision sends.
 *
 * What is worth pinning here is not the prose -- that will be edited -- but
 * the three properties the wording exists to serve:
 *
 *   · the Selected email never shows a link it cannot honour, because Phase 1
 *     ships before document collection does;
 *   · it never promises a deadline without a link;
 *   · the Not Selected email never tells the candidate why.
 */

const selected = () => getTemplate('recruit.interview.selected');
const notSelected = () => getTemplate('recruit.interview.not_selected');

test('both templates are registered, and the total is 24', () => {
  assert.ok(selected(), 'recruit.interview.selected is registered');
  assert.ok(notSelected(), 'recruit.interview.not_selected is registered');
  // The one place the absolute total is pinned, so adding a template has to be
  // deliberate. salesTemplates.test.js separately pins TEMPLATE_COUNT to the
  // size of the registry, which catches the count drifting from reality.
  assert.equal(TEMPLATE_COUNT, 24);
});

test('the subjects are the ones the design asked for', () => {
  const s = selected();
  const n = notSelected();
  assert.equal(s.render(s.sample).subject, 'Great news from Beacon Legal Group');
  assert.equal(n.render(n.sample).subject, 'Your interview with Beacon Legal Group');
});

// ── Selected: with the document link ────────────────────────────────────────

test('with a token: the link, the ask and the deadline', () => {
  const t = selected();
  const out = t.render({ ...t.sample, token: 'tok-123' });
  const both = `${out.text}\n${out.html}`;

  assert.match(both, /\/onboard\/tok-123/, 'carries the onboarding link');
  assert.match(out.text, /Proof of identity/);
  assert.match(out.text, /Bank details/);
  assert.match(out.text, /valid for 7 days/);
  assert.match(out.text, /What happens next/);
});

test('the link is built from PUBLIC_BASE_URL, not written out', () => {
  // That variable ends in /recruitment in production, and a link without the
  // prefix reaches nothing under the candidate-facing nginx rule.
  const had = process.env.PUBLIC_BASE_URL;
  process.env.PUBLIC_BASE_URL = 'https://example.test/recruitment';
  try {
    const t = selected();
    const out = t.render({ ...t.sample, token: 'abc' });
    assert.match(out.text, /https:\/\/example\.test\/recruitment\/onboard\/abc/);
  } finally {
    if (had === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = had;
  }
});

test('the stated deadline follows the data, not a hardcoded 7', () => {
  const t = selected();
  const out = t.render({ ...t.sample, token: 'tok', onboardExpiryDays: 3 });
  assert.match(out.text, /valid for 3 days/);
  assert.doesNotMatch(out.text, /valid for 7 days/);
});

// ── Selected: before document collection exists ─────────────────────────────

test('without a token: no dead link, and no deadline promised', () => {
  const t = selected();
  const out = t.render({ ...t.sample, token: null });
  const both = `${out.text}\n${out.html}`;

  // The whole point: Phase 1 ships before Phase 2, so a candidate can be
  // selected while document collection is switched off. They must still be
  // told they were selected.
  assert.doesNotMatch(both, /\/onboard\//, 'must not send a link that goes nowhere');
  assert.doesNotMatch(both, /valid for/i, 'must not promise a deadline with no link');
  assert.doesNotMatch(both, /Submit my details/, 'must not show the button');

  assert.match(out.text, /you have been selected/i, 'still says they were selected');
  assert.match(out.text, /in touch shortly/i, 'says the next step is coming');
});

test('an empty-string token counts as no token, not as a link', () => {
  const t = selected();
  for (const token of ['', undefined, null]) {
    const out = t.render({ ...t.sample, token });
    assert.doesNotMatch(out.text, /\/onboard\//, String(token));
  }
});

// ── Not selected: the property that matters ─────────────────────────────────

test('the not-selected email gives no reason, whatever is passed to it', () => {
  const t = notSelected();

  // Every reason code and label from the shared list, pushed in as data a
  // caller might one day add. None of it may surface.
  for (const reason of NOT_SELECTED_REASONS) {
    const out = t.render({
      ...t.sample,
      reason: reason.code,
      reasonLabel: reason.label,
      note: 'Wanted more call-centre experience',
    });
    const both = `${out.text}\n${out.html}`;
    assert.doesNotMatch(both, /culture fit/i, reason.code);
    assert.doesNotMatch(both, /another candidate/i, reason.code);
    assert.doesNotMatch(both, /skills not matched/i, reason.code);
    assert.doesNotMatch(both, /call-centre experience/i, reason.code);
  }
});

test('the not-selected email is warm, and invites a future application', () => {
  const t = notSelected();
  const out = t.render(t.sample);
  assert.match(out.text, /Thank you for attending your interview/);
  assert.match(out.text, /not a reflection of your abilities/);
  assert.match(out.text, /again in the future/);
  assert.match(out.text, /wish you every success/);
  // No link of any kind: there is nothing for them to do.
  assert.doesNotMatch(out.text, /https?:\/\//);
});

test('both carry the sign-off and the legal footer every template has', () => {
  for (const t of [selected(), notSelected()]) {
    const out = t.render(t.sample);
    assert.match(out.text, /Recruitment Team/);
    assert.match(out.html, /Rowan Rose Ltd/);
    // The rebrand removed these; they must not come back through a new file.
    assert.doesNotMatch(out.text + out.html, /Fast Action Claims/);
    assert.doesNotMatch(out.text + out.html, /\bSRA\b|Solicitors Regulation/);
  }
});

test('the samples render without throwing, so the manager’s preview works', () => {
  for (const t of [selected(), notSelected()]) {
    const out = t.render(t.sample ?? {});
    assert.ok(out.subject && out.text && out.html, t.key);
    // The preview page is reachable by a browser, so the sample must never be
    // a real person.
    assert.doesNotMatch(out.text, /@(gmail|outlook|hotmail)\./i);
  }
});
