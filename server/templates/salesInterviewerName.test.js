import test from 'node:test';
import assert from 'node:assert/strict';

process.env.PUBLIC_BASE_URL = 'https://example.test/recruitment';

const { getTemplate } = await import('../lib/templates.js');
const { loadContext } = await import('./context.js');
await import('./index.js');

/**
 * A Sales candidate's emails never name the interviewer (decided 3 Dec 2026):
 * they say "our team" instead. Every other role still names them, and an
 * email to the team about a Sales interview still names them too.
 */

const NAME = 'Priya Interviewer';

// Every email a candidate can receive that mentions their interview.
const CANDIDATE = [
  'recruit.sales.accept',
  'recruit.booking.confirmed',
  'recruit.meet.link',
  'recruit.reminder.24h',
  'recruit.reminder.10m',
  'recruit.noshow',
  'recruit.noshow.rebook',
  'recruit.interview.selected',
  'recruit.interview.not_selected',
];

async function contextFor(role) {
  const record = {
    full_name: 'Casey Candidate',
    email: 'casey@example.test',
    role,
    interviewer_name: NAME,
    interviewer_email: 'interviewer@example.test',
    interviewer_tz: 'Asia/Kolkata',
    candidate_tz: 'Africa/Johannesburg',
    starts_at: new Date('2026-12-08T12:00:00Z'),
    ends_at: new Date('2026-12-08T12:30:00Z'),
    meet_link: 'https://meet.example.test/abc',
    applicant_status: 'interview_booked',
    interview_status: 'booked',
  };
  const db = { query: async () => ({ rows: [record] }) };
  const context = await loadContext({ applicant_id: '1', interview_id: '2' }, db);
  return { ...context, token: 'tok123', moved: false };
}

const everything = (out) => JSON.stringify(out);

for (const key of CANDIDATE) {
  test(`${key}: a Sales candidate is not told who is interviewing them`, async () => {
    const out = getTemplate(key).render(await contextFor('sa_sales'));
    assert.equal(everything(out).includes(NAME), false);
    assert.equal(everything(out).includes('Priya'), false);
    assert.doesNotMatch(everything(out), /Admin Manager/);
  });
}

test('the Sales emails read "our team" where the name was', async () => {
  const data = await contextFor('sa_sales');
  assert.match(getTemplate('recruit.booking.confirmed').render(data).text, /Your interview with our team is booked for/);
  assert.match(
    getTemplate('recruit.sales.accept').render(data).text,
    /The next step is a video interview with our team to discuss the role/,
  );
  const rebook = getTemplate('recruit.noshow.rebook').render(data);
  assert.match(rebook.html, />Our team was waiting for you/);
  assert.match(rebook.text, /with our team at/);
});

test('every other role still names the interviewer, exactly as before', async () => {
  for (const role of ['sa_paralegal', 'india_intern', 'india_aidev']) {
    const data = await contextFor(role);
    assert.equal(data.interviewerName, NAME, role);
    assert.equal(data.interviewerHidden, false, role);
    assert.match(getTemplate('recruit.booking.confirmed').render(data).text, new RegExp(`Your interview with ${NAME} is booked`));
  }
  const sa = await contextFor('sa_paralegal');
  assert.match(getTemplate('recruit.sa.accept').render(sa).text, new RegExp(`with ${NAME}, our Admin Manager, to discuss`));
  assert.match(getTemplate('recruit.noshow.rebook').render(sa).html, new RegExp(`>${NAME} was waiting for you`));
});

test('a Sales guest is still told who is taking the interview', async () => {
  const data = await contextFor('sa_sales');
  const out = getTemplate('recruit.interviewer.booked').render({ ...data, guest: true });
  assert.match(out.text, new RegExp(`booked an interview with ${NAME}\. You are invited to it\.`));
});

test('the Templates page previews the Sales shortlisting email as sent', () => {
  const tpl = getTemplate('recruit.sales.accept');
  const out = tpl.render(tpl.sample);
  assert.match(out.text, /video interview with our team to discuss/);
  assert.doesNotMatch(everything(out), /Admin Manager/);
});
