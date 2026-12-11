import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { pickRule, roleOverrides } from './roleRules.js';
import { buildAvailability, isSlotBookable } from './availability.js';
import { rowState } from './calendar.js';
import { cleanOverrides, checkDate, loadRoleHours, saveRoleHours, saveDefaultUntil } from './roleHours.js';
import { cleanList, envGuestLists, guestsFor, loadGuestLists, saveGuestLists } from './interviewGuests.js';
import { interviewAttendees } from './googleCalendar.js';

/**
 * Settings per role, decided 4 Dec 2026: one default, and a role sets only
 * what differs. A field a role leaves empty is the default's and follows it;
 * a role that sets nothing is exactly the default. Plus an optional last
 * bookable date, and guest lists kept in Settings rather than .env.
 */

const DEFAULT = {
  id: 1,
  interviewer_id: 1,
  rule_role: null,
  timezone: 'Europe/London',
  weekdays: [1, 2, 3, 4, 5],
  day_start: '09:00:00',
  day_end: '17:00:00',
  slot_minutes: 30,
  buffer_minutes: 0,
  min_notice_hours: 24,
  max_days_ahead: 14,
  blocks: [{ start: '13:00', end: '14:00', label: 'Lunch' }],
  bookable_until: null,
  bookable_until_on: null,
};

/** A role row saved on the Settings screen: its hours set, the rest the default's. */
const INDIA = {
  id: 2,
  interviewer_id: 1,
  rule_role: 'india_intern',
  timezone: 'Europe/London',
  weekdays: null,
  day_start: '07:00:00',
  day_end: '09:00:00',
  slot_minutes: null,
  buffer_minutes: null,
  min_notice_hours: null,
  max_days_ahead: null,
  blocks: null,
  bookable_until: null,
  bookable_until_on: null,
};

/* ── the merge ────────────────────────────────────────────────────────── */

test('a role takes what it sets, and the default for everything else', () => {
  const rule = pickRule([DEFAULT, INDIA], 'india_intern');
  assert.equal(rule.day_start, '07:00:00');
  assert.equal(rule.day_end, '09:00:00');
  assert.deepEqual(rule.weekdays, DEFAULT.weekdays);
  assert.equal(rule.slot_minutes, 30);
  assert.deepEqual(rule.blocks, DEFAULT.blocks);
  assert.equal(rule.timezone, 'Europe/London');
  // The stored rows are never changed by the merge.
  assert.equal(INDIA.slot_minutes, null);
});

test('change the default and a role that inherits follows it', () => {
  const moved = { ...DEFAULT, slot_minutes: 45, blocks: [{ start: '12:00', end: '12:30', label: 'Lunch' }] };
  const rule = pickRule([moved, INDIA], 'india_intern');
  assert.equal(rule.slot_minutes, 45);
  assert.deepEqual(rule.blocks, moved.blocks);
  assert.equal(rule.day_start, '07:00:00', 'what the role set is still its own');
});

test('a role with no row, or no role, is the default row itself', () => {
  assert.equal(pickRule([DEFAULT, INDIA], 'sa_sales'), DEFAULT);
  assert.equal(pickRule([DEFAULT, INDIA], null), DEFAULT);
});

test('a role row that sets every field (before recruit_023) is returned untouched', () => {
  const full = { ...DEFAULT, id: 3, rule_role: 'india_aidev', day_start: '07:00:00', day_end: '09:00:00' };
  assert.equal(pickRule([DEFAULT, full], 'india_aidev'), full);
});

test('a last bookable date is inherited unless the role sets its own', () => {
  const closing = { ...DEFAULT, bookable_until_on: '2026-12-20' };
  assert.equal(pickRule([closing, INDIA], 'india_intern').bookable_until_on, '2026-12-20');
  const own = { ...INDIA, bookable_until_on: '2027-01-31' };
  assert.equal(pickRule([closing, own], 'india_intern').bookable_until_on, '2027-01-31');
});

