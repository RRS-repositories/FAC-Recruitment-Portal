import test from 'node:test';
import assert from 'node:assert/strict';

import {
  EmailInputError,
  LIMITS,
  checkAttachments,
  checkSubject,
  managerSender,
  parseRecipients,
  renderBody,
  safeHref,
} from './managerEmail.js';

/**
 * The hand-written email. What matters: nothing a manager types, pastes or a
 * forged request sends can put markup into the email; links are web or mail
 * links only; and who it is from is the configured mailbox, visibly.
 */

const refused = (fn, field) =>
  assert.throws(fn, (e) => e instanceof EmailInputError && (!field || e.field === field));

// ── The body ────────────────────────────────────────────────────────────────

test('text is escaped, never interpreted', () => {
  const { html, text } = renderBody([{ t: 'p', c: ['<script>alert(1)</script> & "quotes"'] }]);
  assert.doesNotMatch(html, /<script/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; &quot;quotes&quot;/);
  assert.equal(text, '<script>alert(1)</script> & "quotes"', 'the plain part reads as typed');
});

test('the toolbar’s formatting renders', () => {
  const { html, text } = renderBody([
    { t: 'p', c: ['Hello ', { t: 'b', c: ['Thandi'] }, ',', { t: 'br' }, { t: 'i', c: ['welcome'] }] },
    { t: 'ul', c: [{ t: 'li', c: ['one'] }, { t: 'li', c: [{ t: 'u', c: ['two'] }] }] },
    { t: 'ol', c: [{ t: 'li', c: ['first'] }, { t: 'li', c: ['second'] }] },
  ]);
  assert.match(html, /<b>Thandi<\/b>/);
  assert.match(html, /<br>/);
  assert.match(html, /<i>welcome<\/i>/);
  assert.match(html, /<ul[^>]*><li>one<\/li><li><u>two<\/u><\/li><\/ul>/);
  assert.match(text, /Hello Thandi,\nwelcome/);
  assert.match(text, /• one\n• two/);
  assert.match(text, /1\. first\n2\. second/);
});

test('anything the editor cannot make is refused, not quietly dropped', () => {
  for (const forged of [
    [{ t: 'script', c: ['x'] }],
    [{ t: 'img', src: 'x' }],
    [{ t: 'p', c: [{ t: 'span', c: ['x'] }] }],
    [{ t: 'p', c: [42] }],
    [null],
    'not a list',
    { t: 'p' },
  ]) {
    refused(() => renderBody(forged), 'body');
  }
});

test('attributes other than a link’s href never reach the HTML', () => {
  const { html } = renderBody([{ t: 'p', style: 'x', onclick: 'y', c: ['hi'] }]);
  assert.doesNotMatch(html, /onclick|style="x"/);
});

test('links are web or mail links only', () => {
  const { html, text } = renderBody([
    { t: 'p', c: [{ t: 'a', href: 'https://example.com/a?b=1&c="2"', c: ['the form'] }] },
  ]);
  assert.match(html, /<a href="https:\/\/example\.com\/a\?b=1&amp;c=%222%22"/);
  assert.match(text, /the form \(https:\/\/example\.com/);

  for (const href of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,x', 'vbscript:x', '//evil', 'ftp://x', '']) {
    assert.equal(safeHref(href), null, href);
    refused(() => renderBody([{ t: 'p', c: [{ t: 'a', href, c: ['x'] }] }]), 'body');
  }
  assert.equal(safeHref('mailto:someone@example.com'), 'mailto:someone@example.com');
});

test('an empty message is refused', () => {
  refused(() => renderBody([]), 'body');
  refused(() => renderBody([{ t: 'p', c: ['   '] }, { t: 'p', c: [{ t: 'br' }] }]), 'body');
});

test('size and depth are bounded', () => {
  refused(() => renderBody([{ t: 'p', c: ['x'.repeat(LIMITS.bodyText + 1)] }]), 'body');
  let deep = ['x'];
  for (let i = 0; i < LIMITS.depth + 2; i += 1) deep = [{ t: 'b', c: deep }];
  refused(() => renderBody([{ t: 'p', c: deep }]), 'body');
  refused(() => renderBody(Array.from({ length: LIMITS.nodes + 1 }, () => ({ t: 'br' }))), 'body');
});

// ── Subject and recipients ──────────────────────────────────────────────────

test('the subject is required, one line, and bounded', () => {
  assert.equal(checkSubject('  Your offer \r\n Bcc: x@y.z '), 'Your offer Bcc: x@y.z', 'no header injection');
  refused(() => checkSubject('   '), 'subject');
  refused(() => checkSubject('x'.repeat(LIMITS.subject + 1)), 'subject');
});

test('Cc and Bcc take real addresses, de-duplicated, and a bounded number of them', () => {
  assert.deepEqual(parseRecipients('a@x.co, B@x.co; a@x.co', 'cc'), ['a@x.co', 'b@x.co']);
  assert.deepEqual(parseRecipients('', 'cc'), []);
  assert.deepEqual(parseRecipients(undefined, 'bcc'), []);
  for (const bad of ['not-an-email', 'a@b', 'x@y.z\r\nBcc: e@f.g', '"x" <x@y.z>', 'a b@c.d']) {
    refused(() => parseRecipients(bad, 'cc'), 'cc');
  }
  const many = Array.from({ length: LIMITS.recipients + 1 }, (_, i) => `p${i}@x.co`).join(',');
  refused(() => parseRecipients(many, 'bcc'), 'bcc');
});

// ── Attachments ─────────────────────────────────────────────────────────────

test('attachments: allowed types, typed by extension, total bounded', () => {
  const file = (originalname, n = 10, mimetype = 'application/x-anything') => ({
    originalname,
    mimetype,
    buffer: Buffer.alloc(n),
  });
  const out = checkAttachments([file('Offer.PDF'), file('../../etc/passwd.png')]);
  assert.equal(out[0].contentType, 'application/pdf', 'the browser’s claimed type is not used');
  assert.equal(out[1].filename, 'passwd.png', 'no path survives');

  for (const name of ['run.exe', 'page.html', 'x.svg', 'macro.docm', 'noext']) {
    refused(() => checkAttachments([file(name)]), 'attachments');
  }
  refused(() => checkAttachments(Array.from({ length: LIMITS.files + 1 }, () => file('a.pdf'))), 'attachments');
  refused(
    () => checkAttachments([file('a.pdf', LIMITS.fileBytes), file('b.pdf', LIMITS.fileBytes), file('c.pdf', 10)]),
    'attachments',
  );
});

// ── Who it is from ──────────────────────────────────────────────────────────

test('the configured mailbox sends; unset, the portal’s sender does, and says so', () => {
  const set = managerSender({ MANAGER_MAIL_FROM: 'hiring@example.test', MANAGER_MAIL_FROM_NAME: 'Hiring "Team"' });
  assert.equal(set.address, 'hiring@example.test');
  assert.equal(set.configured, true);
  assert.equal(set.formatted, '"Hiring Team" <hiring@example.test>');

  const unset = managerSender({});
  assert.equal(unset.configured, false, 'the compose box can say it is the fallback');
  assert.ok(unset.address.includes('@'));
});
