import { useState } from 'react';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Field, Select, TextArea, TextInput } from '@/components/ui/Field';
import { adminSaveGuests, adminSaveRoleHours, adminSaveRoleInterviewer } from '@/lib/api';
import { cn } from '@/lib/cn';

/**
 * Settings per role (4 Dec 2026): one Default, and each role sets only what
 * is different about it. A field a role leaves on "Default" is the default's
 * and follows it when the default changes. The server merges the two
 * (server/lib/roleRules.js); nothing here decides availability.
 */

export const DAYS = [
  { value: 1, label: 'Mon' },
  { value: 2, label: 'Tue' },
  { value: 3, label: 'Wed' },
  { value: 4, label: 'Thu' },
  { value: 5, label: 'Fri' },
  { value: 6, label: 'Sat' },
  // ISO numbering, as the database stores it: Sunday is 7, never 0.
  { value: 7, label: 'Sun' },
];

const SLOT_OPTIONS = [15, 20, 30, 45, 60];

const dayNames = (days) =>
  (days ?? []).map((d) => DAYS.find((x) => x.value === d)?.label ?? d).join(', ') || '—';
const prettyDate = (iso) =>
  iso
    ? new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }).format(
        new Date(`${iso}T12:00:00`),
      )
    : 'No limit';
const lunchText = (blocks) => {
  const b = blocks?.[0];
  return b ? `${b.start}–${b.end}` : 'No break';
};

/** The fields a role can set, how each reads, and how it is shown. */
const FIELDS = [
  { key: 'dayStart', label: 'Day starts', show: (v) => v ?? '—' },
  { key: 'dayEnd', label: 'Day ends', hint: 'The last interview must finish by this time.', show: (v) => v ?? '—' },
  { key: 'weekdays', label: 'Working days', show: dayNames },
  { key: 'slotMinutes', label: 'Interview length', show: (v) => (v ? `${v} minutes` : '—') },
  { key: 'minNoticeHours', label: 'Shortest notice', show: (v) => (v == null ? '—' : `${v} hours`) },
  { key: 'maxDaysAhead', label: 'Book up to', show: (v) => (v == null ? '—' : `${v} days ahead`) },
  { key: 'blocks', label: 'Lunch', show: lunchText },
  {
    key: 'bookableUntil',
    label: 'Last day to book',
    hint: 'Optional. Booking always starts from now; after this date nothing is offered.',
    show: prettyDate,
  },
];

/** Which of a role's fields are its own, as words: "Day starts, Lunch". */
export const overrideSummary = (overrides) =>
  FIELDS.filter((f) => overrides && f.key in overrides).map((f) => f.label.toLowerCase());

/** The input for one field, given its current own value. */
function FieldInput({ field, value, onChange, id }) {
  if (field.key === 'weekdays') {
    const days = value ?? [];
    return (
      <div className="flex flex-wrap gap-1.5" role="group" aria-label={field.label}>
        {DAYS.map((day) => {
          const on = days.includes(day.value);
          return (
            <button
              key={day.value}
              type="button"
              aria-pressed={on}
              onClick={() => onChange(on ? days.filter((d) => d !== day.value) : [...days, day.value].sort())}
              className={cn(
                'rounded-control px-3 py-1.5 text-[0.82rem] font-semibold transition-colors',
                on ? 'bg-ink text-white' : 'border border-line bg-white text-ink hover:border-violet',
              )}
            >
              {day.label}
            </button>
          );
        })}
      </div>
    );
  }
  if (field.key === 'slotMinutes') {
    return (
      <Select id={id} value={value ?? ''} onChange={(e) => onChange(Number(e.target.value))}>
        {SLOT_OPTIONS.map((m) => (
          <option key={m} value={m}>
            {m} minutes
          </option>
        ))}
      </Select>
    );
  }
  if (field.key === 'blocks') {
    const b = value?.[0] ?? { start: '', end: '', label: 'Lunch' };
    const set = (patch) => {
      const next = { ...b, ...patch };
      onChange(!next.start && !next.end ? [] : [next, ...(value ?? []).slice(1)]);
    };
    return (
      <div className="grid grid-cols-2 gap-2">
        <TextInput type="time" aria-label="Lunch starts" value={b.start} onChange={(e) => set({ start: e.target.value })} />
        <TextInput type="time" aria-label="Lunch ends" value={b.end} onChange={(e) => set({ end: e.target.value })} />
      </div>
    );
  }
  const type = field.key === 'bookableUntil' ? 'date' : field.key.startsWith('day') ? 'time' : 'number';
  return (
    <TextInput
      id={id}
      type={type}
      value={value ?? ''}
      min={type === 'number' ? (field.key === 'maxDaysAhead' ? 1 : 0) : undefined}
      max={type === 'number' ? (field.key === 'maxDaysAhead' ? 90 : 720) : undefined}
      onChange={(e) => onChange(type === 'number' ? (e.target.value === '' ? '' : Number(e.target.value)) : e.target.value)}
    />
  );
}

