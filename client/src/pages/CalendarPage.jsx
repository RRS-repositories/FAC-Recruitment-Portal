import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { AdminShell } from '@/components/layout/AdminShell';
import { Card } from '@/components/ui/Card';
import { Icon } from '@/components/ui/Icon';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { Field, TextInput } from '@/components/ui/Field';
import { AdminSignIn } from '@/features/dashboard/AdminSignIn';
import { NotAttendedModal } from '@/features/dashboard/NotAttendedModal';
import { RoleChips, ROLE_OPTIONS, useRoleParam } from '@/components/ui/RoleChips';
import {
  adminAddBlackout,
  adminCalendar,
  adminCancelInterview,
  adminMarkAttendance,
  adminRemoveBlackout,
  adminSignOut,
  getAdminToken,
} from '@/lib/api';
import { gradeFor } from '@shared/scoring';
import { roleFromApiKey } from '@/lib/normalise';

/*
 * The line under a name on the calendar: country and role, short enough for
 * a narrow cell -- "IND · Intern", "SA · Sales". From ROLES, so a new role
 * gets its line without an edit here; an unknown key shows nothing extra.
 */
const COUNTRY_SHORT = { IN: 'IND', ZA: 'SA' };
const roleLine = (apiKey) => {
  const role = roleFromApiKey(apiKey);
  if (!role) return null;
  return `${COUNTRY_SHORT[role.countryCode] ?? role.countryCode} · ${role.navName ?? role.title}`;
};
import { formatTimeIn } from '@/lib/format';
import usePageMeta from '@/hooks/usePageMeta';
import { cn } from '@/lib/cn';

/**
 * The week, drawn.
 *
 * Everything here was already true before the page existed — the bookings, the
 * blocked time, the hours. This adds no rule and decides nothing; it is the
 * same information the applicant list and the settings screen hold, arranged
 * so a week can be read at a glance instead of reconstructed from rows.
 *
 * The grid itself comes from the server. Which instants make up 09:00–17:00 in
 * London across a clock change is arithmetic that already exists there, in the
 * same file that builds the candidate's slot list; doing it again here would
 * be a second chance to get the last Sunday in October wrong.
 */

const DAY_NAMES = [
  '',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
];
const SHORT = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/**
 * The zones worth offering: the interviewer's working day, and the two the
 * candidates live in. Not a list of every timezone — this answers "what time
 * is that for them", and three options answer it.
 *
 * The grid never moves. Slots are absolute instants, so switching zone
 * relabels the same columns rather than reshuffling the week.
 */
const ZONES = [
  { id: 'Europe/London', label: 'UK', note: "the interviewer's day" },
  { id: 'Asia/Kolkata', label: 'India', note: 'IST' },
  { id: 'Africa/Johannesburg', label: 'South Africa', note: 'SAST' },
];

const ZONE_KEY = 'fac.admin.calendarZone';

/** What each state looks like, and what it means. One place, so the key on the
 *  page and the cells themselves can never disagree. */
const STATE = {
  booked: {
    label: 'Interview booked',
    cell: 'bg-violet text-white border-violet-deep',
    dot: 'bg-violet',
  },
  blocked: {
    label: 'Blocked',
    cell: 'bg-amber-100 text-amber-900 border-amber-300 [background-image:repeating-linear-gradient(45deg,transparent,transparent_5px,rgba(180,83,9,0.12)_5px,rgba(180,83,9,0.12)_10px)]',
    dot: 'bg-amber-400',
  },
  free: {
    label: 'Free to book',
    cell: 'bg-white text-ink border-line hover:border-violet hover:bg-lav-soft',
    dot: 'bg-white ring-1 ring-line',
  },
  past: {
    label: 'Too soon to book',
    cell: 'bg-slate-100 text-slate-400 border-line',
    dot: 'bg-slate-100 ring-1 ring-slate-300',
  },
  break: { label: 'Lunch', cell: 'bg-lav-soft text-muted border-lav', dot: 'bg-lav' },
  closed: {
    label: 'Not a working day',
    cell: 'bg-slate-200/70 text-slate-400 border-line',
    dot: 'bg-slate-300',
  },
  // Inside the calendar's fixed 09:00-18:00 but outside the booking hours set
  // in Settings: shown so the day keeps its shape, never bookable.
  outside: {
    label: 'Outside booking hours',
    cell: 'bg-slate-100 text-slate-400 border-line [background-image:repeating-linear-gradient(135deg,transparent,transparent_6px,rgba(100,116,139,0.10)_6px,rgba(100,116,139,0.10)_7px)]',
    dot: 'bg-slate-100 ring-1 ring-slate-300',
  },
};

