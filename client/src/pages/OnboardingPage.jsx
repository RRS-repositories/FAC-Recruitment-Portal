import { useCallback, useEffect, useState } from 'react';
import { AdminShell } from '@/components/layout/AdminShell';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { Icon } from '@/components/ui/Icon';
import { OnboardingDetail } from '@/features/dashboard/OnboardingDetail';
import { adminOnboarding } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { usePageMeta } from '@/hooks/usePageMeta';
import { ROLES } from '@/data/roles';
import { cn } from '@/lib/cn';

/**
 * The onboarding pipeline — everyone who got past the interview.
 *
 * Every stage is drawn, counted and filterable, including the ones at zero: a
 * card that disappears when its count is nil makes the row jump about and
 * hides the fact that nobody is at that step.
 *
 * ── What can be done from here ─────────────────────────────────────────────
 *
 * Opening a candidate shows their documents and bank details, and offers the
 * two decisions that exist: approve what they sent, or ask again with a
 * reason. Both live in OnboardingDetail, behind a deliberate click — the list
 * itself never carries bank details or a document key.
 *
 * Sending a contract and marking somebody hired are still stages nothing can
 * reach, so there is no button for them. A button that cannot work is worse
 * than no button.
 */

/** Pipeline order, matching recruit_hire_stage. */
const STAGES = [
  { key: 'selected', label: 'Selected', tone: 'ok' },
  { key: 'documents_submitted', label: 'Documents in', tone: 'info' },
  { key: 'documents_approved', label: 'Documents approved', tone: 'info' },
  { key: 'contract_sent', label: 'Contract sent', tone: 'brand' },
  { key: 'contract_signed', label: 'Contract signed', tone: 'brand' },
  { key: 'hired', label: 'Hired', tone: 'ok' },
  { key: 'not_selected', label: 'Not selected', tone: 'danger' },
];

const STAGE_LABEL = Object.fromEntries(STAGES.map((s) => [s.key, s.label]));
const STAGE_TONE = Object.fromEntries(STAGES.map((s) => [s.key, s.tone]));

const STAT_TONES = {
  default: 'text-ink',
  ok: 'text-ok',
  warn: 'text-warn',
  danger: 'text-danger',
  brand: 'text-violet-deep',
};

function Stat({ label, value, tone = 'default', onClick, active }) {
  const Tag = onClick ? 'button' : 'div';
  return (
    <Tag
      type={onClick ? 'button' : undefined}
      onClick={onClick}
      className={cn(
        'rounded-[14px] bg-white px-5 py-[22px] text-left shadow-stat',
        onClick && 'transition-shadow hover:shadow-lift focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet',
        active && 'ring-2 ring-violet',
      )}
      aria-pressed={onClick ? active : undefined}
    >
      <span className="block text-[0.8rem] font-medium text-muted">{label}</span>
      <b className={cn('mt-2 block text-[1.7rem] font-black leading-none tabular', STAT_TONES[tone])}>
        {value}
      </b>
    </Tag>
  );
}

const roleTitle = (apiKey) =>
  Object.values(ROLES).find((r) => r.apiKey === apiKey)?.title ?? apiKey;

