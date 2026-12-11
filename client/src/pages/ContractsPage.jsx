import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { AdminShell } from '@/components/layout/AdminShell';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { Icon } from '@/components/ui/Icon';
import { TextInput } from '@/components/ui/Field';
import { AdminSignIn } from '@/features/dashboard/AdminSignIn';
import { ContractDetail } from '@/features/contracts/ContractDetail';
import { ContractSettings } from '@/features/contracts/ContractSettings';
import { RoleChips, ROLE_OPTIONS, useRoleParam } from '@/components/ui/RoleChips';
import { NewContractModal } from '@/features/contracts/NewContractModal';
import { FILTERS, STATUS, readinessProblems } from '@/features/contracts/contractFields';
import { adminContracts, adminContractsSetup, adminSignOut, getAdminToken } from '@/lib/api';
import { formatDate, formatDateTime } from '@/lib/format';
import { usePageMeta } from '@/hooks/usePageMeta';
import { cn } from '@/lib/cn';

/**
 * Contracts -- send a Contract for Services, see where each one is, and keep
 * the settings every contract is built from.
 *
 * Standalone for now: a contract is sent to any name and email typed here.
 * Connecting it to onboarding's "Approve & send contract" is a later phase,
 * and adds a way in rather than changing this screen.
 *
 * The status shown is the effective one: a contract whose link has run out
 * reads as Expired even before anything has swept it, because that is the
 * truth the candidate sees.
 */

const STAT_TONES = { default: 'text-ink', ok: 'text-ok', warn: 'text-warn', brand: 'text-violet-deep' };

function Stat({ label, value, tone = 'default', onClick, active }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        'rounded-[14px] bg-white px-5 py-[22px] text-left shadow-stat transition-shadow hover:shadow-lift',
        'focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet',
        active && 'ring-2 ring-violet',
      )}
    >
      <span className="block text-[0.8rem] font-medium text-muted">{label}</span>
      <b className={cn('mt-2 block text-[1.7rem] font-black leading-none tabular', STAT_TONES[tone])}>{value}</b>
    </button>
  );
}

const BANNER = {
  danger: 'border-red-400 bg-red-50',
  warn: 'border-amber-400 bg-amber-50',
};

/** "Expires in 3 days", "Expired", or the signing date -- whichever matters for this row. */
function whenText(row) {
  if (row.status === 'signed' && row.signed_at) return `Signed ${formatDate(row.signed_at)}`;
  if (row.status === 'withdrawn' && row.withdrawn_at) return `Withdrawn ${formatDate(row.withdrawn_at)}`;
  if (row.status === 'expired') return `Link ran out ${formatDate(row.token_expires_at)}`;
  const days = Math.ceil((new Date(row.token_expires_at) - Date.now()) / 86_400_000);
  return days <= 1 ? 'Link expires within a day' : `Link expires in ${days} days`;
}

