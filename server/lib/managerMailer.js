import os from 'node:os';
import { mailMode, sendMail, verifyMail } from './mailer.js';
import { managerSender } from './managerEmail.js';

/**
 * The connection a manager's hand-written emails go out on.
 *
 * Kept apart from everything else on purpose (decided 4 Dec 2026): which
 * mailbox managers write from may change, and so may the provider behind it.
 * Everything about that choice is in the MANAGER_SMTP_* settings read here,
 * so changing it is a settings change and a restart -- no code.
 *
 *   MANAGER_SMTP_HOST unset -> the portal's own connection (SMTP_*), exactly
 *                              as before this file existed.
 *   MANAGER_SMTP_HOST set   -> a connection of their own, signed in as
 *                              MANAGER_SMTP_USER. For a mailbox the main
 *                              account cannot "send as" -- e.g. a Google
 *                              Workspace mailbox while SMTP_* is Office 365.
 *
 * MANAGER_SMTP_AUTH=none says the server needs no sign-in on purpose -- a
 * relay that trusts this machine by its IP address (Google Workspace's "SMTP
 * relay service", for one). Then no user or password is expected or warned
 * about.
 *
 * MANAGER_SMTP_NAME is the name this machine gives itself when it greets the
 * mail server. Unset, it is the machine's own host name. Nodemailer would
 * otherwise send "[127.0.0.1]" for a host name with no dot in it (crm-prod is
 * one), and Google's relay refuses that greeting outright: "421 4.7.0 Try
 * again later" at EHLO, found on 4 Dec 2026.
 *
 * Only the manager compose email uses it. Every template, reminder and
 * decision email stays on the portal's own connection.
 *
 * Where the main mail is written to disk (SMTP_HOST unset: development, or a
 * box with no mailbox yet), manager emails are written to disk too, whatever
 * MANAGER_SMTP_* says. A laptop with a copied .env must never send for real.
 *
 * The connection itself is built by mailer.js, so it goes through whatever
 * that repository's mailer goes through -- in the CRM, the estate's
 * send-safety layer (incident hold, ledger, dead-address and do-not-contact
 * guards). This file is the same in both repositories.
 */

const hostName = () => os.hostname() || 'localhost.localdomain';

/** The manager connection's settings, or null when managers use the main one. */
export function managerSmtp(env = process.env) {
  const host = String(env.MANAGER_SMTP_HOST ?? '').trim();
  if (!host) return null;
  const noAuth = String(env.MANAGER_SMTP_AUTH ?? '').trim().toLowerCase() === 'none';
  const user = noAuth ? '' : String(env.MANAGER_SMTP_USER ?? '').trim();
  return {
    host,
    port: Number(env.MANAGER_SMTP_PORT || 587),
    // 587 is STARTTLS: `secure: false` plus an upgrade. Only 465 wants true.
    secure: String(env.MANAGER_SMTP_SECURE ?? '').trim() === 'true',
    auth: user ? { user, pass: String(env.MANAGER_SMTP_PASSWORD ?? '') } : undefined,
    noAuth,
    name: String(env.MANAGER_SMTP_NAME ?? '').trim() || hostName(),
  };
}

/**
 * How a manager's email will travel, in words the compose box can show.
 * Never includes the password.
 *
 *   kind: 'file' | 'main' | 'own'
 *   warning: a sentence when something is set up in a way that will not do
 *            what was meant, else null
 */
export function managerRoute(env = process.env) {
  if (mailMode() === 'file') {
    return { kind: 'file', host: null, user: null, warning: null };
  }
  const own = managerSmtp(env);
  if (!own) {
    return { kind: 'main', host: env.SMTP_HOST ?? null, user: env.SMTP_USER ?? null, warning: null };
  }
  const from = managerSender(env);
  let warning = null;
  if (own.noAuth) {
    warning = null;
  } else if (!own.auth) {
    warning = 'MANAGER_SMTP_HOST is set but MANAGER_SMTP_USER is not, so the manager mail server will most likely refuse to send.';
  } else if (!own.auth.pass) {
    warning = 'MANAGER_SMTP_PASSWORD is not set, so the manager mail server will refuse to send.';
  } else if (from.configured && own.auth.user.toLowerCase() !== from.address.toLowerCase()) {
    // Google, for one, replaces the From with the signed-in mailbox unless the
    // address is set up as an alias of it -- so say so before it happens.
    warning = `Signed in as ${own.auth.user} but sending as ${from.address}. Unless that address is an alias of the signed-in mailbox, the provider may reject the email or change the sender.`;
  }
  return { kind: 'own', host: own.host, user: own.auth?.user ?? null, warning };
}

/**
 * Sends one manager email on the manager connection. Throws on failure, like
 * sendMail: the manager is waiting, and sees the mail server's own words.
 */
export async function sendManagerMail(message, { env = process.env, send = sendMail } = {}) {
  const own = mailMode() === 'file' ? null : managerSmtp(env);
  return own ? send(message, { smtp: own }) : send(message);
}

/** Checks the manager connection answers, without sending anything. */
export async function verifyManagerMail({ env = process.env, verify = verifyMail } = {}) {
  const own = mailMode() === 'file' ? null : managerSmtp(env);
  if (!own) return { ...(await verify()), separate: false };
  return { ...(await verify({ smtp: own })), separate: true };
}