/**
 * One role's interview hours. Each field is "Default" (shows the value it
 * inherits) or "Own" (its own value). Saving sends every field -- its value,
 * or null for the default -- so what is saved is exactly what is shown.
 */
export function RoleHoursCard({ role, roleLabel, hours, interviewerId, onSaved, onError }) {
  const info = hours?.roles?.[role] ?? { overrides: {}, effective: hours?.default };
  const [own, setOwn] = useState(() => ({ ...info.overrides }));
  const [busy, setBusy] = useState(false);

  const isOwn = (key) => key in own;
  const toggle = (key) =>
    setOwn((o) => {
      if (key in o) {
        const { [key]: _drop, ...rest } = o;
        return rest;
      }
      // Starting from the value it inherits, so "Own" never begins blank.
      const start = info.effective?.[key] ?? hours?.default?.[key] ?? null;
      return { ...o, [key]: key === 'bookableUntil' ? start ?? '' : start };
    });

  const save = async () => {
    setBusy(true);
    onError?.('');
    try {
      const fields = Object.fromEntries(FIELDS.map((f) => [f.key, isOwn(f.key) ? own[f.key] : null]));
      const out = await adminSaveRoleHours(interviewerId, role, fields);
      onSaved?.(out.hours, `${roleLabel}: interview hours saved. New slots take effect immediately.`);
    } catch (failure) {
      onError?.(failure.message);
    } finally {
      setBusy(false);
    }
  };

  const ownCount = FIELDS.filter((f) => isOwn(f.key)).length;

  return (
    <Card className="xl:col-span-2">
      <h2 className="text-[1.1rem] font-bold text-ink">Interview hours for {roleLabel}</h2>
      <p className="mt-1 text-[0.86rem] leading-relaxed text-muted">
        Set only what is different for this role. Anything left on <b className="font-semibold text-ink">Default</b>{' '}
        follows the default hours, including when they change. All times are UK time.
      </p>
      {!hours?.ready ? (
        <p className="mt-4 rounded-panel border border-amber-300 bg-amber-50 p-3.5 text-[0.85rem] leading-relaxed text-amber-900">
          <b className="font-semibold">Hours per role need a database update (recruit_023).</b> Until it is applied,
          this role can be looked at but not changed.
        </p>
      ) : null}

      <div className="mt-5 grid gap-x-6 gap-y-1 lg:grid-cols-2">
        {FIELDS.map((field) => {
          const mine = isOwn(field.key);
          const inherited = hours?.default?.[field.key];
          const inputId = `role-${role}-${field.key}`;
          return (
            <div key={field.key} className="border-b border-line py-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label htmlFor={inputId} className="text-[0.86rem] font-semibold text-ink">
                  {field.label}
                </label>
                <div className="inline-flex rounded-control border border-line p-0.5" role="group" aria-label={`${field.label}: default or own`}>
                  {[
                    [false, 'Default'],
                    [true, 'Own'],
                  ].map(([value, text]) => (
                    <button
                      key={text}
                      type="button"
                      aria-pressed={mine === value}
                      disabled={!hours?.ready}
                      onClick={() => mine !== value && toggle(field.key)}
                      className={cn(
                        'rounded-[7px] px-2.5 py-1 text-[0.76rem] font-semibold transition-colors disabled:opacity-60',
                        mine === value ? 'bg-lav text-violet-deep' : 'text-muted hover:text-ink',
                      )}
                    >
                      {text}
                    </button>
                  ))}
                </div>
              </div>
              {mine ? (
                <div className="mt-2">
                  <FieldInput field={field} id={inputId} value={own[field.key]} onChange={(v) => setOwn((o) => ({ ...o, [field.key]: v }))} />
                  {field.hint ? <p className="mt-1 text-[0.76rem] text-muted">{field.hint}</p> : null}
                </div>
              ) : (
                <p id={inputId} className="mt-1 text-[0.86rem] text-muted">
                  {field.show(inherited)} <span className="text-[0.76rem]">· from Default</span>
                </p>
              )}
            </div>
          );
        })}
      </div>

      <div className="mt-6 flex flex-wrap items-center gap-3">
        <Button onClick={save} disabled={busy || !hours?.ready}>
          {busy ? 'Saving…' : 'Save hours for this role'}
        </Button>
        <span className="text-[0.82rem] text-muted">
          {ownCount === 0 ? 'Everything follows the default.' : `${ownCount} of ${FIELDS.length} set for this role.`}
        </span>
      </div>
    </Card>
  );
}

