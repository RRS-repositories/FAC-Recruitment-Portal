import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { AdminShell } from '@/components/layout/AdminShell';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { Icon } from '@/components/ui/Icon';
import { OnboardingDetail } from '@/features/dashboard/OnboardingDetail';
import { HireDecisionModal } from '@/features/dashboard/HireDecisionModal';
import { Pill, RoleLine, roleOf } from '@/features/dashboard/onboardingUi';
import { RoleChips, useRoleParam } from '@/components/ui/RoleChips';
import { adminLatestOnboardingContracts, adminOnboarding } from '@/lib/api';
import { EmailLink } from '@/features/email/compose';
import { APPLICANTS_PATH } from '@/features/dashboard/roleNav';
import { formatDate, formatDateTime } from '@/lib/format';
import { gradeFor } from '@shared/scoring';
import { usePageMeta } from '@/hooks/usePageMeta';
import { cn } from '@/lib/cn';

/**
 * The onboarding pipeline — everyone who got past the interview.
 *
 * Laid out to the signed-off design (Tasks Files/manager-onboarding.html):
 * six totals, a row of filters with counts, one table, and the record opening
 * in a panel down the right-hand edge so the list stays in view behind it.
 *
 * ── What can be done from here ─────────────────────────────────────────────
 *
 * Opening a candidate shows their documents and bank details, and offers the
 * two decisions that exist: approve what they sent, or ask again with a
 * reason. Both live in OnboardingDetail, behind a deliberate click — the list
 * itself never carries bank details or a document key.
 *
 * Below the pipeline, everyone whose interview was marked attended and who
 * has not been decided on yet, each with Selected / Not selected. That
 * decision is taken here and only here (decided 3 Dec 2026) -- the ticks on
 * the Applicants page are for the interview stage. Selected puts them in the
 * pipeline below; both answers email the candidate, after a confirmation.
 *
 * Sending a contract and marking somebody hired also live in the panel
 * (features/contracts/OnboardingContractPanel). The Contract and Start date
 * columns come from each hire's latest contract, fetched in one call for the
 * page after the list; until it answers, the stage stands in for the status.
 */

/** The six totals across the top, as the design has them. */
const STATS = [
  // Everyone still in the pipeline: every stage except Not selected.
  { key: 'pipeline', label: 'Selected', tone: 'violet' },
  { key: 'selected', label: 'Awaiting docs', tone: 'warn' },
  { key: 'documents_submitted', label: 'Docs submitted', tone: 'info' },
  { key: 'contract_sent', label: 'Contract sent', tone: 'violet' },
  { key: 'contract_signed', label: 'Contract signed', tone: 'ok' },
  { key: 'hired', label: 'Hired', tone: 'ink' },
];

/**
 * The filters. The design's six, plus the two stages it did not draw but that
 * hold real people today — Docs approved, and Not selected — so nobody who was
 * reachable on this screen before becomes unreachable now.
 */
const TABS = [
  { key: 'all', label: 'All' },
  { key: 'selected', label: 'Awaiting docs' },
  { key: 'documents_submitted', label: 'Docs submitted' },
  { key: 'documents_approved', label: 'Docs approved' },
  { key: 'contract_sent', label: 'Contract sent' },
  { key: 'contract_signed', label: 'Contract signed' },
  { key: 'hired', label: 'Hired' },
  { key: 'not_selected', label: 'Not selected' },
];

const PIPELINE = [
  'selected',
  'documents_submitted',
  'documents_approved',
  'contract_sent',
  'contract_signed',
  'hired',
];

const SCORE_TONES = { ok: 'text-ok', violet: 'text-violet', warn: 'text-warn', danger: 'text-danger' };

const DECIDE_BUTTON =
  'grid h-9 w-9 place-items-center rounded-control text-white transition-transform hover:scale-105 motion-reduce:hover:scale-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet';

/**
 * Attended, not yet decided: Candidate / Score / Interview / Decision, as the
 * design draws it. Nothing here is a record yet, so a row does not open: the
 * name goes to their application, and the address opens the compose window.
 */