test('roleOverrides lists only what the role sets', () => {
  assert.deepEqual(roleOverrides([DEFAULT, INDIA], 'india_intern'), { day_start: '07:00:00', day_end: '09:00:00' });
  assert.deepEqual(roleOverrides([DEFAULT, INDIA], 'sa_sales'), {});
});

/* ── bookable until ───────────────────────────────────────────────────── */

// Monday 7 Dec 2026, 08:00 UK. Notice 24h, so Tue 8 Dec is the first day.
const NOW = new Date('2026-12-07T08:00:00Z');

test('no slot is offered after the last bookable date, inclusive of that date', () => {
  const rule = { ...DEFAULT, bookable_until_on: '2026-12-09' };
  const days = buildAvailability({ rule, candidateTimezone: 'Europe/London', now: NOW });
  assert.deepEqual(days.map((d) => d.date), ['2026-12-08', '2026-12-09']);

  const open = buildAvailability({ rule: DEFAULT, candidateTimezone: 'Europe/London', now: NOW });
  assert.ok(open.length > 2, 'without a date, max_days_ahead decides as before');
});

test('booking re-checks the date, so an old list cannot book past it', () => {
  const rule = { ...DEFAULT, bookable_until_on: '2026-12-09' };
  const ok = isSlotBookable({ startsAt: '2026-12-09T10:00:00Z', rule, now: NOW });
  assert.equal(ok.ok, true);
  const late = isSlotBookable({ startsAt: '2026-12-10T10:00:00Z', rule, now: NOW });
  assert.equal(late.ok, false);
  assert.match(late.reason, /no longer be booked on that date/);
});

test('a malformed date is treated as no limit, never as "closed"', () => {
  const rule = { ...DEFAULT, bookable_until_on: 'soon' };
  assert.ok(buildAvailability({ rule, candidateTimezone: 'Europe/London', now: NOW }).length > 2);
});

test('the calendar draws days after the date as outside booking hours', () => {
  const base = { minute: 600, working: true, dayStart: 540, dayEnd: 1020, startsAt: new Date('2027-01-01'), earliest: new Date(0) };
  assert.equal(rowState({ ...base, afterUntil: true }), 'outside');
  assert.equal(rowState({ ...base, afterUntil: true, interview: {} }), 'booked', 'a booking stays visible');
  assert.equal(rowState({ ...base, afterUntil: true, blackout: {} }), 'blocked');
  assert.equal(rowState(base), 'free');
});

/* ── the Settings screen's hours ─────────────────────────────────────── */

test('overrides: empty means "use the default", and every field is checked', () => {
  assert.deepEqual(cleanOverrides({}), {
    weekdays: null, dayStart: null, dayEnd: null, slotMinutes: null,
    minNoticeHours: null, maxDaysAhead: null, blocks: null, bookableUntil: null,
  });
  const o = cleanOverrides({ weekdays: [5, 1, 1], dayStart: '07:00', slotMinutes: '45', blocks: [{ start: '08:00', end: '08:15' }], bookableUntil: '2027-02-28' });
  assert.deepEqual(o.weekdays, [1, 5]);
  assert.equal(o.slotMinutes, 45);
  assert.deepEqual(o.blocks, [{ start: '08:00', end: '08:15', label: 'Lunch' }]);
  assert.equal(o.bookableUntil, '2027-02-28');

  for (const bad of [
    { weekdays: [] }, { weekdays: [0, 8] }, { dayStart: '7am' }, { slotMinutes: 25 },
    { minNoticeHours: -1 }, { maxDaysAhead: 365 }, { blocks: [{ start: '10:00', end: '09:00' }] },
    { bookableUntil: '2027-02-30' }, { bookableUntil: '28/02/2027' },
  ]) {
    assert.throws(() => cleanOverrides(bad), (e) => e.status === 400, JSON.stringify(bad));
  }
  assert.equal(checkDate('2028-02-29'), '2028-02-29');
});

const flat = (sql) => sql.replace(/\s+/g, ' ').trim();
function fakeDb(rows) {
  const calls = [];
  return {
    calls,
    query: async (sql, params = []) => {
      calls.push({ sql: flat(sql), params });
      if (sql.includes('FROM recruit_availability_rules r')) return { rows };
      return { rows: [] };
    },
  };
}