/**
 * How an interview reads once the no-show re-book is on: a final chance, one
 * that happened, one that did not. Off, every interview keeps the single
 * "booked" look it always had.
 *
 * Solid, dark enough for white text to stay readable -- amber, green and red
 * at this weight all clear 4.5:1.
 */
const INTERVIEW_LOOK = {
  final: { label: 'Final chance', cell: 'bg-amber-700 text-white border-amber-800', dot: 'bg-amber-700' },
  attended: { label: 'Attended', cell: 'bg-emerald-700 text-white border-emerald-800', dot: 'bg-emerald-700' },
  no_show: { label: 'No-show', cell: 'bg-red-700 text-white border-red-800', dot: 'bg-red-700' },
};

const lookFor = (slot, rebookOn) => {
  if (slot.state !== 'booked') return STATE[slot.state] ?? STATE.free;
  if (!rebookOn) return STATE.booked;
  if (slot.interview.status === 'attended') return INTERVIEW_LOOK.attended;
  if (slot.interview.status === 'no_show') return INTERVIEW_LOOK.no_show;
  if (slot.interview.isFinalChance) return INTERVIEW_LOOK.final;
  return STATE.booked;
};

const INTERVIEW_STATUS_TEXT = {
  booked: 'Booked',
  attended: 'Attended',
  no_show: 'No-show',
};

/** Monday of the week containing a date, as YYYY-MM-DD. */
function mondayOf(date) {
  const d = new Date(date);
  const day = (d.getDay() + 6) % 7; // Monday = 0
  d.setDate(d.getDate() - day);
  return iso(d);
}

const iso = (d) => {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

const shift = (isoDate, days) => {
  const d = new Date(`${isoDate}T12:00:00`);
  d.setDate(d.getDate() + days);
  return iso(d);
};

const prettyDate = (isoDate) =>
  new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' }).format(
    new Date(`${isoDate}T12:00:00`),
  );

