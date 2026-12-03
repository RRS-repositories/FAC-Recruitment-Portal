import { registerTemplate } from '../lib/templates.js';
import { readEvidence } from '../lib/contracts/evidenceStore.js';
import { formatDayIn, formatTimeIn } from '../lib/zonedTime.js';
import { publicBaseUrl, SIGN_OFF } from './context.js';
import { button, callout, detail, greeting, p, shell, esc } from './layout.js';

/**
 * The contract emails.
 *
 * Registered from their own file, imported by the contracts module, rather
 * than added to templates/index.js: that file's TEMPLATE_COUNT is pinned by
 * existing tests, and the contract feature is built standalone so that
 * nothing existing changes until it is connected. Anything that mounts the
 * portal loads router.js, which loads this through routes/contracts.js, so
 * the outbox can always render them.
 *
 * Everything an email needs is in the queued row's vars -- a standalone
 * contract has no applicant row to look up, and the contract's own facts were
 * frozen when it was sent. The one exception is the signed copy: its PDF is
 * read from the evidence store when the email is SENT, hash-checked, so the
 * queue never holds a document and a missing file is retried, not skipped.
 *
 * The link carries the /recruitment prefix through publicBaseUrl(), as every
 * candidate link must.
 */

export const contractUrl = (token) => `${publicBaseUrl()}/contract/${token}`;

const firstNameOf = (name) => String(name ?? '').trim().split(/\s+/)[0] || 'there';

const SAMPLE = {
  candidateName: 'Thandi Nkosi',
  token: 'sample-contract-token',
  expiryDays: 7,
  templateLabel: 'Sales (South Africa)',
};

const HOW = 'You will be able to read the whole contract, then sign it on screen with your finger or mouse. It takes a few minutes.';
const AFTER = 'Once you have signed, you will be able to download your copy straight away, and we will email it to you as well.';
const QUESTIONS = 'If anything in the contract is unclear, or you think something is wrong, reply to this email before signing and we will help.';

/*
 * What the candidate must know before signing (decided 3 Dec 2026): a six-week
 * probation, a permanent contract after it, the training fee if they leave or
 * are let go, and training details to follow in another email. No amount is
 * given here -- the contract itself sets it out.
 */
const POINTS_HEADING = 'Before you sign, please note:';
const POINTS = Object.freeze([
  'This is a probation contract for 6 weeks.',
  'Once you pass the 6-week probation, you will be offered a permanent contract.',
  'If you leave, or your contract is ended, the cost of your training will be deducted from what is owed to you. The amount is set out in the contract.',
  'Details of your training will be sent to you in a separate email.',
]);
const POINTS_TEXT = [POINTS_HEADING, ...POINTS.map((point) => `  • ${point}`)].join('\n');
const POINTS_HTML =
  p(`<strong>${esc(POINTS_HEADING)}</strong>`) +
  `<ul style="margin:0 0 16px;padding-left:22px;font-size:15px;line-height:1.7;color:#374151;">${POINTS.map((point) => `<li style="margin:0 0 6px;">${esc(point)}</li>`).join('')}</ul>`;

registerTemplate({
  key: 'recruit.contract.sent',
  title: 'Your probation contract is ready to sign',
  audience: 'candidate',
  when: 'When a manager sends a contract.',
  description: 'Carries the link to read and sign the contract on screen, and the four points to know first: 6-week probation, permanent contract after it, the training fee on leaving, training details to follow. The link expires; the email says when.',
  mergeFields: ['candidateName', 'token', 'expiryDays'],
  sample: SAMPLE,
  render: (data) => {
    const name = firstNameOf(data.candidateName);
    const link = contractUrl(data.token);
    const days = data.expiryDays ?? 7;
    const OPENING = 'Congratulations again. Your 6-week probation contract is ready for you to read and sign.';
    const DEADLINE = `The link is personal to you and works for ${days} days.`;
    return {
      subject: 'Your 6-week probation contract is ready to sign',
      text: [
        `Dear ${name},`, '', OPENING, '', POINTS_TEXT, '', HOW, '',
        `▶ Read and sign my contract: ${link}`, '',
        DEADLINE, '', AFTER, '', QUESTIONS, '', SIGN_OFF,
      ].join('\n'),
      html: shell({
        heading: 'Your probation contract is ready',
        preview: `Your 6-week probation contract is ready to read and sign, ${name}.`,
        body: [
          greeting(name),
          p(esc(OPENING)),
          POINTS_HTML,
          p(esc(HOW)),
          button(link, 'Read and sign my contract'),
          callout(esc(DEADLINE)),
          p(esc(AFTER)),
          p(esc(QUESTIONS)),
        ].join('\n'),
      }),
    };
  },
});