function AwaitingDecision({ rows, total, page, pageSize, loading, onPage, onDecide }) {
  if (!rows.length) return null;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <section className="mt-8" aria-labelledby="awaiting-decision-heading">
      <h2 id="awaiting-decision-heading" className="mb-3 text-[0.8rem] font-bold uppercase tracking-[0.05em] text-ink">
        Awaiting decision — interview attended
        <span className="ml-2 font-extrabold tabular text-violet">{total}</span>
      </h2>
      <div className="overflow-hidden rounded-panel border border-line bg-white">
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left">
            <thead>
              <tr className="border-b border-line bg-lav-soft text-[0.72rem] uppercase tracking-[0.04em] text-muted">
                <th scope="col" className="px-4 py-3 font-semibold">Candidate</th>
                {/* Off on a phone and a small tablet: the address goes under the
                    name instead, so the table still fits. */}
                <th scope="col" className="hidden px-4 py-3 font-semibold lg:table-cell">Email</th>
                <th scope="col" className="px-4 py-3 font-semibold">Score</th>
                {/* Off on a phone, so the two buttons stay on screen. */}
                <th scope="col" className="hidden px-4 py-3 font-semibold sm:table-cell">Interview</th>
                <th scope="col" className="px-4 py-3 font-semibold">Decision</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const score = row.final_score == null ? null : Math.round(Number(row.final_score));
                return (
                  <tr key={row.interview_id} className="border-b border-line align-middle last:border-0">
                    <td className="px-4 py-3.5">
                      {/* Their record on the Applicants page. By id: an address in a
                          URL ends up in browser history and proxy logs. */}
                      <Link
                        to={`${APPLICANTS_PATH}?applicant=${encodeURIComponent(row.applicant_id)}`}
                        title={`Open ${row.full_name} in Applicants`}
                        className="inline-block text-[0.88rem] font-bold text-ink underline-offset-2 hover:text-violet-deep hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet"
                      >
                        {row.full_name}
                      </Link>
                      <RoleLine apiKey={row.role} className="mt-0.5" />
                      {row.email ? (
                        <EmailLink
                          applicantId={row.applicant_id}
                          name={row.full_name}
                          email={row.email}
                          className="mt-0.5 block break-all text-[0.78rem] text-muted lg:hidden"
                        />
                      ) : null}
                    </td>
                    <td className="hidden px-4 py-3.5 text-[0.84rem] text-body lg:table-cell">
                      {row.email ? (
                        <EmailLink
                          applicantId={row.applicant_id}
                          name={row.full_name}
                          email={row.email}
                          className="break-all"
                        />
                      ) : (
                        <span className="text-muted">—</span>
                      )}
                    </td>
                    <td className="px-4 py-3.5 text-[0.9rem] font-bold tabular">
                      {score == null ? (
                        <span className="text-muted">—</span>
                      ) : (
                        <span className={SCORE_TONES[gradeFor(score).tone]}>{score}%</span>
                      )}
                    </td>
                    <td className="hidden px-4 py-3.5 sm:table-cell">
                      <Pill kind="approved">Attended</Pill>
                      {row.interview_at ? (
                        <span className="mt-1 block whitespace-nowrap text-[0.76rem] text-muted">
                          {formatDateTime(row.interview_at)}
                        </span>
                      ) : null}
                    </td>
                    <td className="px-4 py-3.5">
                      <div className="flex gap-1.5">
                        <button
                          type="button"
                          onClick={() => onDecide(row, true)}
                          aria-label={`Select ${row.full_name}`}
                          title="Selected"
                          className={cn(DECIDE_BUTTON, 'bg-emerald-600')}
                        >
                          <Icon name="check" size={16} strokeWidth={2.6} />
                        </button>
                        <button
                          type="button"
                          onClick={() => onDecide(row, false)}
                          aria-label={`Do not select ${row.full_name}`}
                          title="Not selected"
                          className={cn(DECIDE_BUTTON, 'bg-danger')}
                        >
                          <Icon name="close" size={16} strokeWidth={2.6} />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {pages > 1 ? (
          <nav
            className="flex items-center justify-between gap-2 border-t border-line px-4 py-3 text-[0.84rem] text-muted"
            aria-label="Awaiting decision pages"
          >
            <Button variant="secondary" size="sm" disabled={page <= 1 || loading} onClick={() => onPage(page - 1)}>
              Previous
            </Button>
            <span>
              Page {page} of {pages}
            </span>
            <Button variant="secondary" size="sm" disabled={page >= pages || loading} onClick={() => onPage(page + 1)}>
              Next
            </Button>
          </nav>
        ) : null}
      </div>
    </section>
  );
}

