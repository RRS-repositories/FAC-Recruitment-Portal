import test from 'node:test';
import assert from 'node:assert/strict';

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  SALES_EQUIPMENT,
  SALES_FIELDS,
  equipmentSummary,
  isSalesApplicant,
  voiceExtension,
  voiceNoteFilename,
} from './salesDetail.js';

test('only sales applicants are sales applicants', () => {
  assert.equal(isSalesApplicant({ role: 'sales' }), true);
  assert.equal(isSalesApplicant({ role: 'sa_sales' }), true);
  assert.equal(isSalesApplicant({ role: 'intern' }), false);
  assert.equal(isSalesApplicant({ role: 'paralegal' }), false);
  assert.equal(isSalesApplicant({ role: 'ai-developer' }), false);
  assert.equal(isSalesApplicant(null), false);
});

test('the saved voice note is named after the applicant', () => {
  assert.equal(voiceNoteFilename('Jane  Doe', { filename: 'rec.webm' }), 'Jane_Doe_voice-note.webm');
  assert.equal(voiceNoteFilename('A/B: C', { mime: 'audio/mpeg' }), 'AB_C_voice-note.mp3');
  assert.equal(voiceNoteFilename('', null), 'applicant_voice-note.webm');
});

test('the extension comes from the filename, then the MIME type', () => {
  assert.equal(voiceExtension({ filename: 'note.M4A', mime: 'audio/webm' }), 'm4a');
  assert.equal(voiceExtension({ mime: 'audio/webm;codecs=opus' }), 'webm');
  assert.equal(voiceExtension({ mime: 'audio/ogg; codecs=opus' }), 'ogg');
  assert.equal(voiceExtension({ mime: 'audio/x-wav' }), 'wav');
  assert.equal(voiceExtension({ mime: 'audio/mp4' }), 'm4a');
  assert.equal(voiceExtension({}), 'webm');
});

test('the sales Details section shows the five profile fields, in order, as text', () => {
  assert.deepEqual(
    SALES_FIELDS.map((field) => [field.key, field.label]),
    [
      ['city', 'City'],
      ['qualification', 'Qualification'],
      ['experience', 'Experience'],
      ['heardFrom', 'Heard about us'],
      ['noticePeriod', 'Notice period'],
    ],
  );
  assert.equal(SALES_FIELDS.some((field) => field.kind), false);
});

/*
 * The requirement checkboxes, as the dashboard reads them back.
 *
 * `profile.equipment` stores only what was ticked, so everything a manager
 * sees about what is MISSING is computed here -- which makes this the one
 * place a wrong list becomes a wrong hiring decision.
 */

test('the dashboard list is the server list, exactly', () => {
  // SALES_EQUIPMENT is repeated from the server rather than imported, to keep
  // this file free of cross-boundary imports. So the guard is to read the
  // server's own file and compare: if someone edits one list, this fails.
  const server = readFileSync(
    fileURLToPath(new URL('../../../../../server/lib/sales/questions.js', import.meta.url)),
    'utf8',
  );
  const block = /equipment:\s*\[([\s\S]*?)\]/.exec(server);
  assert.ok(block, "the server still has an `equipment:` list in SALES_DETAIL_OPTIONS");

  const onServer = [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(
    onServer,
    [...SALES_EQUIPMENT],
    'SALES_EQUIPMENT here and SALES_DETAIL_OPTIONS.equipment on the server have drifted',
  );
});

test('all four ticked: nothing missing', () => {
  const summary = equipmentSummary({ equipment: [...SALES_EQUIPMENT] });
  assert.equal(summary.asked, true);
  assert.deepEqual(summary.have, [...SALES_EQUIPMENT]);
  assert.deepEqual(summary.missing, []);
  assert.equal(summary.total, 4);
});

test('some ticked: the rest are reported missing, in the offered order', () => {
  const summary = equipmentSummary({
    equipment: ['Stable internet connection', 'Working laptop / computer'],
  });
  assert.deepEqual(summary.have, ['Working laptop / computer', 'Stable internet connection']);
  assert.deepEqual(summary.missing, [
    'USB noise-cancelling headset with mic',
    'Power backup / able to work through outages',
  ]);
});

test('none ticked is an answer: asked, with everything missing', () => {
  const summary = equipmentSummary({ equipment: [] });
  assert.equal(summary.asked, true, 'an empty array means they answered and ticked nothing');
  assert.deepEqual(summary.have, []);
  assert.equal(summary.missing.length, 4);
});

test('an application from before the question is "not asked", not "has nothing"', () => {
  for (const profile of [{}, { city: 'Cape Town' }, null, undefined]) {
    const summary = equipmentSummary(profile);
    assert.equal(summary.asked, false);
    assert.deepEqual(summary.have, []);
    assert.deepEqual(summary.missing, [], 'nothing is claimed missing when nobody was asked');
  }
});

test('a stored value outside the list is ignored rather than displayed', () => {
  const summary = equipmentSummary({
    equipment: ['Working laptop / computer', 'A company car'],
  });
  assert.deepEqual(summary.have, ['Working laptop / computer']);
  assert.equal(summary.have.includes('A company car'), false);
});