registerTemplate({
  key: 'recruit.contract.link',
  title: 'A new link to sign your contract',
  audience: 'candidate',
  when: 'When a manager sends the contract link again.',
  description: 'The same contract, with a new link and the same four points. Says plainly that any earlier link has stopped working.',
  mergeFields: ['candidateName', 'token', 'expiryDays'],
  sample: SAMPLE,
  render: (data) => {
    const name = firstNameOf(data.candidateName);
    const link = contractUrl(data.token);
    const days = data.expiryDays ?? 7;
    const OPENING = 'Here is a new link to read and sign your 6-week probation contract. The contract itself has not changed.';
    const DEADLINE = `This link works for ${days} days. Any earlier link we sent you no longer works.`;
    return {
      subject: 'A new link to sign your probation contract',
      text: [
        `Dear ${name},`, '', OPENING, '', POINTS_TEXT, '',
        `▶ Read and sign my contract: ${link}`, '',
        DEADLINE, '', AFTER, '', QUESTIONS, '', SIGN_OFF,
      ].join('\n'),
      html: shell({
        heading: 'A new link for your contract',
        preview: `A new link to sign your probation contract, ${name}.`,
        body: [
          greeting(name),
          p(esc(OPENING)),
          POINTS_HTML,
          button(link, 'Read and sign my contract'),
          callout(esc(DEADLINE)),
          p(esc(AFTER)),
          p(esc(QUESTIONS)),
        ].join('\n'),
      }),
    };
  },
});

// ── After signing, and the reminder ─────────────────────────────────────────

const UK = 'Europe/London';
const whenUk = (iso) => {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? '' : `${formatDayIn(at, UK)}, ${formatTimeIn(at, UK)} UK time`;
};

/** Where a manager reads the contract. /admin sits beside /recruitment on the same host. */
export const adminContractsUrl = () => {
  try {
    return `${new URL(publicBaseUrl()).origin}/admin/contracts`;
  } catch {
    return '/admin/contracts';
  }
};

export const SIGNED_COPY_NAME = 'contract-for-services-signed.pdf';

/**
 * The signed PDF, read when the email is sent and checked against the hash
 * recorded at signing. Throws when it cannot be read, so the outbox retries
 * rather than sending a "here is your copy" email with no copy.
 */
async function loadSignedCopy(row, db) {
  const id = row.vars?.contractId;
  if (!id) throw new Error('signed-copy email has no contract id');
  const { rows } = await db.query(
    `SELECT signed_pdf_key, signed_pdf_sha256 FROM recruit_contracts WHERE id = $1 AND status = 'signed'`,
    [id],
  );
  if (!rows[0]) throw new Error(`contract ${id} is not signed`);
  const read = await readEvidence({ key: rows[0].signed_pdf_key, expectedSha256: rows[0].signed_pdf_sha256 });
  if (!read.ok) throw new Error(`contract ${id}: signed PDF unreadable (${read.reason})`);
  return { signedPdf: read.buffer };
}