const STAT_TONES = {
  violet: 'text-violet',
  warn: 'text-warn',
  info: 'text-info',
  ok: 'text-ok',
  ink: 'text-ink',
};

/** What the Documents column says for each stage. */
function DocumentsCell({ row }) {
  switch (row.stage) {
    case 'selected':
      return <Pill kind="pending">Awaiting</Pill>;
    case 'documents_submitted':
      return <Pill kind="submitted">Submitted</Pill>;
    case 'not_selected':
      return (
        <>
          <Pill kind="danger">Not selected</Pill>
          {/* The reason, where there is one. Shown here and nowhere a
              candidate can reach — it is never emailed. */}
          {row.not_selected_reason ? (
            <span className="mt-1 block text-[0.78rem] text-muted">
              {row.not_selected_note || row.not_selected_reason.replace(/_/g, ' ')}
            </span>
          ) : null}
        </>
      );
    default:
      // documents_approved and every stage after it.
      return <Pill kind="approved">Approved</Pill>;
  }
}

function ContractCell({ stage, contract }) {
  const status = contract?.status;
  if (status === 'signed' || stage === 'contract_signed' || stage === 'hired') return <Pill kind="signed">Signed</Pill>;
  if (status === 'viewed') return <Pill kind="sent">Opened</Pill>;
  if (status === 'sent' || stage === 'contract_sent') return <Pill kind="sent">Sent</Pill>;
  if (status === 'expired') return <span className="text-[0.82rem] font-semibold text-amber-700">Link expired</span>;
  if (status === 'withdrawn') return <span className="text-[0.82rem] text-muted">Withdrawn</span>;
  return <span className="text-muted">—</span>;
}

// Opening a record is logged as a read of somebody's bank details, and a
// candidate who was not selected has none to read — so their row does not
// open. The reason is already in the row.
const canOpen = (row) => row.stage !== 'not_selected';

