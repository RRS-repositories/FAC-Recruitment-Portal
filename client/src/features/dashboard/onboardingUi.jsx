import { Flag } from '@/components/ui/Flag';
import { ROLES } from '@/data/roles';
import { cn } from '@/lib/cn';

/**
 * The small pieces the onboarding list and the record panel both draw, kept
 * in one place so the two can never describe the same candidate differently.
 */

/** The design's status pill: a tinted chip with a dot in the same colour. */
const PILL = {
  pending: 'border-amber-200 bg-amber-50 text-warn before:bg-warn',
  submitted: 'border-blue-200 bg-blue-50 text-info before:bg-info',
  approved: 'border-emerald-200 bg-emerald-50 text-ok before:bg-ok',
  sent: 'border-[#ddd6fe] bg-lav text-violet-deep before:bg-violet',
  signed: 'border-emerald-200 bg-emerald-50 text-ok before:bg-ok',
  hired: 'border-ink bg-ink text-white before:bg-white',
  danger: 'border-red-200 bg-red-50 text-danger before:bg-danger',
};

export function Pill({ kind, children }) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border px-2.5 py-1 text-[0.75rem] font-semibold',
        "before:h-[7px] before:w-[7px] before:shrink-0 before:rounded-full before:content-['']",
        PILL[kind],
      )}
    >
      {children}
    </span>
  );
}

/** Each stage, as a pill: what it is called and how it is coloured. */
export const STAGE_PILL = {
  selected: { kind: 'pending', label: 'Awaiting documents' },
  documents_submitted: { kind: 'submitted', label: 'Documents submitted' },
  documents_approved: { kind: 'approved', label: 'Documents approved' },
  contract_sent: { kind: 'sent', label: 'Contract sent' },
  contract_signed: { kind: 'signed', label: 'Contract signed' },
  hired: { kind: 'hired', label: 'Hired' },
  not_selected: { kind: 'danger', label: 'Not selected' },
};

export function StagePill({ stage }) {
  const pill = STAGE_PILL[stage];
  return pill ? <Pill kind={pill.kind}>{pill.label}</Pill> : <Pill kind="pending">{stage}</Pill>;
}

export const roleOf = (apiKey) => Object.values(ROLES).find((r) => r.apiKey === apiKey);

/**
 * "South Africa · Sales" with its flag — drawn rather than typed, because
 * Windows renders flag emoji as bare letters.
 *
 * `full` uses the role's whole title ("Sales & Customer Service"), for the
 * panel where there is room; the list uses the short menu name.
 */
export function RoleLine({ apiKey, full = false, className }) {
  const role = roleOf(apiKey);
  if (!role) return <span className={cn('text-[0.78rem] text-muted', className)}>{apiKey}</span>;
  return (
    <span className={cn('flex items-center gap-1.5 text-[0.78rem] text-muted', className)}>
      <Flag country={role.countryCode} className="h-3 w-[18px] shrink-0 rounded-[2px]" />
      {role.country} · {full ? role.title : role.navName ?? role.title}
    </span>
  );
}