registerTemplate({
  key: 'recruit.contract.signed',
  title: 'Your signed contract',
  audience: 'candidate',
  when: 'When the candidate signs their contract.',
  description: 'Confirms the signature and attaches the signed PDF, read from the evidence store and hash-checked at the moment it is sent.',
  mergeFields: ['candidateName', 'signedAt'],
  sample: { candidateName: SAMPLE.candidateName, signedAt: '2026-12-03T10:15:00Z' },
  load: loadSignedCopy,
  render: (data) => {
    const name = firstNameOf(data.candidateName);
    const when = whenUk(data.signedAt);
    const OPENING = `Thank you for signing your Contract for Services${when ? ` on ${when}` : ''}.`;
    const COPY = 'Your signed copy is attached to this email. Please keep it somewhere safe.';
    const NEXT = 'We will be in touch about your start. If you have any questions in the meantime, reply to this email.';
    return {
      subject: 'Your signed Contract for Services',
      text: [`Dear ${name},`, '', OPENING, '', COPY, '', NEXT, '', SIGN_OFF].join('\n'),
      html: shell({
        heading: 'Your contract is signed',
        preview: `Your signed contract is attached, ${name}.`,
        body: [greeting(name), p(esc(OPENING)), callout(esc(COPY)), p(esc(NEXT))].join('\n'),
      }),
      ...(data.signedPdf
        ? { attachments: [{ filename: SIGNED_COPY_NAME, content: data.signedPdf, contentType: 'application/pdf' }] }
        : {}),
    };
  },
});

registerTemplate({
  key: 'recruit.contract.signed.manager',
  title: 'A contract has been signed',
  audience: 'internal',
  when: 'When a candidate signs; sent to the manager who sent the contract.',
  description: 'Says who signed and when, with a link to the Contracts page. Carries no document: the signed copy stays behind the login.',
  mergeFields: ['candidateName', 'signedAt', 'managerName'],
  sample: { candidateName: SAMPLE.candidateName, signedAt: '2026-12-03T10:15:00Z', managerName: 'Alex Morgan' },
  render: (data) => {
    const name = firstNameOf(data.managerName);
    const who = String(data.candidateName ?? '').trim() || 'A candidate';
    const when = whenUk(data.signedAt);
    const link = adminContractsUrl();
    const OPENING = `${who} has signed their Contract for Services.`;
    return {
      subject: `Contract signed — ${who}`,
      text: [`Hi ${name},`, '', OPENING, ...(when ? [`Signed: ${when}`] : []), '', `Open the Contracts page: ${link}`].join('\n'),
      html: shell({
        heading: 'Contract signed',
        preview: OPENING,
        body: [
          greeting(name),
          p(esc(OPENING)),
          when ? detail('Signed', when) : '',
          button(link, 'Open the Contracts page'),
        ].join('\n'),
      }),
    };
  },
});

registerTemplate({
  key: 'recruit.contract.reminder',
  title: 'Reminder: your contract is waiting',
  audience: 'candidate',
  when: 'Once, when a contract link has been open for a while and is still unsigned.',
  description: 'A gentle reminder with the link\'s expiry. Carries no link -- only its hash is kept -- so it points to the earlier email and offers a new one.',
  mergeFields: ['candidateName', 'expiresAt'],
  sample: { candidateName: SAMPLE.candidateName, expiresAt: '2026-12-10T10:15:00Z' },
  render: (data) => {
    const name = firstNameOf(data.candidateName);
    const until = whenUk(data.expiresAt);
    const OPENING = 'Your Contract for Services is still waiting for your signature.';
    const WHERE = 'Please use the "Read and sign my contract" button in the email we sent you earlier.';
    const DEADLINE = until ? `That link works until ${until}.` : 'That link will stop working soon.';
    const LOST = 'If you cannot find that email, or the link no longer works, reply to this one and we will send you a new link.';
    return {
      subject: 'Reminder: your Contract for Services is waiting to be signed',
      text: [`Dear ${name},`, '', OPENING, '', WHERE, '', DEADLINE, '', LOST, '', QUESTIONS, '', SIGN_OFF].join('\n'),
      html: shell({
        heading: 'Your contract is waiting',
        preview: `A reminder to sign your contract, ${name}.`,
        body: [greeting(name), p(esc(OPENING)), p(esc(WHERE)), callout(esc(DEADLINE)), p(esc(LOST)), p(esc(QUESTIONS))].join('\n'),
      }),
    };
  },
});

/** Imported for its side effect; the keys, so a caller can assert they loaded. */
export const CONTRACT_TEMPLATE_KEYS = Object.freeze([
  'recruit.contract.sent',
  'recruit.contract.link',
  'recruit.contract.signed',
  'recruit.contract.signed.manager',
  'recruit.contract.reminder',
]);