export function OnboardingPage() {
  const [data, setData] = useState(null);
  const [tab, setTab] = useState('all');
  // One role's hires, or every role. The server filters, so the stage counts
  // above and the list below are always about the same people.
  const [role, setRole] = useRoleParam();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  // The onboarding record being looked at, or null. Held as an id rather than
  // the row, so the panel fetches the full record itself — the row in this
  // list deliberately does not carry one.
  const [openId, setOpenId] = useState(() => {
    // ?open=<id> opens one record directly: how a contract links back here.
    const id = new URLSearchParams(window.location.search).get('open');
    return id && /^[0-9a-f-]{36}$/i.test(id) ? id : null;
  });
  // Each row's latest contract, keyed by onboarding id.
  const [contracts, setContracts] = useState({});
  // { applicant, selected } while the Selected / Not selected dialog is open.
  const [deciding, setDeciding] = useState(null);
  // The page of the "Awaiting decision" list. A role chip starts it again at 1.
  const [awaitingPage, setAwaitingPage] = useState(1);
  const chooseRole = (next) => {
    setAwaitingPage(1);
    setRole(next);
  };

  usePageMeta({ title: 'Onboarding — Beacon Legal Group' });

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      // A single stage is filtered by the server, so a tab is right however
      // long the pipeline gets. "All" is the pipeline — everyone selected —
      // so Not selected is left to its own tab.
      const next = await adminOnboarding(tab === 'all' ? null : tab, role, awaitingPage);
      setData(next);
      // Second, and never in the way: a failure leaves the columns as "—".
      const ids = (next?.candidates ?? []).map((row) => row.id);
      if (ids.length) {
        adminLatestOnboardingContracts(ids).then(
          (out) => setContracts(out.contracts ?? {}),
          () => setContracts({}),
        );
      }
    } catch (failure) {
      setError(failure.message);
    } finally {
      setLoading(false);
    }
  }, [tab, role, awaitingPage]);

  useEffect(() => {
    load();
  }, [load]);

  const counts = data?.counts ?? {};
  const pipelineTotal = PIPELINE.reduce((n, key) => n + (counts[key] ?? 0), 0);
  const countOf = (key) =>
    key === 'all' || key === 'pipeline' ? pipelineTotal : counts[key] ?? 0;

  const rows = (data?.candidates ?? []).filter(
    (row) => tab !== 'all' || row.stage !== 'not_selected',
  );
  const tabLabel = TABS.find((t) => t.key === tab)?.label;

  return (
    <AdminShell
      current="onboarding"
      title="Onboarding"
      subtitle="Track selected candidates through to hire"
    >
      {/* Not offered by a server that cannot filter by role. */}
      {!data || 'role' in data ? <RoleChips value={role} onChange={chooseRole} className="mb-5" /> : null}

      <section
        className="mb-7 grid grid-cols-2 gap-3.5 sm:grid-cols-3 xl:grid-cols-6"
        aria-label="Pipeline totals"
      >
        {STATS.map((s) => (
          <div key={s.key} className="rounded-panel border border-line bg-white px-4 py-[18px]">
            <span className="block text-[0.75rem] font-medium text-muted">{s.label}</span>
            <b
              className={cn(
                'mt-1.5 block text-[1.75rem] font-extrabold leading-none tracking-tight tabular',
                STAT_TONES[s.tone],
              )}
            >
              {countOf(s.key)}
            </b>
          </div>
        ))}
      </section>

      {/* The filters. Toggle buttons rather than tabs: they narrow one list,
          they do not swap between panels. */}
      <div className="mb-5 flex flex-wrap gap-1.5" role="group" aria-label="Filter by stage">
        {TABS.map((t) => {
          const on = tab === t.key;
          return (
            <button
              key={t.key}
              type="button"
              aria-pressed={on}
              onClick={() => setTab(t.key)}
              className={cn(
                'rounded-lg border-[1.5px] px-4 py-2 text-[0.8rem] font-semibold transition-colors',
                'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet',
                on
                  ? 'border-ink bg-ink text-white'
                  : 'border-line bg-white text-body hover:border-violet-soft',
              )}
            >
              {t.label}
              <span className="ml-1.5 inline-block min-w-[1.25rem] text-center font-extrabold tabular">
                {countOf(t.key)}
              </span>
            </button>
          );
        })}
      </div>

      {error ? (
        <p role="alert" className="mb-4 rounded-panel bg-red-50 px-4 py-3 text-[0.88rem] font-semibold text-danger">
          {error}{' '}
          <Button variant="secondary" size="sm" onClick={load} className="ml-2">
            Try again
          </Button>
        </p>
      ) : null}

      <div className="overflow-hidden rounded-panel border border-line bg-white">
        {loading && !data ? (
          <p className="px-5 py-10 text-center text-[0.88rem] text-muted">Loading…</p>
        ) : rows.length === 0 ? (
          <EmptyState
            icon="briefcase"
            title={tab === 'all' ? 'Nobody has been selected yet' : `Nobody at “${tabLabel}”`}
            body={
              tab === 'all'
                ? 'When a candidate who attended is marked Selected above, they appear here.'
                : 'Choose All to see the rest of the pipeline.'
            }
          />
        ) : (
          /* The table scrolls inside its own container: the page body must
             never scroll sideways. */
          <div className="overflow-x-auto">
            <table className="w-full min-w-[60rem] border-collapse text-left">
              <thead>
                <tr className="border-b border-line bg-lav-soft text-[0.72rem] uppercase tracking-[0.04em] text-muted">
                  <th scope="col" className="px-4 py-3 font-semibold">Candidate</th>
                  <th scope="col" className="px-4 py-3 font-semibold">Email</th>
                  <th scope="col" className="px-4 py-3 font-semibold">Selected</th>
                  <th scope="col" className="px-4 py-3 font-semibold">Documents</th>
                  <th scope="col" className="px-4 py-3 font-semibold">Contract</th>
                  <th scope="col" className="px-4 py-3 font-semibold">Start date</th>
                  <th scope="col" className="px-4 py-3 font-semibold">Actions</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const openable = canOpen(row);
                  const open = () => setOpenId(row.id);
                  return (
                    <tr
                      key={row.id}
                      // The whole row opens the record for a mouse, as the
                      // design has it. The name below is the same action as a
                      // real button, so a keyboard reaches it too.
                      onClick={openable ? open : undefined}
                      className={cn(
                        'border-b border-line align-middle last:border-0',
                        openable && 'cursor-pointer hover:bg-lav-soft',
                      )}
                    >
                      <td className="px-4 py-3.5">
                        {openable ? (
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              open();
                            }}
                            className="text-left text-[0.88rem] font-bold text-ink hover:text-violet-deep focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet"
                            aria-label={`Open ${row.full_name}'s onboarding record`}
                          >
                            {row.full_name}
                          </button>
                        ) : (
                          <span className="text-[0.88rem] font-bold text-ink">{row.full_name}</span>
                        )}
                        <RoleLine apiKey={row.role} className="mt-0.5" />
                      </td>
                      <td className="px-4 py-3.5 text-[0.84rem]">
                        <EmailLink
                          applicantId={row.applicant_id}
                          name={row.full_name}
                          email={row.email}
                          className="whitespace-nowrap text-body"
                        />
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5 text-[0.86rem] text-body">
                        {row.decided_at ? formatDate(row.decided_at) : '—'}
                        {/* Who decided — a column of its own before, kept here
                            so the list still answers it at a glance. */}
                        {row.decided_by_email ? (
                          <span className="block text-[0.74rem] text-muted">by {row.decided_by_email}</span>
                        ) : null}
                      </td>
                      <td className="px-4 py-3.5">
                        <DocumentsCell row={row} />
                      </td>
                      <td className="px-4 py-3.5 text-[0.86rem]">
                        <ContractCell stage={row.stage} contract={contracts[row.id]} />
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5 text-[0.86rem] text-body">
                        {contracts[row.id]?.commencement_date && contracts[row.id].status !== 'withdrawn'
                          ? formatDate(`${contracts[row.id].commencement_date}T12:00:00Z`)
                          : <span className="text-muted">—</span>}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5">
                        {row.stage === 'documents_submitted' ? (
                          <Button
                            size="sm"
                            onClick={(event) => {
                              event.stopPropagation();
                              open();
                            }}
                          >
                            Review docs
                          </Button>
                        ) : row.stage === 'selected' ? (
                          <span className="text-[0.78rem] text-muted">
                            Link sent {row.decided_at ? formatDate(row.decided_at) : ''}
                          </span>
                        ) : row.stage === 'documents_approved' || row.stage === 'contract_signed' ? (
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={(event) => {
                              event.stopPropagation();
                              open();
                            }}
                          >
                            {row.stage === 'documents_approved' ? 'Send contract' : 'Mark hired'}
                          </Button>
                        ) : row.stage === 'hired' ? (
                          <Pill kind="hired">Hired</Pill>
                        ) : (
                          <span className="text-[0.86rem] text-muted">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <p className="mt-4 text-[0.8rem] leading-relaxed text-muted">
        Open a candidate to approve their documents, send their contract and mark them hired.
        Every contract is also on the Contracts page.
      </p>

      {/* Below the pipeline, as asked (4 Dec 2026): the selected candidates come
          first, the ones still to decide on after them. */}
      <AwaitingDecision
        rows={data?.awaiting ?? []}
        total={data?.awaitingTotal ?? data?.awaiting?.length ?? 0}
        // The server's page, which may be an earlier one if the asked-for page
        // emptied after a decision.
        page={data?.awaitingPage ?? 1}
        // A server that does not page sends the whole list: one page of it.
        pageSize={data?.awaitingPageSize ?? Infinity}
        loading={loading}
        onPage={setAwaitingPage}
        onDecide={(row, selected) =>
          setDeciding({
            selected,
            applicant: {
              id: row.applicant_id,
              interviewId: row.interview_id,
              fullName: row.full_name,
              roleTitle: roleOf(row.role)?.title,
            },
          })
        }
      />

      {deciding ? (
        <HireDecisionModal
          applicant={deciding.applicant}
          selected={deciding.selected}
          onClose={() => setDeciding(null)}
          onDone={() => {
            setDeciding(null);
            // Selected moves them into the pipeline; either way they leave
            // the list above. The server is the one that knows.
            load();
          }}
        />
      ) : null}

      {openId ? (
        <OnboardingDetail
          id={openId}
          onClose={() => {
            setOpenId(null);
            // Opened from a link: closing it must not reopen it on refresh.
            if (window.location.search.includes('open=')) window.history.replaceState(null, '', window.location.pathname);
          }}
          // A decision changes a stage, so the totals and the list behind the
          // panel are now wrong. Reloaded without the skeleton, so the panel
          // does not sit over a flashing page.
          onChanged={load}
        />
      ) : null}
    </AdminShell>
  );
}

export default OnboardingPage;
