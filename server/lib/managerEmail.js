import path from 'node:path';
import { sender } from './mailer.js';

/**
 * An email a manager writes to one candidate, by hand.
 *
 * Every other email in the portal is a template the system renders. This one
 * is free text from a person, so three things are decided here rather than
 * trusted from the browser: who it claims to be from, who receives it, and
 * what HTML ends up in it.
 *
 * ── Why the body arrives as a tree and not as HTML ─────────────────────────
 *
 * The compose box is a rich-text editor, and the obvious thing to send is its
 * innerHTML. That would make the server an HTML sanitiser — a parser of
 * hostile input, which is exactly the kind of code that is wrong in ways
 * nobody notices. Instead the browser walks its own editor and sends a small
 * tree of the few things the toolbar can make: paragraphs, line breaks, bold,
 * italic, underline, two kinds of list, and links. This module checks that
 * tree node by node and writes the HTML itself, escaping every piece of text.
 * There is no path by which markup the candidate's mail client would execute
 * can be typed, pasted or forged into the email.
 */

export const MANAGER_TEMPLATE = 'recruit.manager.message';

/** What one email may carry. Server-side, so the compose box cannot raise them. */
export const LIMITS = Object.freeze({
  subject: 200,
  // Characters of text across the whole body — a long letter is a few thousand.
  bodyText: 50_000,
  nodes: 5_000,
  depth: 12,
  recipients: 10, // each of Cc and Bcc
  files: 5,
  fileBytes: 10 * 1024 * 1024,
  totalBytes: 20 * 1024 * 1024,
});

/**
 * What may be attached. By extension, with the type it is sent as — the
 * browser's claimed type is not used. Documents and pictures a recruitment
 * email plausibly carries; nothing a mail filter would quarantine.
 */
export const ATTACHMENT_TYPES = Object.freeze({
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
});

/**
 * Who a manager's email is from.
 *
 * MANAGER_MAIL_FROM names one mailbox for every manager — decided 3 Dec 2026,
 * so a candidate's reply lands in one inbox whoever wrote to them. It is also
 * the Reply-To. Unset, it falls back to the portal's own sender, and the
 * compose box shows whichever address is actually in use, so the fallback is
 * visible rather than silent.
 *
 * The SMTP account must be allowed to send as this address (Office 365:
 * "Send As" on that mailbox), or the server will refuse every send — which
 * the manager sees, because these are sent while they wait.
 */
export function managerSender(env = process.env) {
  const address = (env.MANAGER_MAIL_FROM || '').trim();
  if (!address) return { ...sender(), configured: false };
  const name = (env.MANAGER_MAIL_FROM_NAME || sender().name).trim();
  return { address, name, formatted: `"${name.replace(/"/g, '')}" <${address}>`, configured: true };
}

// Deliberately plain: one @, no spaces or angle brackets, a dot in the domain.
// Strict enough that nothing can smuggle a second header or recipient in.
const EMAIL = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;

export class EmailInputError extends Error {
  constructor(message, field) {
    super(message);
    this.field = field;
  }
}

/** Cc or Bcc: a comma/semicolon-separated string, or an array. */
export function parseRecipients(value, field) {
  const parts = (Array.isArray(value) ? value : String(value ?? '').split(/[,;]/))
    .map((s) => String(s).trim())
    .filter(Boolean);
  const unique = [...new Set(parts.map((s) => s.toLowerCase()))];
  if (unique.length > LIMITS.recipients) {
    throw new EmailInputError(`At most ${LIMITS.recipients} addresses in ${field}.`, field);
  }
  for (const address of unique) {
    if (address.length > 254 || !EMAIL.test(address)) {
      throw new EmailInputError(`"${address}" is not an email address.`, field);
    }
  }
  return unique;
}

export function checkSubject(value) {
  // One line: a line break in a subject is how a header gets injected.
  const subject = String(value ?? '').replace(/\s*[\r\n]+\s*/g, ' ').trim();
  if (!subject) throw new EmailInputError('Add a subject.', 'subject');
  if (subject.length > LIMITS.subject) {
    throw new EmailInputError(`Keep the subject under ${LIMITS.subject} characters.`, 'subject');
  }
  return subject;
}

// ── The body ────────────────────────────────────────────────────────────────

const BLOCKS = new Set(['p', 'ul', 'ol', 'li']);
const INLINE = new Set(['b', 'i', 'u', 'a']);

