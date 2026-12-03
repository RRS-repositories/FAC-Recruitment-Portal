import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  ROLE_BY_API_KEY,
  SLUG_TO_API_KEY,
  publicRolePayload,
  questionsFor,
  roleBySlug,
  writtenQuestionsFor as writtenFromRoles,
  WRITTEN_QUESTIONS,
} from '../roles.js';
import { publicQuestionsFor, writtenQuestionsFor } from '../questions.js';
import { EXTENDED_ROLES, extendedRole, isExtendedRole } from '../extendedRoles.js';
import { buildPrompt } from '../llmReview.js';
import { CANDIDATE_TZ } from '../timezone.js';
import { AIDEV_DETAIL_OPTIONS, AIDEV_QUESTIONS, AIDEV_WRITTEN_QUESTIONS } from './questions.js';

/**
 * Registering the AI Developer role, and generalising the sales role into the
 * extended-role registry, must not move any existing role by a byte.
 *
 * The sales fingerprints below are sha256 of JSON.stringify(...) taken from
 * the branch BEFORE the registry existed (c6792e1), re-pinned on 22 Oct 2026
 * for the rename to Beacon Legal Group: the sales written questions name the
 * firm, and the role brief no longer calls it SRA-regulated, so the payload,
 * questions, written and prompt hashes all moved. `role` did not -- the role
 * record itself carries no firm name, and its pin below is the original.
 *
 * The intern and paralegal ones are pinned in ../sales/roles.test.js.
 */
const sha = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const SALES_BEFORE = {
  // Re-pinned on 2 Dec 2026, when the CV step gained the requirement
  // checkboxes: `detailOptions` carries their list, so the payload the form is
  // served changed. Nothing else did -- `questions`, `written`, `role` and both
  // prompt hashes below are untouched, which is the proof that this added a
  // field to the form without changing what is scored or what the model is
  // asked.
  payload: '656edcfb6398d51c48213221f767db29f0d7b4f7d67398b5498d66cdc2beeda9',
  questions: '68e4d48dfd4125dc16e1255e99d1d4567026ac27171da5bc43938d9f75267bf9',
  written: '139c72ab4299431523728035bc34e80099070f6020b804b2e996184bfa6ed2a8',
  role: '6f3cb0fde947a498fa2981cd544f6231c0bc58f1c6709f7489f31672523a273a',
  prompt: '71a52b0798447ba61c77a89337b5782cb32719769109098d41cdcad15e2b1458',
};

// The sales model prompt was changed ON PURPOSE when the review became
// role-aware (prompt version 2): the header names the workplace rather than
// "(remote, South Africa)", and a WHAT THIS ROLE NEEDS section follows it.
// SALES_PROMPT_V2 pins the new prompt; putting the version-1 header back and
// taking the section out must still give SALES_BEFORE.prompt, which proves
// nothing else in it moved.
const SALES_PROMPT_V2 = 'b28f0150fc4192a1d1dab1ff940fe40f5d7e27407ddd58a1c8dcbd5b49ce00e7';
const SALES_V2_HEAD =
  /^ROLE: Sales & Customer Service \(office-based in South Africa, on the phone, UK hours\)\n\n--- WHAT THIS ROLE NEEDS ---\n[\s\S]*?\n\n--- THEIR CV ---/;

test('the sales payload, questions and role are exactly what they were; the prompt changed only as intended', () => {
  assert.equal(sha(publicRolePayload('sales')), SALES_BEFORE.payload);
  assert.equal(sha(questionsFor('sa_sales')), SALES_BEFORE.questions);
  assert.equal(sha(writtenQuestionsFor('sa_sales')), SALES_BEFORE.written);
  assert.equal(sha(roleBySlug('sales')), SALES_BEFORE.role);
  const prompt = buildPrompt({
    role: 'sa_sales',
    writtenAnswers: { w1: 'a', w6: 'b' },
    mcqAnswers: { q1: 0, q3: [0, 2] },
    cvText: 'cv',
  });
  assert.equal(sha(prompt), SALES_PROMPT_V2);
  assert.match(prompt, SALES_V2_HEAD);
  const asVersion1 = prompt.replace(SALES_V2_HEAD, 'ROLE: Sales & Customer Service (remote, South Africa)\n\n--- THEIR CV ---');
  assert.equal(sha(asVersion1), SALES_BEFORE.prompt);
});

test('the slugs: the three that were, plus ai-developer', () => {
  assert.deepEqual(SLUG_TO_API_KEY, {
    intern: 'india_intern',
    paralegal: 'sa_paralegal',
    sales: 'sa_sales',
    'ai-developer': 'india_aidev',
  });
});

test('the AI Developer role is registered under slug "ai-developer" and key "india_aidev"', () => {
  const role = roleBySlug('ai-developer');
  assert.deepEqual(role, {
    apiKey: 'india_aidev',
    slug: 'ai-developer',
    title: 'AI Developer',
    country: 'India',
    timezone: 'Asia/Kolkata',
  });
  assert.equal(ROLE_BY_API_KEY.india_aidev, role);
  assert.equal(roleBySlug('india_aidev'), null, 'the enum value is not a slug');
  assert.equal(questionsFor('india_aidev'), AIDEV_QUESTIONS);
  assert.equal(CANDIDATE_TZ.india_aidev, 'Asia/Kolkata');
});

