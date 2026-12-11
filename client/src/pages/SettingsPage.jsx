import { useCallback, useEffect, useState } from 'react';
import { AdminShell } from '@/components/layout/AdminShell';
import { Card } from '@/components/ui/Card';
import { Icon } from '@/components/ui/Icon';
import { Button } from '@/components/ui/Button';
import { Field, TextInput, Select } from '@/components/ui/Field';
import { AdminSignIn } from '@/features/dashboard/AdminSignIn';
import { PasswordPanel, TeamPanel } from '@/features/dashboard/TeamPanel';
import { RoleChips, ROLE_OPTIONS, useRoleParam } from '@/components/ui/RoleChips';
import { GuestListCard, RoleHoursCard, RoleInterviewerCard, UntilField, overrideSummary } from '@/features/settings/RoleSettings';
import {
  adminAddBlackout,
  adminRemoveBlackout,
  adminSaveAvailability,
  adminSaveInterviewer,
  adminSetFlag,
  adminSetOnboardingRetention,
  adminSetRetention,
  adminSettings,
  adminSignOut,
  getAdminToken,
} from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import usePageMeta from '@/hooks/usePageMeta';
import { cn } from '@/lib/cn';

/**
 * Availability, time off, and the switches that decide who can reach the
 * portal at all. Spec §8.3 and §2.
 *
 * Until this existed, the rules that decide which slots a candidate is offered
 * could only be changed by running SQL against production — which is not a
 * thing anyone should have to do to move lunch by half an hour.
 */

const DAYS = [
  { value: 1, label: 'Mon' },
  { value: 2, label: 'Tue' },
  { value: 3, label: 'Wed' },
  { value: 4, label: 'Thu' },
  { value: 5, label: 'Fri' },
  { value: 6, label: 'Sat' },
  // 7, not 0: the database uses ISO numbering, where Sunday is 7. Stored
  // as 0 it would be a day nothing ever matches, and Sunday would quietly
  // never be offered.
  { value: 7, label: 'Sun' },
];

const FLAG_COPY = {
  recruitment_portal: {
    title: 'Application pages',
    on: 'Candidates can see the roles and apply.',
    off: 'The application form is closed. Nobody outside the firm can apply.',
  },
  recruitment_booking: {
    title: 'Interview booking',
    on: 'Accepted candidates can pick their own slot.',
    off: 'Booking links will not open. Arrange times by email instead.',
  },
  recruitment_alerts: {
    title: 'Emails to candidates',
    on: 'Emails are sent as things happen.',
    off: 'No email leaves the system. Applications and decisions are still recorded, and each unsent email is listed against the applicant so you can follow up by hand.',
  },
  recruitment_onboarding: {
    title: 'Collect documents from new hires',
    on: 'A candidate marked Selected gets a secure link to send their ID and bank details.',
    off: 'Selected candidates are told they have the job, but are not asked for anything. Collect their ID and bank details by email instead.',
  },
  recruitment_noshow_rebook: {
    title: 'No-show re-book',
    on: '“Not attended” emails one final re-book link, valid 7 days. Missing that interview, or not re-booking in time, closes the application and adds the address to do-not-rehire.',
    off: 'Missed interviews are recorded with the attendance buttons only. Nothing is re-offered, and nothing closes on its own.',
  },
};

/** A switch with its consequence spelled out, rather than a bare toggle. */
function FlagRow({ name, enabled, busy, onChange }) {
  const copy = FLAG_COPY[name] ?? { title: name, on: '', off: '' };
  return (
    <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line py-4 last:border-0">
      <div className="min-w-0 flex-1">
        <b className="text-[0.95rem] font-semibold text-ink">{copy.title}</b>
        <p
          className={cn(
            'mt-0.5 text-[0.85rem] leading-relaxed',
            enabled ? 'text-muted' : 'text-warn',
          )}
        >
          {enabled ? copy.on : copy.off}
        </p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={enabled}
        aria-label={copy.title}
        disabled={busy}
        onClick={() => onChange(name, !enabled)}
        className={cn(
          'relative h-7 w-12 flex-shrink-0 rounded-full transition-colors disabled:opacity-60',
          enabled ? 'bg-emerald-600' : 'bg-slate-300',
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            'absolute left-0 top-1 h-5 w-5 rounded-full bg-white shadow-sm transition-transform motion-reduce:transition-none',
            enabled ? 'translate-x-6' : 'translate-x-1',
          )}
        />
      </button>
    </div>
  );
}

