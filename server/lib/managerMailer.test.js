import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * The manager connection: its own settings, kept apart from the portal's main
 * mail connection, and switched by settings alone.
 */

const MAIL_DIR = await mkdtemp(path.join(os.tmpdir(), 'fac-manager-mail-'));
process.env.MAIL_FILE_DIR = MAIL_DIR;

const { managerSmtp, managerRoute, sendManagerMail, verifyManagerMail } = await import('./managerMailer.js');

const OWN = {
  MANAGER_SMTP_HOST: 'smtp.example.test',
  MANAGER_SMTP_PORT: '587',
  MANAGER_SMTP_USER: 'joe@example.test',
  MANAGER_SMTP_PASSWORD: 'app-password',
  MANAGER_MAIL_FROM: 'joe@example.test',
};

/** Runs `fn` with SMTP_HOST set as given, then puts it back. */
async function withMainSmtp(host, fn) {
  const before = process.env.SMTP_HOST;
  if (host) process.env.SMTP_HOST = host;
  else delete process.env.SMTP_HOST;
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env.SMTP_HOST;
    else process.env.SMTP_HOST = before;
  }
}

test('settings: unset means "use the main connection"; set means a connection of its own', () => {
  assert.equal(managerSmtp({}), null);
  assert.equal(managerSmtp({ MANAGER_SMTP_HOST: '   ' }), null, 'blank is unset');
  assert.deepEqual(managerSmtp(OWN), {
    host: 'smtp.example.test',
    port: 587,
    secure: false,
    auth: { user: 'joe@example.test', pass: 'app-password' },
    noAuth: false,
    name: os.hostname(),
  });
  assert.equal(managerSmtp({ ...OWN, MANAGER_SMTP_PORT: '465', MANAGER_SMTP_SECURE: 'true' }).secure, true);
  assert.equal(managerSmtp({ MANAGER_SMTP_HOST: 'h' }).port, 587, 'port defaults to 587');
  assert.equal(managerSmtp({ MANAGER_SMTP_HOST: 'h' }).auth, undefined, 'no user, no sign-in');
});

test('route: says which connection, and never the password', async () => {
  await withMainSmtp('smtp.main.test', async () => {
    const main = managerRoute({ SMTP_HOST: 'smtp.main.test', SMTP_USER: 'recruitment@example.test' });
    assert.equal(main.kind, 'main');
    assert.equal(main.host, 'smtp.main.test');
    assert.equal(main.warning, null);

    const own = managerRoute(OWN);
    assert.deepEqual(own, { kind: 'own', host: 'smtp.example.test', user: 'joe@example.test', warning: null });
    assert.equal(JSON.stringify(own).includes('app-password'), false);
  });
});

test('route: warns, in words, when the settings cannot work', async () => {
  await withMainSmtp('smtp.main.test', async () => {
    assert.match(managerRoute({ ...OWN, MANAGER_SMTP_USER: '' }).warning, /MANAGER_SMTP_USER is not/);
    assert.match(managerRoute({ ...OWN, MANAGER_SMTP_PASSWORD: '' }).warning, /MANAGER_SMTP_PASSWORD is not set/);
    // Signed in as one mailbox, sending as another.
    assert.match(
      managerRoute({ ...OWN, MANAGER_MAIL_FROM: 'someone.else@example.test' }).warning,
      /Signed in as joe@example\.test but sending as someone\.else@example\.test/,
    );
    // Case does not matter for the same mailbox.
    assert.equal(managerRoute({ ...OWN, MANAGER_MAIL_FROM: 'Joe@Example.test' }).warning, null);
  });
});

test('greeting name: MANAGER_SMTP_NAME when set, else the machine name -- never left to nodemailer', () => {
  assert.equal(managerSmtp({ MANAGER_SMTP_HOST: 'h', MANAGER_SMTP_NAME: ' mail.example.test ' }).name, 'mail.example.test');
  assert.equal(managerSmtp({ MANAGER_SMTP_HOST: 'h', MANAGER_SMTP_NAME: '' }).name, os.hostname());
  assert.ok(managerSmtp({ MANAGER_SMTP_HOST: 'h' }).name.length > 0);
});

test('a relay that trusts this machine by address: MANAGER_SMTP_AUTH=none, no sign-in, no warning', async () => {
  const relay = { MANAGER_SMTP_HOST: 'smtp-relay.example.test', MANAGER_SMTP_AUTH: 'none', MANAGER_MAIL_FROM: 'joe@example.test' };
  assert.equal(managerSmtp(relay).auth, undefined);
  assert.equal(managerSmtp(relay).noAuth, true);
  // A user or password left over from before is ignored, never sent.
  assert.equal(managerSmtp({ ...relay, MANAGER_SMTP_USER: 'x', MANAGER_SMTP_PASSWORD: 'y' }).auth, undefined);
  await withMainSmtp('smtp.main.test', async () => {
    assert.deepEqual(managerRoute(relay), { kind: 'own', host: 'smtp-relay.example.test', user: null, warning: null });
  });
});

test('send: the manager connection when set, the main one when not', async () => {
  await withMainSmtp('smtp.main.test', async () => {
    const calls = [];
    const send = async (message, options) => {
      calls.push(options);
      return { mode: 'smtp', reference: 'id' };
    };
    await sendManagerMail({ to: 'a@example.test' }, { env: OWN, send });
    await sendManagerMail({ to: 'a@example.test' }, { env: {}, send });
    assert.deepEqual(calls[0], { smtp: managerSmtp(OWN) });
    assert.equal(calls[1], undefined, 'exactly the call the compose route made before');
  });
});

test('send: where the main mail is written to disk, manager mail is too -- whatever MANAGER_SMTP_* says', async () => {
  await withMainSmtp(null, async () => {
    assert.equal(managerRoute(OWN).kind, 'file');
    // The real mailer, the real settings: nothing may leave the machine.
    const out = await sendManagerMail(
      { template: 'recruit.manager.message', to: 'candidate@example.test', subject: 'Hello', text: 'Hi' },
      { env: OWN },
    );
    assert.equal(out.mode, 'file');
    assert.equal((await readdir(MAIL_DIR)).length, 1);
  });
});

test('verify: checks the manager connection when set, and says which it checked', async () => {
  await withMainSmtp('smtp.main.test', async () => {
    const seen = [];
    const verify = async (options) => {
      seen.push(options);
      return { ok: true, mode: 'smtp', detail: 'x' };
    };
    assert.equal((await verifyManagerMail({ env: OWN, verify })).separate, true);
    assert.equal((await verifyManagerMail({ env: {}, verify })).separate, false);
    assert.deepEqual(seen, [{ smtp: managerSmtp(OWN) }, undefined]);
  });
});
