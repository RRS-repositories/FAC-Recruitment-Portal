import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Icon } from '@/components/ui/Icon';
import { Field, TextArea } from '@/components/ui/Field';
import { adminContract, adminContractPdf, adminResendContract, adminVerifyContract, adminWithdrawContract } from '@/lib/api';
import { formatDate, formatDateTime } from '@/lib/format';
import { EMAIL_LABEL, EVENT_LABEL, STATUS, emailState, eventNote, readinessProblems } from './contractFields';
import { LinkOnce } from './LinkOnce';

const EMAIL_TONE = { ok: 'text-ok', danger: 'text-danger', warn: 'text-amber-700', info: 'text-muted' };
const FILE_LABEL = { 'unsigned.pdf': 'Contract as sent', 'signed.pdf': 'Signed contract', 'signature.png': 'Signature image' };

function Row({ label, children }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-1.5">
      <span className="min-w-[8.5rem] text-[0.78rem] font-semibold uppercase tracking-[0.06em] text-muted">{label}</span>
      <span className="min-w-0 break-words text-[0.88rem] text-body">{children}</span>
    </div>
  );
}

/** Open a stored PDF in a new tab, or save it. The bytes are hash-checked server-side. */
async function openPdf(id, which, download) {
  // Opened before the fetch so the browser treats it as the click's own
  // window rather than a pop-up.
  const tab = download ? null : window.open('', '_blank');
  try {
    const blob = await adminContractPdf(id, which);
    const url = URL.createObjectURL(blob);
    if (tab) {
      tab.location.href = url;
    } else {
      const link = document.createElement('a');
      link.href = url;
      link.download = `contract-${id}${which === 'signed' ? '-signed' : ''}.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
    }
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch (failure) {
    tab?.close();
    throw failure;
  }
}

/**
 * One contract: what was sent, what has happened to it, and what can still be
 * done. Resend and Withdraw only while it is waiting for a signature; Send
 * again (a new contract with these details) at any time.
 */
export function ContractDetail({ id, onClose, onChanged, onSendAgain }) {
  const titleId = 'contract-detail-title';
  const [contract, setContract] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [actionError, setActionError] = useState('');
  const [withdrawing, setWithdrawing] = useState(false);
  const [reason, setReason] = useState('');
  const [reissued, setReissued] = useState(null);
  const [verification, setVerification] = useState(null);
  const errorRef = useRef(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setContract((await adminContract(id)).contract);
    } catch (failure) {
      setError(failure.message);
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    if (actionError) errorRef.current?.focus();
  }, [actionError]);

  const act = async (name, fn) => {
    setBusy(name);
    setActionError('');
    try {
      await fn();
    } catch (failure) {
      setActionError(failure.message);
      if (failure.status === 409) await load();
    } finally {
      setBusy('');
    }
  };

  const resend = () =>
    act('resend', async () => {
      const out = await adminResendContract(id);
      setContract(out.contract);
      setReissued(out);
      onChanged?.();
    });

  const verify = () =>
    act('verify', async () => {
      const out = await adminVerifyContract(id);
      setVerification(out.verification);
      setContract(out.contract);
    });

  const withdraw = () =>
    act('withdraw', async () => {
      const out = await adminWithdrawContract(id, reason.trim());
      setContract(out.contract);
      setWithdrawing(false);
      setReason('');
      onChanged?.();
    });

  const live = contract && (contract.status === 'sent' || contract.status === 'viewed');
  // Expired by date but not yet swept: a new link revives it.
  const canResend = contract && (live || (contract.status === 'expired' && ['sent', 'viewed'].includes(contract.stored_status)));
  const status = contract ? STATUS[contract.status] ?? { label: contract.status, tone: 'quiet' } : null;
  const emailWarnings = readinessProblems(reissued?.readiness).filter((p) => p.tone === 'warn');

  return (
    <Modal titleId={titleId} onClose={onClose} dismissable={!reissued && !busy} className="max-w-[42rem]">
      {loading && !contract ? (
        <p className="px-2 py-10 text-center text-[0.9rem] text-muted">Loading…</p>
      ) : error ? (
        <div className="px-2 py-8 text-center">
          <p role="alert" className="text-[0.9rem] font-semibold text-danger">{error}</p>
          <Button variant="secondary" onClick={load} className="mt-4">Try again</Button>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 id={titleId} className="text-[1.15rem] font-extrabold text-ink">{contract.candidate_name}</h2>
              <p className="mt-0.5 break-all text-[0.85rem] text-muted">{contract.candidate_email}</p>
            </div>
            <Badge tone={status.tone}>{status.label}</Badge>
          </div>

          <div className="mt-4 border-t border-line pt-3">
            <Row label="Contract">#{contract.id} · {contract.template_label}</Row>
            {contract.onboarding_id ? (
              <Row label="Onboarding">
                <Link
                  to={`/admin/onboarding?open=${encodeURIComponent(contract.onboarding_id)}`}
                  className="font-semibold text-violet-deep underline-offset-2 hover:underline"
                >
                  Open their onboarding record
                </Link>
              </Row>
            ) : null}
            <Row label="Starts">{contract.fields?.commencement_date ? formatDate(`${contract.fields.commencement_date}T12:00:00Z`) : '—'}</Row>
            <Row label="Sent">
              {formatDateTime(contract.sent_at)}
              {contract.sent_by_email ? ` by ${contract.sent_by_email}` : ''}
            </Row>
            {contract.first_viewed_at ? <Row label="First opened">{formatDateTime(contract.first_viewed_at)}</Row> : null}
            {contract.signed_at ? <Row label="Signed">{formatDateTime(contract.signed_at)}</Row> : null}
            {live ? <Row label="Link expires">{formatDateTime(contract.token_expires_at)}</Row> : null}
            {contract.withdrawn_at ? (
              <Row label="Withdrawn">
                {formatDateTime(contract.withdrawn_at)}
                {contract.withdrawn_by_email ? ` by ${contract.withdrawn_by_email}` : ''}
                {contract.withdraw_reason ? ` — ${contract.withdraw_reason}` : ''}
              </Row>
            ) : null}
            <Row label="Signing for firm">
              {[contract.fields?.signatory_name, contract.fields?.signatory_title].filter(Boolean).join(', ') || '—'}
            </Row>
          </div>

          {reissued ? (
            <div className="mt-4">
              {emailWarnings.map((p) => (
                <p key={p.text} className="mb-3 rounded-panel border-l-4 border-amber-400 bg-amber-50 px-4 py-3 text-[0.86rem] text-body">
                  {p.text}
                </p>
              ))}
              <LinkOnce
                link={reissued.link}
                emailNote={emailWarnings.length ? 'The previous link no longer works.' : 'A new email with this link is on its way; the previous link no longer works.'}
              />
            </div>
          ) : null}

          <section className="mt-5" aria-labelledby="contract-timeline">
            <h3 id="contract-timeline" className="text-[0.78rem] font-bold uppercase tracking-[0.06em] text-muted">History</h3>
            <ol className="mt-2 space-y-1.5">
              {contract.events.map((e, i) => (
                <li key={`${e.event}-${i}`} className="flex flex-wrap gap-x-2 text-[0.86rem] text-body">
                  <span className="tabular text-muted">{formatDateTime(e.created_at)}</span>
                  <span className="font-semibold text-ink">{EVENT_LABEL[e.event] ?? e.event.replace(/_/g, ' ')}</span>
                  {eventNote(e) ? <span className="text-body">({eventNote(e)})</span> : null}
                  {e.actor_email ? <span className="text-muted">by {e.actor_email}</span> : null}
                </li>
              ))}
            </ol>
          </section>

          {contract.emails?.length ? (
            <section className="mt-4" aria-labelledby="contract-emails">
              <h3 id="contract-emails" className="text-[0.78rem] font-bold uppercase tracking-[0.06em] text-muted">Emails</h3>
              <ul className="mt-2 space-y-1.5">
                {contract.emails.map((m, i) => {
                  const state = emailState(m);
                  return (
                    <li key={`${m.template}-${i}`} className="flex flex-wrap gap-x-2 text-[0.86rem] text-body">
                      <span className="tabular text-muted">{formatDateTime(m.created_at)}</span>
                      <span className="font-semibold text-ink">{EMAIL_LABEL[m.template] ?? m.template}</span>
                      <span className={EMAIL_TONE[state.tone]}>{state.text}</span>
                    </li>
                  );
                })}
              </ul>
            </section>
          ) : null}

          {verification ? (
            <section
              aria-labelledby="contract-verify"
              role="status"
              className={`mt-4 rounded-panel border-l-4 px-4 py-3 ${verification.ok ? 'border-ok bg-emerald-50' : 'border-danger bg-red-50'}`}
            >
              <h3 id="contract-verify" className="text-[0.9rem] font-bold text-ink">
                {verification.ok ? 'Every stored file matches its record' : 'A stored file does not match its record'}
              </h3>
              <ul className="mt-1.5 space-y-1">
                {verification.files.map((f) => (
                  <li key={f.kind} className="flex flex-wrap gap-x-2 text-[0.85rem]">
                    <span className={f.ok ? 'font-semibold text-ok' : 'font-semibold text-danger'}>{f.ok ? 'Intact' : 'Problem'}</span>
                    <span className="text-body">{FILE_LABEL[f.kind] ?? f.kind}</span>
                    {f.reason ? <span className="text-muted">({f.reason.replace(/_/g, ' ')})</span> : null}
                  </li>
                ))}
              </ul>
              <p className="mt-1.5 text-[0.78rem] text-muted">Checked {formatDateTime(verification.checkedAt)}.</p>
            </section>
          ) : null}

          {actionError ? (
            <p ref={errorRef} tabIndex={-1} role="alert" className="mt-4 rounded-panel bg-red-50 px-4 py-3 text-[0.88rem] font-semibold text-danger outline-none">
              {actionError}
            </p>
          ) : null}

          {withdrawing ? (
            <div className="mt-5 rounded-panel border border-line p-4">
              <Field label="Why is it being withdrawn?" hint="Kept with the contract. The candidate is not emailed." required>
                {(aria) => (
                  <TextArea
                    {...aria}
                    value={reason}
                    maxLength={500}
                    onChange={(event) => setReason(event.target.value)}
                    className="min-h-[90px]"
                  />
                )}
              </Field>
              <div className="mt-3 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                <Button variant="secondary" size="sm" onClick={() => setWithdrawing(false)} disabled={Boolean(busy)}>
                  Keep it
                </Button>
                <Button variant="danger" size="sm" onClick={withdraw} disabled={Boolean(busy) || !reason.trim()}>
                  {busy === 'withdraw' ? 'Withdrawing…' : 'Withdraw contract'}
                </Button>
              </div>
            </div>
          ) : null}

          <div className="mt-6 flex flex-wrap gap-2 border-t border-line pt-4">
            <Button variant="secondary" size="sm" disabled={Boolean(busy)} onClick={() => act('pdf', () => openPdf(id, 'unsigned', false))}>
              <Icon name="file" size={15} aria-hidden="true" />
              View as sent
            </Button>
            {contract.has_signed_pdf ? (
              <Button variant="secondary" size="sm" disabled={Boolean(busy)} onClick={() => act('pdf', () => openPdf(id, 'signed', true))}>
                <Icon name="upload" size={15} className="rotate-180" aria-hidden="true" />
                Download signed copy
              </Button>
            ) : null}
            <Button variant="secondary" size="sm" disabled={Boolean(busy)} onClick={verify}>
              <Icon name="check" size={15} aria-hidden="true" />
              {busy === 'verify' ? 'Checking…' : 'Check files'}
            </Button>
            {canResend ? (
              <Button variant="secondary" size="sm" disabled={Boolean(busy)} onClick={resend}>
                <Icon name="mail" size={15} aria-hidden="true" />
                {busy === 'resend' ? 'Sending…' : 'Resend with a new link'}
              </Button>
            ) : null}
            {onSendAgain ? (
              <Button variant="secondary" size="sm" disabled={Boolean(busy)} onClick={() => onSendAgain(contract.fields)}>
                <Icon name="plus" size={15} aria-hidden="true" />
                Send again
              </Button>
            ) : null}
            {live && !withdrawing ? (
              <Button variant="danger" size="sm" disabled={Boolean(busy)} onClick={() => setWithdrawing(true)}>
                Withdraw
              </Button>
            ) : null}
            <Button variant="quiet" size="sm" className="ml-auto" disabled={Boolean(busy)} onClick={onClose}>
              Close
            </Button>
          </div>
        </>
      )}
    </Modal>
  );
}

export default ContractDetail;