test('saving a role writes its overrides as one fixed upsert, NULL for every inherited field', async () => {
  const db = fakeDb([DEFAULT, INDIA]);
  const out = await saveRoleHours({ interviewerId: 1, role: 'sa_sales', fields: { dayStart: '10:00', slotMinutes: 45 } }, db);
  const write = db.calls.find((c) => c.sql.startsWith('INSERT INTO recruit_availability_rules'));
  assert.deepEqual(write.params, [1, 'sa_sales', null, '10:00', null, 45, null, null, null, null]);
  assert.match(write.sql, /ON CONFLICT \(interviewer_id, role\) WHERE role IS NOT NULL DO UPDATE/);
  // Copied from the default the first time: the interviewer and the zone.
  assert.match(write.sql, /SELECT d\.interviewer_id, \$2::recruit_role, d\.timezone/);
  assert.ok(out.roles.sa_sales, 'the reloaded hours come back');
});

test('a role whose day would end before it starts is refused, against the default too', async () => {
  const db = fakeDb([DEFAULT]);
  await assert.rejects(
    saveRoleHours({ interviewerId: 1, role: 'sa_sales', fields: { dayEnd: '08:00' } }, db),
    (e) => e.status === 400 && /end after it starts/.test(e.message),
  );
  assert.equal(db.calls.some((c) => c.sql.startsWith('INSERT')), false);
});

test('before recruit_023 a role cannot be saved, and the screen is told why', async () => {
  const { bookable_until, ...old } = DEFAULT; // no column yet
  const db = fakeDb([old]);
  await assert.rejects(
    saveRoleHours({ interviewerId: 1, role: 'sa_sales', fields: {} }, db),
    (e) => e.status === 409 && /recruit_023/.test(e.message),
  );
  await assert.rejects(saveDefaultUntil({ interviewerId: 1, bookableUntil: '2027-01-01' }, db), (e) => e.status === 409);
  assert.equal((await loadRoleHours(1, fakeDb([old]))).ready, false);
  assert.equal((await loadRoleHours(1, fakeDb([DEFAULT]))).ready, true);
});

test('an unknown role is refused', async () => {
  await assert.rejects(saveRoleHours({ interviewerId: 1, role: 'astronaut', fields: {} }, fakeDb([DEFAULT])), (e) => e.status === 400);
});

test('the screen sees each role as its own values plus what it inherits', async () => {
  const hours = await loadRoleHours(1, fakeDb([DEFAULT, INDIA]));
  assert.deepEqual(hours.roles.india_intern.overrides, { dayStart: '07:00', dayEnd: '09:00' });
  assert.equal(hours.roles.india_intern.effective.slotMinutes, 30);
  assert.deepEqual(hours.roles.sa_sales.overrides, {});
  assert.equal(hours.default.dayStart, '09:00');
});

/* ── guests ───────────────────────────────────────────────────────────── */

function settingsDb(value) {
  const calls = [];
  return {
    calls,
    query: async (sql, params = []) => {
      calls.push({ sql: flat(sql), params });
      if (sql.startsWith('SELECT value')) return { rows: value === undefined ? [] : [{ value, updated_at: null }] };
      if (sql.startsWith('INSERT')) value = JSON.parse(params[1]);
      return { rows: [] };
    },
  };
}

const withEnv = async (vars, fn) => {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
};

test('until Settings saves them, the .env lists apply exactly as before', async () => {
  await withEnv({ RECRUIT_GOOGLE_EXTRA_GUESTS: 'all@example.com', RECRUIT_GOOGLE_SALES_EXTRA_GUESTS: 'lead@example.com' }, async () => {
    const lists = await loadGuestLists(settingsDb(undefined));
    assert.equal(lists.source, 'server');
    assert.deepEqual(lists.common, ['all@example.com']);
    assert.deepEqual(lists.roles.sa_sales, ['lead@example.com']);
    assert.deepEqual(lists.roles.india_intern, []);
    assert.deepEqual(await guestsFor('sa_sales', settingsDb(undefined)), { common: ['all@example.com'], role: ['lead@example.com'] });
    assert.deepEqual(envGuestLists().roles.sa_paralegal, []);
  });
});