/** The default's own last booking date, as a field for the default hours card. */
export function UntilField({ value, onChange }) {
  return (
    <Field label="Last day to book" hint="Optional. Booking always starts from now; after this date nothing is offered.">
      {(props) => <TextInput {...props} type="date" value={value ?? ''} onChange={(e) => onChange(e.target.value)} />}
    </Field>
  );
}

const toText = (list) => (list ?? []).join('\n');
const toList = (text) =>
  String(text ?? '')
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);

/**
 * A guest list: the common one (every interview) or one role's (added on
 * top). Saving sends both lists whole, with this one changed.
 */
export function GuestListCard({ guests, role, roleLabel, onSaved, onError, className }) {
  const current = role ? guests?.roles?.[role] : guests?.common;
  const [text, setText] = useState(() => toText(current));
  const [busy, setBusy] = useState(false);
  const fromServer = guests?.source === 'server';

  const save = async () => {
    setBusy(true);
    onError?.('');
    try {
      const list = toList(text);
      const body = {
        common: role ? guests?.common ?? [] : list,
        roles: { ...(guests?.roles ?? {}), ...(role ? { [role]: list } : {}) },
      };
      const out = await adminSaveGuests(body);
      onSaved?.(out.guests, role ? `${roleLabel}: guest list saved.` : 'Guest list saved. It applies to every interview booked from now on.');
    } catch (failure) {
      onError?.(failure.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className={cn('flex flex-col', className)}>
      <h2 className="text-[1.1rem] font-bold text-ink">{role ? `Guests for ${roleLabel}` : 'Guests on every interview'}</h2>
      <p className="mt-1 text-[0.86rem] leading-relaxed text-muted">
        {role ? (
          <>
            Added to {roleLabel} interviews <b className="font-semibold text-ink">on top of</b> the guests on every
            interview. They are also emailed each booking.
          </>
        ) : (
          <>Put on every interview&rsquo;s invite, whatever the role. Each role can add its own under its chip.</>
        )}{' '}
        Being on the invite lets them join the Meet without waiting to be admitted &mdash; when they open the link
        signed in to that Google account.
      </p>
      <Field label="Email addresses" hint="One per line." className="mt-4 flex grow flex-col">
        {(props) => (
          <TextArea
            {...props}
            value={text}
            rows={4}
            className="min-h-[110px] grow font-mono text-[0.85rem]"
            placeholder="name@example.com"
            onChange={(e) => setText(e.target.value)}
          />
        )}
      </Field>
      {fromServer ? (
        <p className="mt-3 text-[0.8rem] leading-relaxed text-muted">
          These come from the server configuration. Saving here keeps them, and from then on this screen decides.
        </p>
      ) : null}
      <div className="mt-4">
        <Button variant="secondary" onClick={save} disabled={busy}>
          {busy ? 'Saving…' : 'Save guests'}
        </Button>
      </div>
    </Card>
  );
}

const ZONES = [
  { value: 'Europe/London', label: 'UK (Europe/London)' },
  { value: 'Asia/Kolkata', label: 'India (Asia/Kolkata)' },
  { value: 'Africa/Johannesburg', label: 'South Africa (Africa/Johannesburg)' },
];

const blankInterviewer = { name: '', email: '', title: '', timezone: '' };

/**
 * Who a role's interviews are WITH (4 Dec 2026: "interviewer only, shared
 * diary"). Their own interviewer is on the invite, gets the booking emails
 * and is named to the candidate; the slots still come from the one diary,
 * so interviews never overlap. The server checks everything again
 * (server/lib/roleInterviewers.js).
 */
export function RoleInterviewerCard({ role, roleLabel, current, defaultInterviewer, onSaved, onError, className }) {
  const [mine, setMine] = useState(Boolean(current));
  const [own, setOwn] = useState(() => ({ ...blankInterviewer, ...(current ?? {}), title: current?.title ?? '', timezone: current?.timezone ?? '' }));
  const [busy, setBusy] = useState(false);
  const changed = mine !== Boolean(current);

  const save = async () => {
    setBusy(true);
    onError?.('');
    try {
      const out = await adminSaveRoleInterviewer(role, mine ? own : null);
      onSaved?.(
        out.roleInterviewers,
        mine ? `${roleLabel}: interviews are now with ${own.name.trim()}.` : `${roleLabel}: back to the default interviewer.`,
      );
    } catch (failure) {
      onError?.(failure.message);
    } finally {
      setBusy(false);
    }
  };

  const set = (key) => (e) => setOwn((o) => ({ ...o, [key]: e.target.value }));

  return (
    <Card className={className}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-[1.1rem] font-bold text-ink">Interviewer for {roleLabel}</h2>
          <p className="mt-1 text-[0.86rem] leading-relaxed text-muted">
            Who {roleLabel} interviews are with: on the invite, emailed each booking, and named in the candidate&rsquo;s
            emails (a role that keeps its interviewer unnamed, like Sales, still says &ldquo;our team&rdquo;). Times
            still come from the one shared diary, so no two interviews overlap.
          </p>
        </div>
        <div className="inline-flex shrink-0 rounded-control border border-line p-0.5" role="group" aria-label="Interviewer: default or own">
          {[
            [false, 'Default'],
            [true, 'Own'],
          ].map(([value, text]) => (
            <button
              key={text}
              type="button"
              aria-pressed={mine === value}
              onClick={() => setMine(value)}
              className={cn(
                'rounded-[7px] px-2.5 py-1 text-[0.76rem] font-semibold transition-colors',
                mine === value ? 'bg-lav text-violet-deep' : 'text-muted hover:text-ink',
              )}
            >
              {text}
            </button>
          ))}
        </div>
      </div>

      {mine ? (
        <div className="mt-4 grid gap-4 sm:grid-cols-2 sm:items-end">
          <Field label="Name" required>
            {(props) => <TextInput {...props} value={own.name} autoComplete="off" onChange={set('name')} />}
          </Field>
          <Field label="Email" required hint="Must be the Google account they open the Meet with.">
            {(props) => (
              <TextInput {...props} type="email" value={own.email} autoComplete="off" placeholder="name@example.com" onChange={set('email')} />
            )}
          </Field>
          <Field label="Job title" hint="The invitation reads “with Name, our Job title”.">
            {(props) => <TextInput {...props} value={own.title} autoComplete="off" onChange={set('title')} />}
          </Field>
          <Field label="Their timezone" hint="The times in their booking email.">
            {(props) => (
              <Select {...props} value={own.timezone} onChange={set('timezone')}>
                <option value="">Same as the default interviewer</option>
                {ZONES.map((z) => (
                  <option key={z.value} value={z.value}>
                    {z.label}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        </div>
      ) : (
        <p className="mt-4 text-[0.88rem] text-muted">
          Uses the default interviewer
          {defaultInterviewer?.full_name ? (
            <>
              : <b className="font-semibold text-ink">{defaultInterviewer.full_name}</b>
              {defaultInterviewer.email ? ` (${defaultInterviewer.email})` : ''}
            </>
          ) : null}
          .
        </p>
      )}

      {mine || changed ? (
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Button variant="secondary" onClick={save} disabled={busy}>
            {busy ? 'Saving…' : mine ? 'Save interviewer' : 'Use the default'}
          </Button>
          {changed && !mine ? <span className="text-[0.8rem] text-muted">Not saved yet.</span> : null}
        </div>
      ) : null}
    </Card>
  );
}