export function SettingsPage() {
  usePageMeta({
    title: 'Settings — Beacon Legal Group',
    description: 'Interview availability and portal settings.',
    robots: 'noindex, nofollow',
  });

  const [signedIn, setSignedIn] = useState(() => Boolean(getAdminToken()));
  const [data, setData] = useState(null);
  const [form, setForm] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const [busy, setBusy] = useState('');

  const [blackout, setBlackout] = useState({ from: '', to: '', reason: '' });
  const [months, setMonths] = useState('');
  // Separate from `months`: a different period over different data, in days
  // rather than months. One must never be saved as a side effect of the other.
  const [docDays, setDocDays] = useState('');
  const [interviewerEmail, setInterviewerEmail] = useState('');
  const [clashes, setClashes] = useState(null);
  // Default, or one role's own settings (?role=). Roles set only what differs.
  const [role, setRole] = useRoleParam();

  const signOut = useCallback(() => {
    adminSignOut();
    setSignedIn(false);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const result = await adminSettings();
      setData(result);
      setForm({
        dayStart: (result.interviewer.day_start ?? '09:00').slice(0, 5),
        dayEnd: (result.interviewer.day_end ?? '17:00').slice(0, 5),
        weekdays: result.interviewer.weekdays ?? [1, 2, 3, 4, 5],
        slotMinutes: result.interviewer.slot_minutes ?? 30,
        minNoticeHours: result.interviewer.min_notice_hours ?? 24,
        maxDaysAhead: result.interviewer.max_days_ahead ?? 14,
        blocks: result.interviewer.blocks ?? [],
        bookableUntil: result.hours?.default?.bookableUntil ?? '',
      });
      setMonths(String(result.retention?.months ?? 0));
      setDocDays(String(result.onboardingRetention?.days ?? 0));
      setInterviewerEmail(result.interviewer.email ?? '');
    } catch (failure) {
      if (failure.status === 401) signOut();
      else setError(failure.message);
    } finally {
      setLoading(false);
    }
  }, [signOut]);

  useEffect(() => {
    if (signedIn) load();
  }, [signedIn, load]);

  const announce = (message) => {
    setSaved(message);
    setTimeout(() => setSaved(''), 4000);
  };

  const saveInterviewerEmail = async () => {
    setBusy('interviewer');
    setError('');
    try {
      await adminSaveInterviewer(interviewerEmail.trim());
      announce('Saved. Bookings will be sent to that address.');
      await load();
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy('');
    }
  };

  /**
   * The lunch break, as two fields.
   *
   * `blocks` is an array so a rule can block more than one window, but only the
   * first has ever been used and giving it a repeater would be building for a
   * case nobody has. The rest are preserved untouched by every edit here.
   *
   * Clearing both fields removes the break rather than saving an empty window,
   * because a block with no times is not a thing the availability code can mean.
   *
   * `form?`, not `form.` — this runs on every render, including the first one
   * before load() has filled it in, and `form` starts as null. Optional
   * chaining on `blocks` alone does not help when it is the object holding it
   * that is missing; without the `?` here the whole settings page throws
   * before it can draw anything.
   */
  const lunch = { label: 'Lunch', start: '', end: '', ...(form?.blocks?.[0] ?? {}) };
  const setLunch = (patch) =>
    setForm((f) => {
      const [first, ...rest] = f?.blocks ?? [];
      const next = { label: 'Lunch', start: '', end: '', ...first, ...patch };
      return { ...f, blocks: !next.start && !next.end ? rest : [next, ...rest] };
    });

  const saveAvailability = async () => {
    setBusy('availability');
    setError('');
    try {
      // The last booking date is sent only once the database can hold it
      // (recruit_023); before that the hours save exactly as they always did.
      const { bookableUntil, ...hoursOnly } = form;
      await adminSaveAvailability({
        interviewerId: data.interviewer.id,
        ...hoursOnly,
        ...(data.hours?.ready ? { bookableUntil: bookableUntil || null } : {}),
      });
      announce('Availability saved. New slots take effect immediately.');
      await load();
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy('');
    }
  };

  const addBlackout = async () => {
    setBusy('blackout');
    setError('');
    setClashes(null);
    try {
      // A date with no time means the whole day — which is what someone typing
      // a holiday into a date box means, and midnight-to-midnight is not.
      const result = await adminAddBlackout({
        interviewerId: data.interviewer.id,
        startsAt: `${blackout.from}T00:00:00`,
        endsAt: `${blackout.to || blackout.from}T23:59:59`,
        reason: blackout.reason,
      });
      setBlackout({ from: '', to: '', reason: '' });
      if (result.clashes?.length) setClashes(result.clashes);
      else announce('Time off saved. Those slots are no longer offered.');
      await load();
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy('');
    }
  };

  const removeBlackout = async (id) => {
    setBusy(`remove-${id}`);
    try {
      await adminRemoveBlackout(id, data.interviewer.id);
      await load();
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy('');
    }
  };

  const saveRetention = async () => {
    setBusy('retention');
    setError('');
    try {
      const result = await adminSetRetention(Number(months));
      announce(
        result.months === 0
          ? 'CV deletion is switched off. Nothing will be deleted.'
          : `CVs of declined applicants will be deleted after ${result.months} months.`,
      );
      await load();
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy('');
    }
  };

  const saveDocRetention = async () => {
    setBusy('doc-retention');
    setError('');
    try {
      const result = await adminSetOnboardingRetention(Number(docDays));
      announce(
        result.days === 0
          ? 'Document deletion is switched off. ID and bank details will be kept indefinitely.'
          : `ID and bank details of not-selected candidates will be deleted after ${result.days} days.`,
      );
      await load();
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy('');
    }
  };

  const toggleFlag = async (name, enabled) => {
    setBusy(name);
    setError('');
    try {
      await adminSetFlag(name, enabled);
      await load();
      announce(`${FLAG_COPY[name]?.title ?? name} turned ${enabled ? 'on' : 'off'}.`);
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy('');
    }
  };

  if (!signedIn) return <AdminSignIn onSignedIn={() => setSignedIn(true)} />;

  // Everything that changes how the portal RUNS is administrator-only on the
  // server. This only decides what to offer; it is not the guard.
  const isAdmin = data?.you?.role === 'administrator';
  const roleLabel = ROLE_OPTIONS.find((r) => r.apiKey === role)?.label;
  // A server from before settings per role sends none of these, and the screen
  // must not show its empty lists as though they were the saved ones.
  const perRole = Boolean(data?.hours && data?.guests && data?.roleInterviewers);
  const showRole = isAdmin && role && perRole;

  // After a role's hours or a guest list is saved: the new values, then a word.
  const savedPart = (patch, message) => {
    setData((d) => ({ ...d, ...patch }));
    announce(message);
  };

  // Which roles set something of their own, for the default hours card.
  const roleOverrides = ROLE_OPTIONS.map((r) => ({
    ...r,
    own: overrideSummary(data?.hours?.roles?.[r.apiKey]?.overrides),
  })).filter((r) => r.own.length);

  // Which roles have an interviewer of their own, for the Interviewer card.
  const ownInterviewers = ROLE_OPTIONS.map((r) => ({ ...r, who: data?.roleInterviewers?.roles?.[r.apiKey] })).filter(
    (r) => r.who,
  );

  return (
    <AdminShell
      current="settings"
      title="Settings"
      subtitle="When interviews can be booked, when you are unavailable, and who can reach the portal."
      onSignOut={signOut}
    >
      {/* Full width: the page used to be a 48rem column centred in a much
          wider frame, which left wide empty bands on both sides. Two columns
          on wide screens; the forms that need room span both. */}
      <div className="w-full">
        {isAdmin && perRole ? (
          <RoleChips value={role} onChange={setRole} allLabel="Default" label="Settings for" ariaLabel="Show the settings for" className="mb-5" />
        ) : null}
        {saved ? (
          <p
            role="status"
            className="mb-4 rounded-panel border border-emerald-300 bg-emerald-50 px-4 py-3 text-[0.88rem] font-medium text-emerald-900"
          >
            {saved}
          </p>
        ) : null}
        {error ? (
          <p
            role="alert"
            className="mb-4 rounded-panel border border-danger/30 bg-red-50 px-4 py-3 text-[0.88rem] font-medium text-danger"
          >
            {error}
          </p>
        ) : null}

        {loading || !form ? (
          <Card aria-busy="true">
            <div className="h-5 w-48 animate-pulse rounded bg-lav-soft motion-reduce:animate-none" />
            <div className="mt-4 h-4 w-full animate-pulse rounded bg-lav-soft motion-reduce:animate-none" />
            <p className="sr-only" role="status">
              Loading settings
            </p>
          </Card>
        ) : showRole ? (
          <div className="grid gap-5 xl:grid-cols-2">
            <RoleHoursCard
              key={`${role}:${JSON.stringify(data.hours?.roles?.[role]?.overrides ?? {})}`}
              role={role}
              roleLabel={roleLabel}
              hours={data.hours}
              interviewerId={data.interviewer.id}
              onSaved={(hours, message) => savedPart({ hours }, message)}
              onError={setError}
            />
            {/* Two cards stacked beside the taller guest list, both columns
                ending level: no hole under the shorter card. */}
            <div className="flex min-w-0 flex-col gap-5">
              <RoleInterviewerCard
                key={`interviewer:${role}:${JSON.stringify(data.roleInterviewers?.roles?.[role] ?? null)}`}
                role={role}
                roleLabel={roleLabel}
                current={data.roleInterviewers?.roles?.[role] ?? null}
                defaultInterviewer={data.interviewer}
                onSaved={(roleInterviewers, message) => savedPart({ roleInterviewers }, message)}
                onError={setError}
              />
              <Card className="grow">
                <h2 className="text-[1.1rem] font-bold text-ink">Everything else</h2>
                <p className="mt-1 text-[0.86rem] leading-relaxed text-muted">
                  Time off, spam protection, how long data is kept and what is switched on apply to
                  every role. They are under <b className="font-semibold text-ink">Default</b>. Each role&rsquo;s
                  contract terms are on the Contracts page, under Contract settings.
                </p>
              </Card>
            </div>
            <GuestListCard
              key={`guests:${role}:${(data.guests?.roles?.[role] ?? []).join(',')}`}
              guests={data.guests}
              role={role}
              roleLabel={roleLabel}
              onSaved={(guests, message) => savedPart({ guests }, message)}
              onError={setError}
            />
          </div>
        ) : (
          <div className="grid gap-5 xl:grid-cols-2">
            {/* ── Who ─────────────────────────────────────────────────── */}
            <Card>
              <h2 className="text-[1.1rem] font-bold text-ink">Interviewer</h2>
              <p className="mt-1 text-[0.9rem] text-muted">
                <b className="font-semibold text-ink">{data.interviewer.full_name}</b>
              </p>
              <p className="mt-2 text-[0.82rem] leading-relaxed text-muted">
                Slots are worked out in{' '}
                <b className="font-semibold">{form.timezone ?? data.interviewer.timezone}</b> and
                shown to each candidate in their own timezone alongside UK time.
              </p>

              {/* The address now has a job: every booking is sent to it. It is
                  editable rather than seeded because the seeded one was a
                  placeholder, and a booking sent to an address nobody reads is
                  the same as no booking email at all. */}
              {isAdmin ? (
                <div className="mt-4 border-t border-line pt-4">
                  <Field
                    label="Where to send bookings"
                    hint="The interviewer is emailed whenever a candidate books or moves a slot."
                    required
                  >
                    {(props) => (
                      <TextInput
                        {...props}
                        type="email"
                        value={interviewerEmail}
                        placeholder="name@beaconlegalgroup.co.uk"
                        autoComplete="off"
                        onChange={(e) => setInterviewerEmail(e.target.value)}
                      />
                    )}
                  </Field>
                  <div className="mt-3 flex flex-wrap items-center gap-3">
                    <Button
                      size="sm"
                      onClick={saveInterviewerEmail}
                      disabled={
                        busy === 'interviewer' ||
                        !interviewerEmail.trim() ||
                        interviewerEmail.trim() === (data.interviewer.email ?? '')
                      }
                    >
                      {busy === 'interviewer' ? 'Saving...' : 'Save address'}
                    </Button>
                    {!data.interviewer.email ? (
                      <span className="text-[0.82rem] text-warn">
                        No address set, so nobody is told when a candidate books.
                      </span>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {ownInterviewers.length ? (
                <ul className="mt-4 grid gap-1 rounded-panel bg-lav-soft px-4 py-3 text-[0.84rem] text-body">
                  {ownInterviewers.map((r) => (
                    <li key={r.apiKey}>
                      {isAdmin ? (
                        <button
                          type="button"
                          onClick={() => setRole(r.apiKey)}
                          className="font-semibold text-violet-deep underline-offset-2 hover:underline"
                        >
                          {r.label}
                        </button>
                      ) : (
                        <b className="font-semibold">{r.label}</b>
                      )}{' '}
                      interviews are with {r.who.name}.
                    </li>
                  ))}
                </ul>
              ) : isAdmin && perRole ? (
                <p className="mt-4 text-[0.8rem] text-muted">
                  Every role uses this interviewer. A role can have its own under its chip above.
                </p>
              ) : null}
            </Card>

            {isAdmin && perRole ? (
              <GuestListCard
                key={`guests:${(data.guests?.common ?? []).join(',')}`}
                guests={data.guests}
                onSaved={(guests, message) => savedPart({ guests }, message)}
                onError={setError}
              />
            ) : null}

            {isAdmin ? (
              <>
                {/* ── When ────────────────────────────────────────────────── */}
                <Card className="xl:col-span-2">
                  <h2 className="text-[1.1rem] font-bold text-ink">Interview hours</h2>
                  <p className="mt-1 text-[0.86rem] text-muted">
                    {perRole
                      ? 'The default for every role. A role can set its own under its chip above; anything it does not set follows these.'
                      : 'These decide every slot a candidate is offered.'}
                  </p>
                  {roleOverrides.length ? (
                    <ul className="mt-3 grid gap-1 rounded-panel bg-lav-soft px-4 py-3 text-[0.84rem] text-body">
                      {roleOverrides.map((r) => (
                        <li key={r.apiKey}>
                          <button
                            type="button"
                            onClick={() => setRole(r.apiKey)}
                            className="font-semibold text-violet-deep underline-offset-2 hover:underline"
                          >
                            {r.label}
                          </button>{' '}
                          sets its own: {r.own.join(', ')}.
                        </li>
                      ))}
                    </ul>
                  ) : null}

                  <div className="mt-5 grid gap-4 sm:grid-cols-2">
                    <Field label="Day starts" required>
                      {(props) => (
                        <TextInput
                          {...props}
                          type="time"
                          value={form.dayStart}
                          onChange={(e) => setForm((f) => ({ ...f, dayStart: e.target.value }))}
                        />
                      )}
                    </Field>
                    <Field
                      label="Day ends"
                      hint="The last interview must finish by this time."
                      required
                    >
                      {(props) => (
                        <TextInput
                          {...props}
                          type="time"
                          value={form.dayEnd}
                          onChange={(e) => setForm((f) => ({ ...f, dayEnd: e.target.value }))}
                        />
                      )}
                    </Field>
                  </div>

                  <fieldset className="mt-5">
                    <legend className="mb-2 text-[0.82rem] font-semibold text-ink">
                      Working days
                    </legend>
                    <div className="flex flex-wrap gap-1.5">
                      {DAYS.map((day) => {
                        const on = form.weekdays.includes(day.value);
                        return (
                          <button
                            key={day.value}
                            type="button"
                            aria-pressed={on}
                            onClick={() =>
                              setForm((f) => ({
                                ...f,
                                weekdays: on
                                  ? f.weekdays.filter((d) => d !== day.value)
                                  : [...f.weekdays, day.value].sort(),
                              }))
                            }
                            className={cn(
                              'rounded-control px-3.5 py-2 text-[0.85rem] font-semibold transition-colors',
                              on
                                ? 'bg-ink text-white'
                                : 'border border-line bg-white text-ink hover:border-violet',
                            )}
                          >
                            {day.label}
                          </button>
                        );
                      })}
                    </div>
                  </fieldset>

                  <div className="mt-5 grid gap-4 sm:grid-cols-3">
                    <Field label="Interview length" required>
                      {(props) => (
                        <Select
                          {...props}
                          value={form.slotMinutes}
                          onChange={(e) =>
                            setForm((f) => ({ ...f, slotMinutes: Number(e.target.value) }))
                          }
                        >
                          {[15, 20, 30, 45, 60].map((m) => (
                            <option key={m} value={m}>
                              {m} minutes
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>
                    <Field label="Shortest notice" hint="Hours" required>
                      {(props) => (
                        <TextInput
                          {...props}
                          type="number"
                          min="0"
                          max="168"
                          value={form.minNoticeHours}
                          onChange={(e) =>
                            setForm((f) => ({ ...f, minNoticeHours: e.target.value }))
                          }
                        />
                      )}
                    </Field>
                    <Field label="Book up to" hint="Days ahead" required>
                      {(props) => (
                        <TextInput
                          {...props}
                          type="number"
                          min="1"
                          max="90"
                          value={form.maxDaysAhead}
                          onChange={(e) => setForm((f) => ({ ...f, maxDaysAhead: e.target.value }))}
                        />
                      )}
                    </Field>
                  </div>

                  <div className="mt-5 grid gap-4 sm:grid-cols-2">
                    <Field
                      label="Lunch starts"
                      hint="Blocked every working day, in UK time. Clear both to have no break."
                    >
                      {(props) => (
                        <TextInput
                          {...props}
                          type="time"
                          value={lunch.start}
                          onChange={(e) => setLunch({ start: e.target.value })}
                        />
                      )}
                    </Field>
                    <Field label="Lunch ends">
                      {(props) => (
                        <TextInput
                          {...props}
                          type="time"
                          value={lunch.end}
                          onChange={(e) => setLunch({ end: e.target.value })}
                        />
                      )}
                    </Field>
                  </div>

                  {data.hours?.ready ? (
                    <div className="mt-5 grid gap-4 sm:grid-cols-2">
                      <UntilField
                        value={form.bookableUntil}
                        onChange={(v) => setForm((f) => ({ ...f, bookableUntil: v }))}
                      />
                    </div>
                  ) : null}

                  {/* Any further blocked window is still honoured; it just has
                      no field yet, so say so rather than let it look lost. */}
                  {form.blocks?.length > 1 ? (
                    <p className="mt-3 text-[0.84rem] text-muted">
                      Also blocked every day:{' '}
                      {form.blocks
                        .slice(1)
                        .map((b) => `${b.label ?? 'Blocked'} ${b.start}–${b.end}`)
                        .join(', ')}
                      .
                    </p>
                  ) : null}

                  <div className="mt-6 border-t border-line pt-5">
                    <Button onClick={saveAvailability} disabled={busy === 'availability'}>
                      {busy === 'availability' ? 'Saving…' : 'Save interview hours'}
                    </Button>
                  </div>
                </Card>

                {/* ── Time off ────────────────────────────────────────────── */}
                <Card className="xl:col-span-2">
                  <h2 className="text-[1.1rem] font-bold text-ink">Time off</h2>
                  <p className="mt-1 text-[0.86rem] leading-relaxed text-muted">
                    Days you are not available. Candidates simply will not see those slots — they
                    are never told why.
                  </p>

                  <div className="mt-5 grid gap-4 sm:grid-cols-[1fr_1fr_1.4fr]">
                    <Field label="From" required>
                      {(props) => (
                        <TextInput
                          {...props}
                          type="date"
                          value={blackout.from}
                          onChange={(e) => setBlackout((b) => ({ ...b, from: e.target.value }))}
                        />
                      )}
                    </Field>
                    <Field label="To" hint="Leave blank for one day">
                      {(props) => (
                        <TextInput
                          {...props}
                          type="date"
                          value={blackout.to}
                          onChange={(e) => setBlackout((b) => ({ ...b, to: e.target.value }))}
                        />
                      )}
                    </Field>
                    <Field label="Reason" hint="Only you see this">
                      {(props) => (
                        <TextInput
                          {...props}
                          value={blackout.reason}
                          placeholder="Annual leave"
                          onChange={(e) => setBlackout((b) => ({ ...b, reason: e.target.value }))}
                        />
                      )}
                    </Field>
                  </div>

                  <Button
                    className="mt-2"
                    variant="secondary"
                    onClick={addBlackout}
                    disabled={!blackout.from || busy === 'blackout'}
                  >
                    <Icon name="plus" size={15} />
                    {busy === 'blackout' ? 'Saving…' : 'Add time off'}
                  </Button>

                  {/* Booked interviews inside the period are reported, never
                  cancelled — being away is not the same as calling them off. */}
                  {clashes?.length ? (
                    <div
                      role="alert"
                      className="mt-4 rounded-panel border border-amber-300 bg-amber-50 p-4"
                    >
                      <p className="text-[0.88rem] font-semibold text-amber-900">
                        That period already has {clashes.length} booked interview
                        {clashes.length === 1 ? '' : 's'}.
                      </p>
                      <ul className="mt-2 grid gap-1">
                        {clashes.map((c) => (
                          <li key={c.id} className="text-[0.85rem] text-amber-900">
                            {c.full_name} — {formatDateTime(c.starts_at)}
                          </li>
                        ))}
                      </ul>
                      <p className="mt-2 text-[0.82rem] italic text-amber-800">
                        They have not been cancelled. Contact them if you need to move those.
                      </p>
                    </div>
                  ) : null}

                  {data.blackouts?.length ? (
                    <ul className="mt-5 grid gap-2 border-t border-line pt-4">
                      {data.blackouts.map((b) => (
                        <li
                          key={b.id}
                          className="flex flex-wrap items-center justify-between gap-2"
                        >
                          <span className="text-[0.88rem] text-ink">
                            {formatDateTime(b.starts_at)} → {formatDateTime(b.ends_at)}
                            {b.reason ? <span className="text-muted"> · {b.reason}</span> : null}
                          </span>
                          <Button
                            variant="quiet"
                            size="sm"
                            onClick={() => removeBlackout(b.id)}
                            disabled={busy === `remove-${b.id}`}
                          >
                            Remove
                          </Button>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="mt-5 border-t border-line pt-4 text-[0.85rem] text-muted">
                      No time off recorded.
                    </p>
                  )}
                </Card>
              </>
            ) : null}

            <PasswordPanel you={data.you} onError={setError} />

            {/* Beside "Your password", so neither sits alone in a half-empty row. */}
            {isAdmin ? <TeamPanel you={data.you} onError={setError} /> : null}

            {!isAdmin ? (
              <Card>
                <h2 className="text-[1.1rem] font-bold text-ink">Interview hours and the rest</h2>
                <p className="mt-1 text-[0.88rem] leading-relaxed text-muted">
                  Availability, time off, how long CVs are kept and what is switched on are changed
                  by an administrator. Ask one of them if something here needs to move.
                </p>
              </Card>
            ) : null}

            {isAdmin ? (
              <>
                {/* ── The public form's protection ─────────────────────────── */}
                <Card className="xl:col-span-2">
                  <h2 className="text-[1.1rem] font-bold text-ink">Spam protection</h2>
                  {data.captchaMode === 'on' ? (
                    <p className="mt-2 flex items-start gap-2 text-[0.88rem] leading-relaxed text-muted">
                      <Icon name="shield" size={16} className="mt-0.5 flex-shrink-0 text-ok" />
                      <span>
                        The application form is behind a Cloudflare check, and every submission is
                        verified here before it is read.
                      </span>
                    </p>
                  ) : (
                    <p className="mt-2 flex items-start gap-2 rounded-panel border border-amber-300 bg-amber-50 p-4 text-[0.86rem] leading-relaxed text-amber-900">
                      <Icon name="alert" size={16} className="mt-0.5 flex-shrink-0" />
                      <span>
                        <b className="font-semibold">The form has no spam protection.</b> No
                        Turnstile secret is configured, so applications are accepted without a
                        check. Rate limiting still applies.
                      </span>
                    </p>
                  )}
                </Card>

                {/* ── Retention ───────────────────────────────────────────── */}
                <Card>
                  <h2 className="text-[1.1rem] font-bold text-ink">Keeping CVs</h2>
                  <p className="mt-1 text-[0.86rem] leading-relaxed text-muted">
                    A CV is personal data belonging to someone who is not a client, so it should not
                    be kept indefinitely. Once a declined applicant passes this age, their CV file
                    is deleted automatically.
                  </p>
                  <p className="mt-2 text-[0.84rem] leading-relaxed text-muted">
                    The application itself is never deleted — the decision, the score and who made
                    it stay on record. Only the file goes.
                  </p>

                  <div className="mt-5 flex flex-wrap items-end gap-3">
                    <Field
                      label="Delete after"
                      hint="Months. 0 switches deletion off."
                      required
                      className="w-40"
                    >
                      {(props) => (
                        <TextInput
                          {...props}
                          type="number"
                          min="0"
                          max="120"
                          value={months}
                          onChange={(e) => setMonths(e.target.value)}
                        />
                      )}
                    </Field>
                    <Button
                      variant="secondary"
                      onClick={saveRetention}
                      disabled={busy === 'retention'}
                    >
                      {busy === 'retention' ? 'Saving…' : 'Save'}
                    </Button>
                  </div>

                  {Number(data.retention?.months) === 0 ? (
                    <p className="mt-4 rounded-panel border border-amber-300 bg-amber-50 p-3.5 text-[0.85rem] leading-relaxed text-amber-900">
                      Deletion is switched off, so CVs are kept indefinitely. That is a decision
                      worth making deliberately rather than by leaving this at zero.
                    </p>
                  ) : data.retention?.dueCount > 0 ? (
                    <p className="mt-4 text-[0.85rem] text-muted">
                      <b className="font-semibold text-ink">{data.retention.dueCount}</b> CV
                      {data.retention.dueCount === 1 ? ' is' : 's are'} past that age and will be
                      deleted at the next daily sweep.
                    </p>
                  ) : (
                    <p className="mt-4 text-[0.85rem] text-muted">
                      Nothing is currently due for deletion.
                    </p>
                  )}

                  <p className="mt-3 text-[0.78rem] leading-relaxed text-muted">
                    This covers declined applicants only — CVs. Documents collected after an
                    interview have their own policy below. Nobody has set one for applications
                    still awaiting a decision.
                  </p>
                </Card>

                {/* ── Onboarding documents ─────────────────────────────────
                    Its own card, not a second field in the one above: these
                    are ID documents and bank account numbers, a different
                    period over different data, and the consequence of getting
                    it wrong is larger. */}
                <Card>
                  <h2 className="text-[1.1rem] font-bold text-ink">
                    Keeping ID and bank details
                  </h2>
                  <p className="mt-1 text-[0.86rem] leading-relaxed text-muted">
                    The most sensitive data the portal holds. Once a candidate has been marked
                    not selected and passes this age, their ID document and bank details are
                    deleted automatically.
                  </p>
                  <p className="mt-2 text-[0.84rem] leading-relaxed text-muted">
                    The record itself survives — the decision, who made it and the audit trail
                    stay. Only the document and the account details go, and each deletion is
                    written to the audit trail before the file is removed.
                  </p>

                  <div className="mt-5 flex flex-wrap items-end gap-3">
                    <Field
                      label="Delete after"
                      hint="Days. 0 switches deletion off."
                      required
                      className="w-40"
                    >
                      {(props) => (
                        <TextInput
                          {...props}
                          type="number"
                          min="0"
                          max="3650"
                          value={docDays}
                          onChange={(e) => setDocDays(e.target.value)}
                        />
                      )}
                    </Field>
                    <Button
                      variant="secondary"
                      onClick={saveDocRetention}
                      disabled={busy === 'doc-retention'}
                    >
                      {busy === 'doc-retention' ? 'Saving…' : 'Save'}
                    </Button>
                  </div>

                  {Number(data.onboardingRetention?.days) === 0 ? (
                    <p className="mt-4 rounded-panel border border-amber-300 bg-amber-50 p-3.5 text-[0.85rem] leading-relaxed text-amber-900">
                      <b className="font-semibold">Deletion is switched off.</b> Identity
                      documents and bank account numbers are being kept indefinitely. 30 days was
                      the agreed period — this is at zero, which keeps everything.
                    </p>
                  ) : data.onboardingRetention?.dueCount > 0 ? (
                    <p className="mt-4 text-[0.85rem] text-muted">
                      <b className="font-semibold text-ink">
                        {data.onboardingRetention.dueCount}
                      </b>{' '}
                      candidate
                      {data.onboardingRetention.dueCount === 1 ? '’s documents are' : 's’ documents are'}{' '}
                      past that age and will be deleted at the next daily sweep.
                    </p>
                  ) : (
                    <p className="mt-4 text-[0.85rem] text-muted">
                      Nothing is currently due for deletion.
                    </p>
                  )}

                  {/* The gap in the policy, as a number.
                      This is the important one on this card: documents sitting
                      at a stage no rule will ever sweep. A policy with a silent
                      gap is how a passport scan is still on a disk three years
                      later, so it is a figure somebody can be asked about. */}
                  {data.onboardingRetention?.uncoveredCount > 0 ? (
                    <p className="mt-3 rounded-panel border border-amber-300 bg-amber-50 p-3.5 text-[0.85rem] leading-relaxed text-amber-900">
                      <b className="font-semibold">
                        {data.onboardingRetention.uncoveredCount} set
                        {data.onboardingRetention.uncoveredCount === 1 ? '' : 's'} of documents
                        no rule will delete.
                      </b>{' '}
                      This policy covers not-selected candidates only. These are at other stages
                      {Object.keys(data.onboardingRetention.uncoveredByStage ?? {}).length ? (
                        <>
                          {' '}(
                          {Object.entries(data.onboardingRetention.uncoveredByStage)
                            .map(([stage, n]) => `${stage.replace(/_/g, ' ')}: ${n}`)
                            .join(', ')}
                          )
                        </>
                      ) : null}{' '}
                      and will be kept until someone decides what should happen to them. Hired
                      candidates were put out of scope deliberately; the rest are waiting on the
                      contract stage.
                    </p>
                  ) : null}
                </Card>

                {/* ── Flags ───────────────────────────────────────────────── */}
                <Card className="xl:col-span-2">
                  <h2 className="text-[1.1rem] font-bold text-ink">What is switched on</h2>
                  <p className="mt-1 text-[0.86rem] leading-relaxed text-muted">
                    Everything starts off, so the portal can be set up and checked before anyone
                    outside the firm can reach it. Turn each on when you are ready.
                  </p>

                  <div className="mt-4">
                    {Object.keys(FLAG_COPY).map((name) => (
                      <FlagRow
                        key={name}
                        name={name}
                        enabled={data.flags?.[name] === true}
                        busy={busy === name}
                        onChange={toggleFlag}
                      />
                    ))}
                  </div>

                  {data.flags?.recruitment_alerts && data.mailMode === 'file' ? (
                    <p className="mt-4 rounded-panel border border-amber-300 bg-amber-50 p-3.5 text-[0.85rem] leading-relaxed text-amber-900">
                      Emails are switched on, but no mailbox is set up — they are being written to a
                      file on the server rather than sent. Nothing is reaching candidates yet.
                    </p>
                  ) : null}

                  {data.aiReviewMode === 'off' || data.flags?.recruitment_ai_review === false ? (
                    <p className="mt-4 rounded-panel border border-amber-300 bg-amber-50 p-3.5 text-[0.85rem] leading-relaxed text-amber-900">
                      <b className="font-semibold">Nothing is reading the written answers.</b>{' '}
                      {data.aiReviewMode === 'off'
                        ? 'No model key is configured, so the review never runs.'
                        : 'The recruitment_ai_review flag is off. It has no switch on this page yet, so it has to be turned on in the settings table.'}{' '}
                      Applications are still scored on behaviour — pasting, typing speed — but an
                      empty “AI used” column means the check is not running, not that nobody used
                      AI.
                    </p>
                  ) : null}

                  {data.chatMode === 'off' ? (
                    <p className="mt-4 rounded-panel border border-amber-300 bg-amber-50 p-3.5 text-[0.85rem] leading-relaxed text-amber-900">
                      <b className="font-semibold">Nothing is posted to Mattermost.</b> Interviews
                      are still booked and everyone still gets their emails, but the interview
                      channel will stay silent — no booking notice, and no joining link ten minutes
                      before.
                      {data.chatMissing?.length ? ` Not set: ${data.chatMissing.join(', ')}.` : ''}
                    </p>
                  ) : null}

                  {/* The encryption key, whether or not the switch is on.
                      Shown while it is off too, because that is the moment
                      somebody is deciding to turn it on — and the switch will
                      refuse until this is fixed. */}
                  {data.onboardingMode === 'off' ? (
                    <p className="mt-4 rounded-panel border border-amber-300 bg-amber-50 p-3.5 text-[0.85rem] leading-relaxed text-amber-900">
                      <b className="font-semibold">
                        Documents cannot be collected — there is no encryption key.
                      </b>{' '}
                      {data.onboardingMissing}{' '}
                      Bank details are never stored unprotected, so until this is set on the server
                      no document link is sent and the switch above will not turn on.
                    </p>
                  ) : data.flags?.recruitment_onboarding && data.onboardingRoles?.length === 0 ? (
                    <p className="mt-4 rounded-panel border border-amber-300 bg-amber-50 p-3.5 text-[0.85rem] leading-relaxed text-amber-900">
                      <b className="font-semibold">No role is set up to collect documents.</b>{' '}
                      Collecting documents is switched on, but nothing asks for them — selected
                      candidates will get no link. A role has to be added to the onboarding
                      registry on the server.
                    </p>
                  ) : null}
                </Card>
              </>
            ) : null}
          </div>
        )}
      </div>
    </AdminShell>
  );
}

export default SettingsPage;
