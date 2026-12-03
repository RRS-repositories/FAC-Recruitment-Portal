import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Icon } from '@/components/ui/Icon';
import { adminContractsSetup, adminMarkHired, adminOnboardingContracts, adminSendOnboardingContract } from '@/lib/api';
import { formatDate, formatDateTime } from '@/lib/format';
import { NewContractForm } from './NewContractModal';
import { STATUS, readinessProblems } from './contractFields';

/**
 * The contract section of a hire's onboarding record.
 *
 *   documents in        -> "Approve & send contract" (one step: both or neither)
 *   documents approved  -> "Send contract"
 *   contract signed     -> "Mark as hired"
 *
 * and, whatever the stage, the hire's latest contract with a way into it on
 * the Contracts page (resend, withdraw, files).
 *
 * While the documents are in and the role has a contract, this section holds
 * the dialog's decision: one green "Approve & send contract" beside "Request
 * resubmission" (the dialog's own reason box, through onRequestResubmit). It
 * tells the dialog what it is offering through onNext, so the dialog drops its
 * separate "Approve documents" -- kept only for a role with no contract. When a
 * contract cannot be sent the green button stays, greyed, with why beneath.
 *
 * The send
 * form is the Contracts page's own, shown inline -- a dialog inside a dialog
 * would fight over Escape and focus -- with the email fixed to the
 * applicant's.
 */

const STAGES = new Set(['documents_submitted', 'documents_approved', 'contract_sent', 'contract_signed', 'hired']);

/**
 * While the link is on screen, the dialog around this must not close: the
 * link is shown once. Escape and backdrop clicks are stopped at the window,
 * before the dialog's own listeners see them.
 */