test('once saved, Settings decides: the common list on every interview, a role list on top', async () => {
  const db = settingsDb(undefined);
  await withEnv({ RECRUIT_GOOGLE_EXTRA_GUESTS: 'old@example.com' }, async () => {
    await saveGuestLists({ common: [' Boss@Example.com ', 'boss@example.com'], roles: { sa_sales: ['lead@example.com'] } }, { adminEmail: 'admin@example.com' }, db);
    const lists = await loadGuestLists(db);
    assert.equal(lists.source, 'settings');
    assert.deepEqual(lists.common, ['boss@example.com'], 'cleaned, and .env no longer applies');
    assert.equal(lists.updatedBy, 'admin@example.com');
    assert.deepEqual(await guestsFor('sa_sales', db), { common: ['boss@example.com'], role: ['lead@example.com'] });
    assert.deepEqual(await guestsFor('india_intern', db), { common: ['boss@example.com'], role: [] });
  });
});

test('a guest list refuses anything that is not an address, and unknown roles', async () => {
  assert.throws(() => cleanList(['fine@example.com', 'not an address']), (e) => e.status === 400);
  assert.throws(() => cleanList('a@b.co'), (e) => e.status === 400);
  assert.throws(() => cleanList(Array.from({ length: 26 }, (_, i) => `p${i}@example.com`)), /At most 25/);
  await assert.rejects(saveGuestLists({ common: [], roles: { astronaut: [] } }, {}, settingsDb(undefined)), (e) => e.status === 400);
});

test('an unreadable setting falls back to .env rather than costing the interview its link', async () => {
  const broken = { query: async () => { throw new Error('boom'); } };
  await withEnv({ RECRUIT_GOOGLE_EXTRA_GUESTS: 'all@example.com' }, async () => {
    assert.deepEqual((await guestsFor('sa_sales', broken)).common, ['all@example.com']);
  });
});

test('the invite takes the common list given to it, and lists each person once', async () => {
  const attendees = interviewAttendees({
    candidateEmail: 'cand@example.com',
    interviewerEmail: 'iv@example.com',
    commonGuests: ['boss@example.com', 'iv@example.com'],
    roleGuests: ['boss@example.com', 'lead@example.com'],
  }).map((a) => a.email);
  assert.deepEqual(attendees, ['cand@example.com', 'iv@example.com', 'boss@example.com', 'lead@example.com']);
});

/* ── the migration ────────────────────────────────────────────────────── */

const MIG = path.join(import.meta.dirname, '..', 'migrations');
const code = (sql) => sql.replace(/--[^\n]*/g, ' ');
const up = code(readFileSync(path.join(MIG, 'recruit_023_role_overrides.sql'), 'utf8'));
const down = code(readFileSync(path.join(MIG, 'recruit_023_role_overrides_down.sql'), 'utf8'));

test('recruit_023 keeps the default complete and changes no row', () => {
  assert.match(up, /ADD CONSTRAINT recruit_rules_default_complete CHECK/);
  assert.match(up, /ADD COLUMN IF NOT EXISTS bookable_until date;/);
  assert.doesNotMatch(up, /bookable_until date\s+(NOT NULL|DEFAULT)/i, 'no default: the table is not rewritten');
  // It changes no stored value: production books the same slots before and
  // after, and code from before it still reads every row (a rollback, or the
  // minutes between migrating and restarting).
  assert.doesNotMatch(up, /\b(UPDATE|INSERT|DELETE)\b/i, 'no row is touched');
  // The timezone is never made optional: a role row keeps its own.
  assert.doesNotMatch(up, /ALTER COLUMN timezone/);
});

test('its down migration writes every inherited value back before restoring NOT NULL', () => {
  assert.ok(down.indexOf('COALESCE(r.weekdays, d.weekdays)') < down.indexOf('SET NOT NULL'));
  assert.match(down, /DROP COLUMN IF EXISTS bookable_until/);
});