const escapeHtml = (s) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Only web and mail links. `javascript:`, `data:` and the rest are refused. */
export function safeHref(href) {
  const value = String(href ?? '').trim();
  if (!/^(https?:\/\/|mailto:)/i.test(value) || value.length > 2000) return null;
  try {
    // A URL that does not parse is not a link worth sending.
    const url = new URL(value);
    return ['http:', 'https:', 'mailto:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * Checks the tree and renders it, in one walk.
 *
 * A node is a string (text), `{ t: 'br' }`, or `{ t, c: [children] }` with
 * `href` on a link. Anything else — an unknown tag, a style, an attribute —
 * is refused outright rather than dropped: the editor cannot produce it, so
 * receiving it means a bug or a forgery, and either way the manager should
 * see a refusal rather than an email that differs from what they wrote.
 *
 * Returns `{ html, text }`; text is the plain alternative every email carries.
 */
export function renderBody(doc) {
  if (!Array.isArray(doc)) throw new EmailInputError('The message could not be read.', 'body');

  let nodes = 0;
  let chars = 0;

  const walk = (list, depth, ctx) => {
    if (!Array.isArray(list)) throw new EmailInputError('The message could not be read.', 'body');
    if (depth > LIMITS.depth) throw new EmailInputError('The message is nested too deeply.', 'body');
    let html = '';
    let text = '';
    list.forEach((node, index) => {
      nodes += 1;
      if (nodes > LIMITS.nodes) throw new EmailInputError('The message is too long.', 'body');

      if (typeof node === 'string') {
        chars += node.length;
        if (chars > LIMITS.bodyText) throw new EmailInputError('The message is too long.', 'body');
        html += escapeHtml(node);
        text += node;
        return;
      }
      if (!node || typeof node !== 'object') {
        throw new EmailInputError('The message could not be read.', 'body');
      }
      const { t } = node;
      if (t === 'br') {
        html += '<br>';
        text += '\n';
        return;
      }
      if (!BLOCKS.has(t) && !INLINE.has(t)) {
        throw new EmailInputError('The message contains something the editor cannot make.', 'body');
      }
      const inner = walk(node.c ?? [], depth + 1, t === 'ul' || t === 'ol' ? t : ctx);

      if (t === 'p') {
        html += `<p style="margin:0 0 12px">${inner.html || '<br>'}</p>`;
        text += `${inner.text}\n\n`;
      } else if (t === 'ul' || t === 'ol') {
        html += `<${t} style="margin:0 0 12px;padding-left:24px">${inner.html}</${t}>`;
        text += `${inner.text}\n`;
      } else if (t === 'li') {
        html += `<li>${inner.html}</li>`;
        text += `${ctx === 'ol' ? `${index + 1}.` : '•'} ${inner.text.trim()}\n`;
      } else if (t === 'a') {
        const href = safeHref(node.href);
        if (!href) throw new EmailInputError('A link must start with https://, http:// or mailto:.', 'body');
        html += `<a href="${escapeHtml(href)}" style="color:#6d28d9">${inner.html}</a>`;
        text += inner.text === href ? href : `${inner.text} (${href})`;
      } else {
        // b, i, u
        html += `<${t}>${inner.html}</${t}>`;
        text += inner.text;
      }
    });
    return { html, text };
  };

  const out = walk(doc, 0, null);
  const text = out.text.replace(/\n{3,}/g, '\n\n').trim();
  if (!text) throw new EmailInputError('Write a message before sending.', 'body');

  return {
    html:
      '<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.55;color:#1f1d3a">' +
      `${out.html}</div>`,
    text,
  };
}

/**
 * Checks the uploaded files and shapes them for nodemailer.
 *
 * multer has already capped each file's size and the count; this checks the
 * total and the type, and sets the content type from the extension.
 */
export function checkAttachments(files = []) {
  if (files.length > LIMITS.files) {
    throw new EmailInputError(`At most ${LIMITS.files} attachments.`, 'attachments');
  }
  let total = 0;
  return files.map((file) => {
    const name = path.basename(String(file.originalname ?? 'attachment')).slice(0, 150);
    const type = ATTACHMENT_TYPES[path.extname(name).toLowerCase()];
    if (!type) {
      throw new EmailInputError(
        `"${name}" is not a type that can be attached. Use PDF, Word, Excel, CSV, text, JPG or PNG.`,
        'attachments',
      );
    }
    total += file.buffer?.length ?? 0;
    if (total > LIMITS.totalBytes) {
      throw new EmailInputError('Attachments come to more than 20 MB together.', 'attachments');
    }
    return { filename: name, content: file.buffer, contentType: type };
  });
}