export function CalendarPage() {
  usePageMeta({
    title: 'Calendar — Beacon Legal Group',
    description: 'Interviews and blocked time, week by week.',
    robots: 'noindex, nofollow',
  });

  const [signedIn, setSignedIn] = useState(() => Boolean(getAdminToken()));
  const [weekStart, setWeekStart] = useState(() => mondayOf(new Date()));
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // One role's interviews and booking hours, or every role (the default
  // hours). Kept in the URL so a refresh keeps it.
  const [role, setRole] = useRoleParam();

  // Remembered, because somebody who works in one zone will want it every
  // time rather than switching on every visit.
  const [zone, setZone] = useState(() => {
    try {
      return localStorage.getItem(ZONE_KEY) || 'Europe/London';
    } catch {
      return 'Europe/London';
    }
  });

  const chooseZone = (id) => {
    setZone(id);
    try {
      localStorage.setItem(ZONE_KEY, id);
    } catch {
      /* the preference simply will not stick */
    }
  };

  // What the manager clicked: a booked slot to look at, or a free one to hold.
  const [chosen, setChosen] = useState(null);
  // The "are you sure" step in front of cancelling an interview.
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [reason, setReason] = useState('');
  // "Not attended" from the popup: the same dialog as the dashboard.
  const [notAttending, setNotAttending] = useState(null);
  // A re-book link to hand over when email is off. Shown once.
  const [rebookLink, setRebookLink] = useState(null);

  const signOut = useCallback(() => {
    adminSignOut();
    setSignedIn(false);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setData(await adminCalendar(weekStart, shift(weekStart, 6), role));
    } catch (failure) {
      if (failure.status === 401) signOut();
      else setError(failure.message);
    } finally {
      setLoading(false);
    }
  }, [weekStart, role, signOut]);

  useEffect(() => {
    if (signedIn) load();
  }, [signedIn, load]);

  // Every day has the same slots at the same times, so one column of times
  // labels the whole grid rather than repeating on each day.
  const times = useMemo(
    () => data?.days?.[0]?.slots.map((s) => formatTimeIn(s.startsAt, zone)) ?? [],
    [data, zone],
  );

  // Today's column gets a violet line down each side, header to last row.
  // Inset, so it takes no space and no column moves.
  const todayIso = iso(new Date());
  const todayEdges = (date) =>
    date === todayIso && 'shadow-[inset_2px_0_0_#6d28d9,inset_-2px_0_0_#6d28d9]';

  const totals = useMemo(() => {
    const days = data?.days ?? [];
    return {
      booked: days.reduce((n, d) => n + d.booked, 0),
      blocked: days.reduce((n, d) => n + d.blocked, 0),
      free: days.reduce((n, d) => n + d.free, 0),
    };
  }, [data]);

  const blockSlot = async () => {
    setBusy(true);
    setError('');
    try {
      await adminAddBlackout({
        interviewerId: data.interviewerId,
        startsAt: chosen.slot.startsAt,
        endsAt: chosen.slot.endsAt,
        reason: reason.trim() || 'Blocked from the calendar',
      });
      setChosen(null);
      setReason('');
      await load();
    } catch (failure) {
      setError(failure.message);
      setChosen(null);
    } finally {
      setBusy(false);
    }
  };

  const unblockSlot = async () => {
    setBusy(true);
    setError('');
    try {
      await adminRemoveBlackout(chosen.slot.blackoutId, data.interviewerId);
      setChosen(null);
      await load();
    } catch (failure) {
      setError(failure.message);
      setChosen(null);
    } finally {
      setBusy(false);
    }
  };

  /*
   * "Cancel interview" -- the firm calling it off, not the candidate. The
   * server cancels it, stops its reminders, removes the calendar event and
   * emails an apology with a new booking link. Behind a confirm, because it
   * sends a real email and cannot be undone.
   */
  const cancelInterview = async (rebook) => {
    setBusy(true);
    setError('');
    const who = chosen.slot.interview;
    try {
      const result = await adminCancelInterview(who.applicantId, { rebook });
      setConfirmingCancel(false);
      setChosen(null);
      // Email switched off: the link must not vanish with the dialog, or the
      // interview is cancelled and nobody can tell the candidate how to
      // rebook. Same as the no-show path does.
      if (result?.rebook && !result.emailLive && result.bookingUrl) {
        setRebookLink({ name: who.fullName, email: who.email, url: result.bookingUrl, cancelled: true });
      }
      await load();
    } catch (failure) {
      if (failure.status === 401) signOut();
      else setError(failure.message);
      setConfirmingCancel(false);
      setChosen(null);
    } finally {
      setBusy(false);
    }
  };

  /** "Mark attended" -- the existing attendance endpoint, unchanged. */
  const markAttended = async () => {
    setBusy(true);
    setError('');
    try {
      await adminMarkAttendance(chosen.slot.interview.applicantId, 'attended');
      setChosen(null);
      await load();
    } catch (failure) {
      if (failure.status === 401) signOut();
      else setError(failure.message);
      setChosen(null);
    } finally {
      setBusy(false);
    }
  };

  const notAttendedDone = async (result) => {
    const who = notAttending;
    setNotAttending(null);
    setChosen(null);
    if (result.path === 'rebook' && !result.emailLive && result.bookingToken && who) {
      setRebookLink({
        name: who.fullName,
        email: who.email,
        url: `${window.location.origin}/book/${result.bookingToken}`,
      });
    }
    await load();
  };

  if (!signedIn) return <AdminSignIn onSignedIn={() => setSignedIn(true)} />;

  const rebookOn = data?.noShowRebook === true;

  const thisWeek = weekStart === mondayOf(new Date());
  const roleLabel = ROLE_OPTIONS.find((r) => r.apiKey === role)?.label;

  return (
    <AdminShell
      current="calendar"
      title="Calendar"
      subtitle={
        data
          ? `${roleLabel ? `${roleLabel}: ` : ''}Interview hours ${data.dayStart?.slice(0, 5)}–${data.dayEnd?.slice(0, 5)} ${data.timezone.replace('_', ' ')}${
              data.bookableUntil ? ` · bookable until ${prettyDate(data.bookableUntil)}` : ''
            }`
          : 'Interviews and blocked time, week by week'
      }
      onSignOut={signOut}
      loading={loading && !data}
    >
      {error ? (
        <p
          role="alert"
          className="mb-4 rounded-panel border border-danger/30 bg-red-50 px-4 py-3 text-[0.88rem] font-medium text-danger"
        >
          {error}
        </p>
      ) : null}

      {/* Not offered by a server that cannot filter by role. */}
      {!data || 'role' in data ? <RoleChips value={role} onChange={setRole} className="mb-4" /> : null}

      {data ? (
        <>
          {/* What the week amounts to, before the grid of it. */}
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              {/* Beside the week they move, and out of the top bar where they
                  crowded the account menu off a 320px screen. */}
              <div className="flex items-center gap-1">
                <Button
                  variant="secondary"
                  size="sm"
                  aria-label="Previous week"
                  onClick={() => setWeekStart(shift(weekStart, -7))}
                >
                  <Icon name="chevronLeft" size={15} />
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setWeekStart(mondayOf(new Date()))}
                  disabled={thisWeek}
                >
                  Today
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  aria-label="Next week"
                  onClick={() => setWeekStart(shift(weekStart, 7))}
                >
                  <Icon name="chevronRight" size={15} />
                </Button>
              </div>
              <h2 className="text-[1.05rem] font-bold text-ink">
                {prettyDate(weekStart)} &ndash; {prettyDate(shift(weekStart, 6))}
                {thisWeek ? (
                  <span className="ml-2 text-[0.8rem] font-medium text-violet-deep">This week</span>
                ) : null}
              </h2>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <div
                className="flex flex-wrap items-center gap-1"
                role="group"
                aria-label="Show times in"
              >
                <span className="mr-1 text-[0.78rem] text-muted">Times in</span>
                {ZONES.map((z) => (
                  <button
                    key={z.id}
                    type="button"
                    onClick={() => chooseZone(z.id)}
                    aria-pressed={zone === z.id}
                    title={z.note}
                    className={cn(
                      'rounded-control px-2.5 py-1.5 text-[0.8rem] font-semibold transition-colors',
                      zone === z.id
                        ? 'bg-ink text-white'
                        : 'border border-line bg-white text-ink hover:border-violet',
                    )}
                  >
                    {z.label}
                  </button>
                ))}
              </div>

              <p className="text-[0.84rem] text-muted" role="status">
                <b className="font-semibold text-ink">{totals.booked}</b> booked ·{' '}
                <b className="font-semibold text-ink">{totals.free}</b> still free
                {totals.blocked ? (
                  <>
                    {' '}
                    · <b className="font-semibold text-ink">{totals.blocked}</b> blocked
                  </>
                ) : null}
              </p>
            </div>
          </div>

          {/* The grid scrolls sideways rather than squeezing seven days into a
              phone — a week compressed to illegibility is not a week. */}
          <Card padded={false} className="overflow-hidden">
            <div className="overflow-x-auto">
              <div className="min-w-[46rem]">
                <div
                  className="grid border-b border-line bg-lav-soft/60"
                  style={{ gridTemplateColumns: '4.5rem repeat(7, minmax(0, 1fr))' }}
                >
                  <div aria-hidden="true" />
                  {data.days.map((day) => {
                    const isToday = day.date === iso(new Date());
                    return (
                      <div
                        key={day.date}
                        className={cn(
                          'border-l border-line px-2 py-2.5 text-center',
                          !day.working && 'bg-slate-50',
                          todayEdges(day.date),
                        )}
                      >
                        <p
                          className={cn(
                            'text-[0.72rem] font-semibold uppercase tracking-wide',
                            isToday ? 'text-violet-deep' : 'text-muted',
                          )}
                        >
                          {SHORT[day.weekday]}
                        </p>
                        <p
                          className={cn(
                            'text-[0.95rem] font-bold',
                            isToday ? 'text-violet-deep' : 'text-ink',
                          )}
                        >
                          {Number(day.date.slice(-2))}
                        </p>
                      </div>
                    );
                  })}
                </div>

                {times.map((time, row) => (
                  <div
                    key={time}
                    className="grid border-b border-line last:border-0"
                    style={{ gridTemplateColumns: '4.5rem repeat(7, minmax(0, 1fr))' }}
                  >
                    <div className="px-2 py-1.5 text-right text-[0.72rem] text-muted tabular">
                      {time}
                    </div>

                    {data.days.map((day) => {
                      const slot = day.slots[row];
                      if (!slot) return <div key={day.date} className={cn('border-l border-line', todayEdges(day.date))} />;

                      const look = lookFor(slot, rebookOn);
                      const clickable =
                        slot.state === 'free' ||
                        slot.state === 'blocked' ||
                        slot.state === 'booked';

                      const label =
                        slot.state === 'booked'
                          ? `Interview with ${slot.interview.fullName}${rebookOn && look !== STATE.booked ? ` (${look.label})` : ''}, ${SHORT[day.weekday]} ${time}`
                          : `${look.label}, ${SHORT[day.weekday]} ${time}`;

                      /*
                       * A booked row draws one entry per interview in it. Rows
                       * are the slot length (server/lib/calendar.js), so this is
                       * usually one; after a change of slot length, or in an
                       * older week, a row can hold the end of one interview and
                       * the start of another, and neither may be hidden. Each
                       * entry opens its own interview. One interview starting
                       * here draws exactly as before.
                       */
                      if (slot.state === 'booked') {
                        const inRow = slot.interviews?.length ? slot.interviews : [slot.interview];
                        return (
                          <div key={day.date} className={cn('flex flex-col gap-0.5 border-l border-line p-0.5', todayEdges(day.date))}>
                            {inRow.map((iv) => {
                              const own = { ...slot, interview: iv };
                              const ivLook = lookFor(own, rebookOn);
                              const status = rebookOn && ivLook !== STATE.booked ? ivLook.label : null;
                              return (
                                <button
                                  key={iv.id}
                                  type="button"
                                  onClick={() => {
                                    setReason('');
                                    setChosen({ slot: own, day });
                                  }}
                                  aria-label={`Interview with ${iv.fullName}${roleLine(iv.role) ? `, ${roleLine(iv.role)}` : ''}${status ? ` (${status})` : ''}, ${SHORT[day.weekday]} ${formatTimeIn(iv.startsAt, zone)}${iv.continued ? ', continued' : ''}`}
                                  className={cn(
                                    'min-h-[2.1rem] w-full flex-1 rounded border px-1.5 py-1 text-left text-[0.72rem] leading-tight transition-colors',
                                    ivLook.cell,
                                  )}
                                >
                                  <span className="block text-[0.62rem] uppercase tracking-wide text-white/70">
                                    {iv.continued
                                      ? `Continued · from ${formatTimeIn(iv.startsAt, zone)}`
                                      : inRow.length > 1
                                        ? `${status ?? 'Interview'} · ${formatTimeIn(iv.startsAt, zone)}`
                                        : (status ?? 'Interview with')}
                                  </span>
                                  <span className="block truncate font-semibold">{iv.fullName}</span>
                                  {roleLine(iv.role) ? (
                                    <span className="block truncate text-[0.62rem] text-white/80">
                                      {roleLine(iv.role)}
                                    </span>
                                  ) : null}
                                </button>
                              );
                            })}
                          </div>
                        );
                      }

                      return (
                        <div key={day.date} className={cn('border-l border-line p-0.5', todayEdges(day.date))}>
                          {clickable ? (
                            <button
                              type="button"
                              onClick={() => {
                                setReason('');
                                setChosen({ slot, day });
                              }}
                              aria-label={label}
                              className={cn(
                                'h-full min-h-[2.1rem] w-full rounded border px-1.5 py-1 text-left text-[0.72rem] leading-tight transition-colors',
                                look.cell,
                              )}
                            >
                            </button>
                          ) : (
                            <div
                              className={cn(
                                'h-full min-h-[2.1rem] w-full rounded border px-1.5 py-1 text-[0.68rem] leading-tight',
                                look.cell,
                              )}
                            >
                              {slot.state === 'break' && day.working ? (
                                <span className="block truncate">{slot.breakLabel}</span>
                              ) : null}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>
          </Card>

          <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 text-[0.8rem] text-muted">
            {[
              'booked',
              'free',
              'blocked',
              'break',
              'past',
              'closed',
              // Only when the week actually has such rows, so the key stays as
              // it was while the booking hours match the calendar.
              ...(data.days.some((d) => d.slots.some((s) => s.state === 'outside')) ? ['outside'] : []),
            ].map((key) => (
              <span key={key} className="inline-flex items-center gap-1.5">
                <span aria-hidden="true" className={cn('h-3 w-3 rounded-sm', STATE[key].dot)} />
                {STATE[key].label}
              </span>
            ))}
            {rebookOn
              ? Object.entries(INTERVIEW_LOOK).map(([key, look]) => (
                  <span key={key} className="inline-flex items-center gap-1.5">
                    <span aria-hidden="true" className={cn('h-3 w-3 rounded-sm', look.dot)} />
                    {look.label}
                  </span>
                ))
              : null}
          </div>

          <p className="mt-3 text-[0.82rem] leading-relaxed text-muted">
            Click a free slot to block it, so no candidate can take that time. Blocking is the same
            time off as on the settings screen &mdash; this is just a quicker way to say it.
            {role ? (
              <>
                {' '}Showing {roleLabel} interviews and booking hours only. Blocked time is the
                interviewer&rsquo;s, so it applies to every role.
              </>
            ) : null}
          </p>
        </>
      ) : null}

      {/* One dialog, three jobs: read a booking, hold a slot, release one. */}
      {chosen ? (
        <Modal
          titleId="slot-title"
          className="max-w-md"
          onClose={() => (busy ? null : setChosen(null))}
        >
          <h2 id="slot-title" className="text-[1.15rem] font-bold text-ink">
            {DAY_NAMES[chosen.day.weekday]} {prettyDate(chosen.day.date)},{' '}
            {formatTimeIn(chosen.slot.startsAt, zone)}
          </h2>

          {chosen.slot.state === 'booked' ? (
            <>
              <p className="mt-3 text-[0.92rem] text-body">
                <b className="font-semibold text-ink">{chosen.slot.interview.fullName}</b> &mdash;{' '}
                {roleFromApiKey(chosen.slot.interview.role)?.title ?? chosen.slot.interview.role}
              </p>
              <dl className="mt-4 grid gap-2 rounded-panel bg-lav-soft p-4 text-[0.86rem]">
                <div className="flex justify-between gap-3">
                  <dt className="text-muted">Their local time</dt>
                  <dd className="font-semibold text-ink">{chosen.slot.interview.localTime}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-muted">Score</dt>
                  <dd className="font-semibold text-ink">
                    {chosen.slot.interview.score}
                    {rebookOn && Number.isFinite(chosen.slot.interview.score)
                      ? `% · ${gradeFor(chosen.slot.interview.score).label}`
                      : ''}
                  </dd>
                </div>
                {rebookOn ? (
                  <div className="flex justify-between gap-3">
                    <dt className="text-muted">Status</dt>
                    <dd className="font-semibold text-ink">
                      {INTERVIEW_STATUS_TEXT[chosen.slot.interview.status] ?? chosen.slot.interview.status}
                      {chosen.slot.interview.isFinalChance ? ' · final chance' : ''}
                    </dd>
                  </div>
                ) : null}
                <div className="flex justify-between gap-3">
                  <dt className="text-muted">Email</dt>
                  <dd className="truncate font-semibold text-ink">{chosen.slot.interview.email}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-muted">Meeting link</dt>
                  <dd className="min-w-0 truncate font-semibold">
                    {chosen.slot.interview.meetLink ? (
                      // A new tab: opening it here would navigate away from the
                      // calendar and lose the popup the manager is reading.
                      <a
                        href={chosen.slot.interview.meetLink}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-violet underline underline-offset-2 hover:text-violet-deep"
                      >
                        {chosen.slot.interview.meetLink.replace(/^https?:\/\//, '')}
                      </a>
                    ) : (
                      // Said plainly rather than left blank: an empty row reads
                      // as a display fault, not as "no link exists yet".
                      <span className="font-normal text-muted">Not created yet</span>
                    )}
                  </dd>
                </div>
              </dl>
              {/* Attendance, straight from the booking (switch on only). Only on
                  the candidate's LATEST interview: both buttons act on that one,
                  so offering them on an older slot would mark a different
                  interview. Disabled, not hidden, before the start -- the
                  reason is worth seeing. */}
              {rebookOn && chosen.slot.interview.isLatest ? (
                (() => {
                  const iv = chosen.slot.interview;
                  const started = new Date(iv.startsAt).getTime() <= Date.now();
                  const notYet = "Interview hasn't started yet";
                  return (
                    <div className="mt-4 flex flex-wrap items-center gap-2">
                      {iv.status !== 'attended' ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={busy || !started}
                          title={started ? undefined : notYet}
                          onClick={markAttended}
                        >
                          <Icon name="check" size={15} />
                          {busy ? 'Saving…' : 'Mark attended'}
                        </Button>
                      ) : null}
                      {['booked', 'no_show'].includes(iv.status) ? (
                        <Button
                          variant="danger"
                          size="sm"
                          disabled={busy || !started}
                          title={started ? undefined : notYet}
                          onClick={() =>
                            setNotAttending({ id: iv.applicantId, fullName: iv.fullName, email: iv.email })
                          }
                        >
                          <Icon name="clock" size={15} />
                          {iv.isFinalChance ? 'Not attended — final' : 'Not attended'}
                        </Button>
                      ) : null}
                      {!started ? <span className="text-[0.8rem] text-muted">{notYet}</span> : null}
                    </div>
                  );
                })()
              ) : null}
              {/* Cancelling is the firm's own decision, so it sits apart from
                  the attendance buttons and asks first. Only while the
                  interview still stands. */}
              {['invited', 'booked'].includes(chosen.slot.interview.status) ? (
                confirmingCancel ? (
                  <div className="mt-4 rounded-panel border border-danger/30 bg-red-50 px-4 py-3">
                    <p className="text-[0.88rem] font-semibold text-danger">
                      Cancel this interview and ask them to book again?
                    </p>
                    <p className="mt-1 text-[0.84rem] leading-relaxed text-body">
                      Either way {chosen.slot.interview.fullName} is emailed an apology, this interview's
                      reminders are cancelled and the calendar invitation is removed.
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <Button variant="danger" size="sm" onClick={() => cancelInterview(true)} disabled={busy}>
                        {busy ? 'Cancelling…' : 'Cancel and send a booking link'}
                      </Button>
                      <Button variant="danger" size="sm" onClick={() => cancelInterview(false)} disabled={busy}>
                        {busy ? 'Cancelling…' : 'Cancel only'}
                      </Button>
                      <Button variant="secondary" size="sm" onClick={() => setConfirmingCancel(false)} disabled={busy}>
                        Keep the interview
                      </Button>
                    </div>
                    <p className="mt-2 text-[0.8rem] leading-relaxed text-muted">
                      With a link they can pick another time themselves. Cancel only tells them we will be
                      in touch, and leaves them no open invitation.
                    </p>
                  </div>
                ) : (
                  <div className="mt-4">
                    <Button variant="secondary" size="sm" onClick={() => setConfirmingCancel(true)} disabled={busy}>
                      <Icon name="close" size={15} />
                      Cancel interview
                    </Button>
                  </div>
                )
              ) : null}
              <div className="mt-6 flex justify-end gap-2">
                <Button variant="secondary" onClick={() => { setConfirmingCancel(false); setChosen(null); }}>
                  Close
                </Button>
                {/* The id, never the email: a query string ends up in browser
                    history and proxy logs, and an id there says nothing about
                    who the person is. The dashboard looks the rest up. */}
                <Button to={`/admin?applicant=${encodeURIComponent(chosen.slot.interview.applicantId)}`}>
                  Open in applicants
                </Button>
              </div>
            </>
          ) : chosen.slot.state === 'blocked' ? (
            <>
              <p className="mt-3 text-[0.92rem] leading-relaxed text-body">
                This time is blocked
                {chosen.slot.blackoutReason ? ` — ${chosen.slot.blackoutReason}` : ''}. No candidate
                can book it.
              </p>
              <p className="mt-2 text-[0.82rem] leading-relaxed text-muted">
                Releasing it puts the whole blocked period back, not just this slot.
              </p>
              <div className="mt-6 flex justify-end gap-2">
                <Button variant="secondary" onClick={() => setChosen(null)} disabled={busy}>
                  Leave it blocked
                </Button>
                <Button onClick={unblockSlot} disabled={busy}>
                  {busy ? 'Releasing…' : 'Make it available'}
                </Button>
              </div>
            </>
          ) : (
            <>
              <p className="mt-3 text-[0.92rem] leading-relaxed text-body">
                Blocking this stops any candidate booking it. Nobody is told why &mdash; the slot
                simply stops being offered.
              </p>
              <Field label="Reason" hint="Only you see this" className="mt-4">
                {(props) => (
                  <TextInput
                    {...props}
                    value={reason}
                    placeholder="Client call"
                    onChange={(e) => setReason(e.target.value)}
                  />
                )}
              </Field>
              <div className="mt-6 flex justify-end gap-2">
                <Button variant="secondary" onClick={() => setChosen(null)} disabled={busy}>
                  Cancel
                </Button>
                <Button onClick={blockSlot} disabled={busy}>
                  {busy ? 'Blocking…' : 'Block this time'}
                </Button>
              </div>
            </>
          )}
        </Modal>
      ) : null}

      {notAttending ? (
        <NotAttendedModal
          applicant={notAttending}
          onClose={() => setNotAttending(null)}
          onDone={notAttendedDone}
        />
      ) : null}

      {rebookLink ? (
        <Modal titleId="rebook-link-title" className="max-w-lg" dismissable={false}>
          <h2 id="rebook-link-title" className="text-[1.15rem] font-bold text-ink">
            {rebookLink.cancelled
              ? `Send ${rebookLink.name} their new booking link`
              : `Send ${rebookLink.name} their final re-book link`}
          </h2>
          <p className="mt-2 text-[0.9rem] leading-relaxed text-muted">
            {rebookLink.cancelled ? 'The interview is cancelled, but no email is being sent. ' : 'No email is being sent, so '}
            send this to <b className="font-semibold text-ink">{rebookLink.email}</b> yourself. It is{' '}
            <b className="font-semibold text-ink">shown once</b> — it cannot be retrieved again.
          </p>
          <p className="mt-4 break-all rounded-panel border border-line bg-lav-soft p-3 font-mono text-[0.8rem] text-ink">
            {rebookLink.url}
          </p>
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <Button variant="secondary" onClick={() => navigator.clipboard?.writeText(rebookLink.url)}>
              Copy link
            </Button>
            <Button variant="quiet" onClick={() => setRebookLink(null)}>
              Done
            </Button>
          </div>
        </Modal>
      ) : null}
    </AdminShell>
  );
}

export default CalendarPage;