export function ContractsPage() {
  usePageMeta({ title: 'Contracts — Beacon Legal Group' });

  const [signedIn, setSignedIn] = useState(() => Boolean(getAdminToken()));
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') === 'settings' ? 'settings' : 'contracts';
  // The role chips, kept in the URL (?role=) with the tab.
  const [role, setRole] = useRoleParam();

  const [setup, setSetup] = useState(null);
  const [data, setData] = useState(null);
  const [filter, setFilter] = useState(null);
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [composing, setComposing] = useState(null); // null | { prefill }
  // ?contract=<id> opens one directly -- how an onboarding record links here.
  const [openId, setOpenId] = useState(() => (/^[1-9][0-9]{0,18}$/.test(params.get('contract') ?? '') ? params.get('contract') : null));
  const closeDetail = () => {
    setOpenId(null);
    if (params.has('contract')) {
      const rest = new URLSearchParams(params);
      rest.delete('contract');
      setParams(rest, { replace: true });
    }
  };

  const signOut = useCallback(() => {
    adminSignOut();
    setSignedIn(false);
  }, []);

  const loadSetup = useCallback(async () => {
    try {
      setSetup(await adminContractsSetup());
    } catch (failure) {
      if (failure.status === 401) signOut();
      else setError(failure.message);
    }
  }, [signOut]);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setData(await adminContracts({ filter, q: query, page, role }));
    } catch (failure) {
      if (failure.status === 401) signOut();
      else setError(failure.message);
    } finally {
      setLoading(false);
    }
  }, [filter, query, page, role, signOut]);

  useEffect(() => {
    if (signedIn) loadSetup();
  }, [signedIn, loadSetup]);
  useEffect(() => {
    if (signedIn) load();
  }, [signedIn, load]);

  // Typing searches after a pause, not on every keystroke.
  useEffect(() => {
    const t = setTimeout(() => {
      setQuery(search.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(t);
  }, [search]);

  if (!signedIn) return <AdminSignIn onSignedIn={() => setSignedIn(true)} />;

  const counts = data?.counts ?? {};
  const rows = data?.contracts ?? [];
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const problems = readinessProblems(setup?.readiness);
  const blocked = Boolean(setup?.readiness?.converter || setup?.readiness?.evidence);
  const templateKey = setup?.templates?.[0]?.key ?? 'sales_sa';

  const newButton = setup?.canSend ? (
    <Button size="sm" onClick={() => setComposing({ prefill: null })} disabled={blocked}>
      <Icon name="plus" size={16} aria-hidden="true" />
      New contract
    </Button>
  ) : null;

  // The role stays chosen across the two views.
  const switchTab = (next) =>
    setParams({ ...(next === 'settings' ? { tab: 'settings' } : {}), ...(role ? { role } : {}) }, { replace: true });

  // Contract settings: Default is what every role shares (signatory, company);
  // a role is its own terms -- those of the template it is sent. Only roles
  // that have a contract get a chip.
  const contractRoles = [...new Set((setup?.templates ?? []).flatMap((t) => t.roles ?? []))];
  const settingsRole = contractRoles.includes(role) ? role : null;
  const roleTemplate = settingsRole ? setup?.templates?.find((t) => (t.roles ?? []).includes(settingsRole)) : null;
  const roleLabel = ROLE_OPTIONS.find((r) => r.apiKey === settingsRole)?.label;
  const chooseRole = (next) => {
    setRole(next);
    setPage(1);
  };

  return (
    <AdminShell
      current="contracts"
      title="Contracts"
      subtitle="Send a Contract for Services and follow it through to signature"
      onSignOut={signOut}
      actions={tab === 'contracts' ? newButton : null}
      loading={!setup && !error}
    >
      <div className="mb-5 flex gap-1 rounded-control bg-white p-1 shadow-card sm:inline-flex" role="group" aria-label="Contracts views">
        {[
          ['contracts', 'Contracts'],
          ['settings', 'Contract settings'],
        ].map(([key, label]) => (
          <button
            key={key}
            type="button"
            aria-pressed={tab === key}
            onClick={() => switchTab(key)}
            className={cn(
              'min-h-[44px] flex-1 rounded-[8px] px-4 text-[0.88rem] font-semibold transition-colors',
              tab === key ? 'bg-lav text-violet-deep' : 'text-muted hover:text-ink',
            )}
          >
            {label}
          </button>
        ))}
      </div>

      {problems.length ? (
        <div className="mb-5 grid gap-2">
          {problems.map((p) => (
            <p key={p.text} className={cn('flex items-start gap-2 rounded-panel border-l-4 px-4 py-3 text-[0.86rem] text-body', BANNER[p.tone])}>
              <Icon name="alert" size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
              {p.text}
            </p>
          ))}
        </div>
      ) : null}

      {setup && !setup.canSend ? (
        <p className="mb-5 rounded-panel border-l-4 border-amber-400 bg-amber-50 px-4 py-3 text-[0.86rem] text-body">
          You are signed in with the setup login. Contracts record who sent them, so sign in with your own account to send
          one.
        </p>
      ) : null}

      {error ? (
        <p role="alert" className="mb-4 rounded-panel bg-red-50 px-4 py-3 text-[0.88rem] font-semibold text-danger">
          {error}{' '}
          <Button variant="secondary" size="sm" onClick={() => { loadSetup(); load(); }} className="ml-2">
            Try again
          </Button>
        </p>
      ) : null}

      {tab === 'settings' && setup ? (
        <>
          <RoleChips value={settingsRole} onChange={chooseRole} allLabel="Default" only={contractRoles} className="mb-4" />
          {settingsRole && roleTemplate ? (
            <>
              <p className="mb-4 text-[0.86rem] leading-relaxed text-muted">
                The terms prefilled on a {roleLabel} contract ({roleTemplate.label}). Who signs and the company
                details are shared by every role &mdash; they are under <b className="font-semibold text-ink">Default</b>.
              </p>
              <ContractSettings
                key={roleTemplate.key}
                specs={setup.fields}
                templateKey={roleTemplate.key}
                canEdit={setup.canEditSettings}
                onChanged={loadSetup}
                sections={['terms']}
                termsTitle={`Terms for ${roleLabel}`}
              />
            </>
          ) : (
            <>
              <p className="mb-4 text-[0.86rem] leading-relaxed text-muted">
                Shared by every role&rsquo;s contracts. Each role&rsquo;s own terms are under its chip above.
              </p>
              <ContractSettings
                specs={setup.fields}
                templateKey={templateKey}
                canEdit={setup.canEditSettings}
                onChanged={loadSetup}
                sections={['signatory', 'company']}
              />
            </>
          )}
        </>
      ) : null}

      {tab === 'contracts' ? (
        <>
          {/* Not offered by a server that cannot filter by role. */}
          {!data || 'role' in data ? <RoleChips value={role} onChange={chooseRole} className="mb-4" /> : null}
          <section className="mb-5 grid grid-cols-2 gap-3.5 md:grid-cols-4" aria-label="Contract totals">
            {FILTERS.map((f) => (
              <Stat
                key={f.key}
                label={f.label}
                value={counts[f.key] ?? 0}
                tone={f.tone}
                active={filter === f.key}
                onClick={() => {
                  setFilter(filter === f.key ? null : f.key);
                  setPage(1);
                }}
              />
            ))}
          </section>

          <div className="overflow-hidden rounded-panel bg-white shadow-card">
            <div className="flex flex-col gap-2 border-b border-line px-4 py-3 sm:flex-row sm:items-center sm:px-5">
              <label htmlFor="contract-search" className="sr-only">Search by name or email</label>
              <TextInput
                id="contract-search"
                type="search"
                placeholder="Search by name or email"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                className="py-2.5 sm:max-w-xs"
              />
              {filter ? (
                <span className="flex items-center gap-2 text-[0.84rem] text-muted sm:ml-auto">
                  Showing <strong className="text-ink">{FILTERS.find((f) => f.key === filter)?.label}</strong> only
                  <Button variant="secondary" size="sm" onClick={() => setFilter(null)}>Show all</Button>
                </span>
              ) : null}
            </div>

            {loading && !data ? (
              <p className="px-5 py-10 text-center text-[0.88rem] text-muted">Loading…</p>
            ) : rows.length === 0 ? (
              <EmptyState
                icon="file"
                title={filter || query ? 'No contracts match' : 'No contracts yet'}
                body={
                  filter || query
                    ? 'Clear the search or the filter to see the rest.'
                    : 'Contracts you send appear here, with where each one has got to.'
                }
                action={!filter && !query ? newButton : null}
              />
            ) : (
              /* The table scrolls inside its own box: the page never scrolls sideways. */
              <div className="relative overflow-x-auto">
                <table className="w-full min-w-[44rem] border-collapse text-left">
                  <thead>
                    <tr className="border-b border-line text-[0.74rem] uppercase tracking-[0.06em] text-muted">
                      <th scope="col" className="px-5 py-3 font-semibold">Candidate</th>
                      <th scope="col" className="px-3 py-3 font-semibold">Status</th>
                      <th scope="col" className="px-3 py-3 font-semibold">Sent</th>
                      <th scope="col" className="px-3 py-3 font-semibold">Where it stands</th>
                      <th scope="col" className="px-5 py-3 text-right font-semibold"><span className="sr-only">Open</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => {
                      const s = STATUS[row.status] ?? { label: row.status, tone: 'quiet' };
                      return (
                        <tr key={row.id} className="border-b border-line align-top last:border-0">
                          <td className="px-5 py-4">
                            <span className="block font-semibold text-ink">{row.candidate_name}</span>
                            <span className="block break-all text-[0.8rem] text-muted">{row.candidate_email}</span>
                          </td>
                          <td className="px-3 py-4"><Badge tone={s.tone}>{s.label}</Badge></td>
                          <td className="px-3 py-4 text-[0.84rem] text-body">
                            {formatDateTime(row.sent_at)}
                            {row.sent_by_email ? <span className="block text-[0.78rem] text-muted">{row.sent_by_email}</span> : null}
                          </td>
                          <td className="px-3 py-4 text-[0.84rem] text-body">{whenText(row)}</td>
                          <td className="px-5 py-4 text-right">
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => setOpenId(row.id)}
                              aria-label={`Open the contract for ${row.candidate_name}`}
                            >
                              Open
                            </Button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {pages > 1 ? (
              <nav className="flex items-center justify-between gap-2 border-t border-line px-5 py-3 text-[0.84rem] text-muted" aria-label="Pages">
                <Button variant="secondary" size="sm" disabled={page <= 1 || loading} onClick={() => setPage(page - 1)}>Previous</Button>
                <span>Page {page} of {pages}</span>
                <Button variant="secondary" size="sm" disabled={page >= pages || loading} onClick={() => setPage(page + 1)}>Next</Button>
              </nav>
            ) : null}
          </div>

          <p className="mt-4 px-1 text-[0.8rem] leading-relaxed text-muted">
            {counts.all ? `${counts.all} contract${counts.all === 1 ? '' : 's'} in all. ` : ''}
            Contracts are kept permanently and cannot be deleted. Sending from an onboarding record arrives with a later
            phase.
          </p>
        </>
      ) : null}

      {composing && setup ? (
        <NewContractModal
          setup={setup}
          prefill={composing.prefill}
          onClose={() => setComposing(null)}
          onSent={() => load()}
        />
      ) : null}

      {openId ? (
        <ContractDetail
          id={openId}
          onClose={closeDetail}
          onChanged={load}
          onSendAgain={
            setup?.canSend && !blocked
              ? (fields) => {
                  closeDetail();
                  setComposing({ prefill: fields });
                }
              : undefined
          }
        />
      ) : null}
    </AdminShell>
  );
}

export default ContractsPage;