function useHoldOpen(active) {
  useEffect(() => {
    if (!active) return undefined;
    const onKey = (event) => {
      if (event.key === 'Escape') event.stopPropagation();
    };
    const onDown = (event) => {
      if (event.target instanceof Element && event.target.getAttribute('role') === 'dialog') event.stopPropagation();
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('mousedown', onDown, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('mousedown', onDown, true);
    };
  }, [active]);
}

export function OnboardingContractPanel({ record, onChanged, onNext, onRequestResubmit, asking = false, busy: outerBusy = false }) {
  const id = record?.id;
  const relevant = STAGES.has(record?.stage);

  const [data, setData] = useState(null);
  const [setup, setSetup] = useState(null);
  const [error, setError] = useState('');
  const [composing, setComposing] = useState(false);
  const [hold, setHold] = useState(false);
  const [busy, setBusy] = useState(false);
  useHoldOpen(hold);

  const load = useCallback(async () => {
    setError('');
    try {
      const [hire, settings] = await Promise.all([adminOnboardingContracts(id), adminContractsSetup()]);
      setData(hire);
      setSetup(settings);
      onNext?.(hire?.next ?? null);
    } catch (failure) {
      setError(failure.message);
      // Unknown: the dialog falls back to its own Approve documents, so a
      // failed load never leaves the manager without a way to decide.
      onNext?.(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // Reloaded when the stage changes underneath (Approve documents pressed).
  useEffect(() => {
    if (relevant && id && !composing) load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, record?.stage, relevant]);

  const heading = (
    <h3 id="hire-contract-heading" className="mb-3 text-[0.8rem] font-bold uppercase tracking-[0.05em] text-ink">
      Contract
    </h3>
  );

  // Before the documents are in there is nothing to send yet.
  if (!relevant) {
    return (
      <section className="mt-6" aria-labelledby="hire-contract-heading">
        {heading}
        <p className="text-[0.88rem] text-muted">Not sent. A contract can be sent once the documents are in.</p>
      </section>
    );
  }

  const latest = data?.contracts?.[0] ?? null;
  const next = data?.next ?? null;
  const notReady = setup?.readiness?.converter || setup?.readiness?.evidence;
  const blockers = readinessProblems(setup?.readiness).filter((p) => p.tone !== 'warn');
  const canSend = setup?.canSend && !notReady;
  const approve = next === 'approve_and_send';

  const finish = async () => {
    setComposing(false);
    setHold(false);
    await load();
    await onChanged?.();
  };

  const hire = async () => {
    setBusy(true);
    setError('');
    try {
      await adminMarkHired(id);
      await finish();
    } catch (failure) {
      setError(failure.message);
      if (failure.status === 409) await load();
    } finally {
      setBusy(false);
    }
  };

  const status = latest ? STATUS[latest.status] ?? { label: latest.status, tone: 'quiet' } : null;

  return (
    <section className="mt-6" aria-labelledby="hire-contract-heading">
      {heading}

      {error ? (
        <p role="alert" className="mt-2 rounded-panel bg-red-50 px-4 py-3 text-[0.86rem] font-semibold text-danger">
          {error}
        </p>
      ) : null}

      {!data && !error ? <p className="mt-2 text-[0.86rem] text-muted">Loading…</p> : null}

      {latest ? (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[0.86rem] text-body">
          <Badge tone={status.tone}>{status.label}</Badge>
          <span>
            {latest.signed_at
              ? `Signed ${formatDateTime(latest.signed_at)}`
              : latest.withdrawn_at
                ? `Withdrawn ${formatDateTime(latest.withdrawn_at)}`
                : `Sent ${formatDateTime(latest.sent_at)}`}
          </span>
          {latest.commencement_date ? (
            <span className="text-muted">Starts {formatDate(`${latest.commencement_date}T12:00:00Z`)}</span>
          ) : null}
          <Link
            to={`/admin/contracts?contract=${encodeURIComponent(latest.id)}`}
            className="inline-flex min-h-[44px] items-center gap-1 font-semibold text-violet-deep underline-offset-2 hover:underline"
          >
            Open contract #{latest.id}
            <Icon name="arrowRight" size={14} aria-hidden="true" />
          </Link>
        </div>
      ) : data && !composing && (next === 'send' || next === 'approve_and_send') ? (
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-line py-2.5">
          <span className="text-[0.84rem] font-medium text-muted">Status</span>
          <span className="text-right text-[0.86rem] font-semibold text-ink">Not sent</span>
        </div>
      ) : null}

      {data?.reason && (record.stage === 'documents_submitted' || record.stage === 'documents_approved') ? (
        <p className="mt-2 text-[0.86rem] text-muted">{data.reason}</p>
      ) : null}

      {data && next === 'send' && !composing
        ? blockers.map((p) => (
          <p key={p.text} className="mt-2 rounded-panel border-l-4 border-amber-400 bg-amber-50 px-4 py-3 text-[0.84rem] text-body">
            {p.text}
          </p>
        ))
        : null}

      {data && setup && !setup.canSend && next === 'send' ? (
        <p className="mt-2 text-[0.84rem] text-muted">Contracts are sent from a named account. Sign in with your own to send one.</p>
      ) : null}

      {composing && setup ? (
        <div className="mt-3 rounded-panel border border-line p-4">
          <NewContractForm
            setup={setup}
            titleId="hire-contract-form-title"
            title={approve ? 'Approve documents & send contract' : 'Send contract'}
            sendLabel={approve ? 'Approve documents & send' : 'Send to candidate'}
            prefill={{ contractor_name: record.fullName ?? '', contractor_email: record.email ?? '' }}
            locked={['contractor_email']}
            sendWith={(_templateKey, fields) => adminSendOnboardingContract(id, fields, { approve })}
            onHoldChange={setHold}
            // The record behind moves on at once (its own Approve button
            // goes); this form stays mounted, so the link stays on screen.
            onSent={() => onChanged?.()}
            onClose={finish}
          />
        </div>
      ) : approve && data && setup ? (
        asking ? null : (
          <>
            <div className="mt-5 flex flex-wrap gap-2.5">
              <Button
                variant="success"
                onClick={() => setComposing(true)}
                disabled={!canSend || outerBusy}
                aria-describedby={canSend ? undefined : 'hire-contract-blocked'}
                className="flex-1"
              >
                <Icon name="check" size={16} aria-hidden="true" />
                Approve &amp; send contract
              </Button>
              <Button variant="caution" onClick={() => onRequestResubmit?.()} disabled={outerBusy}>
                Request resubmission
              </Button>
            </div>
            {canSend ? null : (
              <div id="hire-contract-blocked" className="mt-2 space-y-1.5">
                {setup.canSend ? (
                  blockers.map((p) => (
                    <p key={p.text} className="rounded-panel border-l-4 border-amber-400 bg-amber-50 px-4 py-3 text-[0.84rem] text-body">
                      {p.text}
                    </p>
                  ))
                ) : (
                  <p className="text-[0.84rem] text-muted">
                    Contracts are sent from a named account. Sign in with your own to approve and send.
                  </p>
                )}
              </div>
            )}
          </>
        )
      ) : (
        <div className="mt-3 flex flex-wrap gap-2">
          {next === 'send' && canSend ? (
            <Button size="sm" onClick={() => setComposing(true)}>
              <Icon name="file" size={15} aria-hidden="true" />
              Send contract
            </Button>
          ) : null}
          {next === 'hire' && setup?.canSend ? (
            <Button size="sm" onClick={hire} disabled={busy}>
              <Icon name="check" size={15} aria-hidden="true" />
              {busy ? 'Saving…' : 'Mark as hired'}
            </Button>
          ) : null}
        </div>
      )}
    </section>
  );
}

export default OnboardingContractPanel;