export function OnboardingPage() {
  const [data, setData] = useState(null);
  const [stage, setStage] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  // The onboarding record being looked at, or null. Held as an id rather than
  // the row, so the dialog fetches the full record itself — the row in this
  // list deliberately does not carry one.
  const [openId, setOpenId] = useState(null);

  usePageMeta({ title: 'Onboarding — Beacon Legal Group' });

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setData(await adminOnboarding(stage));
    } catch (failure) {
      setError(failure.message);
    } finally {
      setLoading(false);
    }
  }, [stage]);

  useEffect(() => {
    load();
  }, [load]);

  const counts = data?.counts ?? {};
  const candidates = data?.candidates ?? [];
  const total = STAGES.reduce((n, s) => n + (counts[s.key] ?? 0), 0);

  return (
    <AdminShell
      current="onboarding"
      title="Onboarding"
      subtitle="Everyone past the interview, from selected through to hired"
    >
      <section
        className="relative z-10 mb-6 -mt-10 grid grid-cols-2 gap-3.5 px-1 md:grid-cols-4 lg:grid-cols-7"
        aria-label="Pipeline totals"
      >
        {STAGES.map((s) => (
          <Stat
            key={s.key}
            label={s.label}
            value={counts[s.key] ?? 0}
            tone={s.tone}
            active={stage === s.key}
            // Pressing a card narrows the list to that stage, and pressing it
            // again clears it — the cards are the filter, so there is no
            // second control saying the same thing.
            onClick={() => setStage(stage === s.key ? null : s.key)}
          />
        ))}
      </section>

      {error ? (
        <p role="alert" className="mb-4 rounded-panel bg-red-50 px-4 py-3 text-[0.88rem] font-semibold text-danger">
          {error}{' '}
          <Button variant="secondary" size="sm" onClick={load} className="ml-2">
            Try again
          </Button>
        </p>
      ) : null}

      <div className="overflow-hidden rounded-panel bg-white shadow-card">
        {stage ? (
          <div className="flex items-center gap-2 border-b border-line px-5 py-3 text-[0.84rem] text-muted">
            <Icon name="search" size={14} />
            Showing <strong className="text-ink">{STAGE_LABEL[stage]}</strong> only
            <Button variant="secondary" size="sm" onClick={() => setStage(null)} className="ml-auto">
              Show all
            </Button>
          </div>
        ) : null}

        {loading && !data ? (
          <p className="px-5 py-10 text-center text-[0.88rem] text-muted">Loading…</p>
        ) : candidates.length === 0 ? (
          <EmptyState
            icon="briefcase"
            title={stage ? `Nobody is at “${STAGE_LABEL[stage]}”` : 'Nobody has been selected yet'}
            body={
              stage
                ? 'Clear the filter to see the rest of the pipeline.'
                : 'When a manager marks an interview Selected or Not Selected, the candidate appears here.'
            }
          />
        ) : (
          /* The table scrolls inside its own container: the page body must
             never scroll sideways. */
          <div className="overflow-x-auto">
            <table className="w-full min-w-[46rem] border-collapse text-left">
              <thead>
                <tr className="border-b border-line text-[0.74rem] uppercase tracking-[0.06em] text-muted">
                  <th scope="col" className="px-5 py-3 font-semibold">Candidate</th>
                  <th scope="col" className="px-3 py-3 font-semibold">Stage</th>
                  <th scope="col" className="px-3 py-3 font-semibold">Decided</th>
                  <th scope="col" className="px-3 py-3 font-semibold">By</th>
                  <th scope="col" className="px-3 py-3 font-semibold">Interview</th>
                  <th scope="col" className="px-5 py-3 text-right font-semibold">
                    <span className="sr-only">Review</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {candidates.map((row) => (
                  <tr key={row.id} className="border-b border-line last:border-0 align-top">
                    <td className="px-5 py-4">
                      <span className="block font-semibold text-ink">{row.full_name}</span>
                      <span className="block text-[0.8rem] text-muted">{roleTitle(row.role)}</span>
                    </td>
                    <td className="px-3 py-4">
                      <Badge tone={STAGE_TONE[row.stage] ?? 'quiet'}>
                        {STAGE_LABEL[row.stage] ?? row.stage}
                      </Badge>
                      {/* The reason, where there is one. Shown here and
                          nowhere a candidate can reach — it is never emailed. */}
                      {row.not_selected_reason ? (
                        <span className="mt-1 block text-[0.78rem] text-muted">
                          {row.not_selected_note || row.not_selected_reason.replace(/_/g, ' ')}
                        </span>
                      ) : null}
                    </td>
                    <td className="px-3 py-4 text-[0.84rem] text-body">
                      {row.decided_at ? formatDateTime(row.decided_at) : '—'}
                    </td>
                    <td className="px-3 py-4 text-[0.84rem] text-body">
                      {row.decided_by_email ?? '—'}
                    </td>
                    <td className="px-3 py-4 text-[0.84rem] text-body">
                      {row.interview_at ? formatDateTime(row.interview_at) : '—'}
                    </td>
                    <td className="px-5 py-4 text-right">
                      {/* Not offered for a candidate who was not selected:
                          there are no documents to see, the reason is already
                          in the row, and opening a record is logged as a read
                          of somebody's bank details. */}
                      {row.stage === 'not_selected' ? null : (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => setOpenId(row.id)}
                          aria-label={`Open ${row.full_name}'s onboarding record`}
                        >
                          {row.stage === 'documents_submitted' ? 'Review' : 'Open'}
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <p className="mt-4 px-1 text-[0.8rem] leading-relaxed text-muted">
        {total === 0
          ? 'Nothing here yet.'
          : `${total} candidate${total === 1 ? '' : 's'} in the pipeline.`}{' '}
        Contracts and marking somebody hired arrive with a later phase — until then this screen
        carries the decision, the documents and who handled them.
      </p>

      {openId ? (
        <OnboardingDetail
          id={openId}
          onClose={() => setOpenId(null)}
          // A decision changes a stage, so the cards and the list behind the
          // dialog are now wrong. Reloaded without the skeleton, so the
          // dialog does not sit over a flashing page.
          onChanged={load}
        />
      ) : null}
    </AdminShell>
  );
}

export default OnboardingPage;