test('the registry: sales then AI Developer, and nothing else counts as extended', () => {
  assert.deepEqual(EXTENDED_ROLES.map((r) => r.apiKey), ['sa_sales', 'india_aidev']);
  for (const r of EXTENDED_ROLES) {
    // `calendar` and `hideInterviewerName` are optional, and only Sales has
    // them (its own Meet guest list; emails that never name the interviewer).
    assert.deepEqual(Object.keys(r).filter((k) => k !== 'calendar' && k !== 'hideInterviewerName'), [
      'apiKey', 'slug', 'title', 'country', 'timezone',
      'writtenQuestions', 'questions', 'detailOptions',
      'limits', 'publicLimits', 'hasVoice',
      'score', 'normaliseProfile', 'validateProfile', 'profileForStorage',
      'review',
    ]);
    assert.ok(Object.isFrozen(r));
  }
  assert.deepEqual(EXTENDED_ROLES.filter((r) => 'calendar' in r).map((r) => r.apiKey), ['sa_sales']);
  assert.deepEqual(EXTENDED_ROLES.filter((r) => r.hideInterviewerName).map((r) => r.apiKey), ['sa_sales']);
  assert.equal(extendedRole('sa_sales').hasVoice, true);
  assert.equal(extendedRole('india_aidev').hasVoice, false);
  for (const key of ['india_intern', 'sa_paralegal', 'nope', undefined, 'constructor', '__proto__']) {
    assert.equal(extendedRole(key), null, String(key));
  }
  assert.equal(isExtendedRole(roleBySlug('ai-developer')), true);
  assert.equal(isExtendedRole(roleBySlug('sales')), true);
  assert.equal(isExtendedRole(roleBySlug('intern')), false);
  assert.equal(isExtendedRole(null), false);
});

test('writtenQuestionsFor: the AI Developer role gets its own seven', () => {
  for (const fn of [writtenQuestionsFor, writtenFromRoles]) {
    assert.equal(fn('india_aidev'), AIDEV_WRITTEN_QUESTIONS);
    assert.equal(fn('india_intern'), WRITTEN_QUESTIONS);
    assert.equal(fn('nope'), WRITTEN_QUESTIONS);
  }
  assert.deepEqual(
    AIDEV_WRITTEN_QUESTIONS.map((q) => [q.id, q.minWords]),
    [['w1', 60], ['w2', 60], ['w3', 60], ['w4', 50], ['w5', 50], ['w6', 50], ['w7', 25]],
  );
});

test('the AI Developer payload: the contract the form is built against', () => {
  const payload = publicRolePayload('ai-developer');
  assert.deepEqual(Object.keys(payload), [
    'slug', 'title', 'country', 'timezone', 'writtenQuestions', 'questions', 'limits', 'detailOptions',
  ]);
  assert.equal(payload.slug, 'ai-developer');
  assert.equal(payload.title, 'AI Developer');
  assert.equal(payload.country, 'India');
  assert.equal(payload.timezone, 'Asia/Kolkata');
  assert.equal(payload.writtenQuestions, AIDEV_WRITTEN_QUESTIONS);
  for (const q of payload.writtenQuestions) assert.deepEqual(Object.keys(q), ['id', 'label', 'minWords']);
  assert.equal(payload.questions.length, 12);
  assert.deepEqual(payload.questions, publicQuestionsFor('india_aidev'));
  assert.deepEqual(payload.limits, { cvMaxBytes: 10485760 });
  assert.equal(payload.detailOptions, AIDEV_DETAIL_OPTIONS);
  assert.deepEqual(Object.keys(payload.detailOptions), ['qualifications', 'experience', 'heardFrom', 'noticePeriods']);
});

test('no score reaches the AI Developer form, and the multi-selects are marked', () => {
  const payload = publicRolePayload('ai-developer');
  assert.equal(JSON.stringify(payload).includes('"score"'), false);
  assert.deepEqual(payload.questions.filter((q) => q.multi).map((q) => q.id), ['q3', 'q8']);
  for (const q of payload.questions) {
    assert.deepEqual(Object.keys(q), q.multi ? ['id', 'question', 'multi', 'options'] : ['id', 'question', 'options']);
    for (const o of q.options) assert.deepEqual(Object.keys(o), ['label']);
  }
});

test('the payload\'s limits are a fresh object each time; the data cannot be changed', () => {
  const a = publicRolePayload('ai-developer');
  a.limits.cvMaxBytes = 1;
  assert.equal(publicRolePayload('ai-developer').limits.cvMaxBytes, 10485760);
  assert.throws(() => {
    AIDEV_QUESTIONS[0].options[0].score = 99;
  }, TypeError);
  assert.throws(() => {
    AIDEV_DETAIL_OPTIONS.experience.push('50 years');
  }, TypeError);
});

test('the model review labels AI Developer answers with its own questions', () => {
  const answers = Object.fromEntries(AIDEV_WRITTEN_QUESTIONS.map((q, i) => [q.id, `answer number ${i + 1}`]));
  const prompt = buildPrompt({ role: 'india_aidev', writtenAnswers: answers, mcqAnswers: { q8: [0, 1] }, cvText: '' });

  // Prompt version 2: the workplace, not "(remote, India)", then the brief.
  assert.ok(prompt.startsWith('ROLE: AI Developer (fully remote in India, UK hours)\n\n--- WHAT THIS ROLE NEEDS ---\n'));
  for (const [i, q] of AIDEV_WRITTEN_QUESTIONS.entries()) {
    assert.ok(prompt.includes(`Q: ${q.label}\nA: answer number ${i + 1}`), `${q.id} is labelled`);
  }
  for (const q of AIDEV_QUESTIONS) assert.ok(prompt.includes(`Q: ${q.question}\n`), q.id);
  assert.ok(prompt.includes('Chose: n8n / Make / Zapier; Node.js or Python backend with a REST API'));
  for (const q of WRITTEN_QUESTIONS) assert.ok(!prompt.includes(q.label));
  assert.doesNotMatch(prompt, /paralegal/i);
  // Weights never go to the model.
  assert.doesNotMatch(prompt, /score/i);
});
