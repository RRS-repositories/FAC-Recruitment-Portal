import { useCallback, useEffect, useRef, useState } from 'react';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Icon } from '@/components/ui/Icon';
import { TextArea } from '@/components/ui/Field';
import {
  adminApproveDocs,
  adminDownloadIdDocument,
  adminOnboardingRecord,
  adminRequestResubmit,
} from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { cn } from '@/lib/cn';

/**
 * One candidate's onboarding record, and the two decisions a manager makes
 * about it: these documents are good, or send them back.
 *
 * ── Why this is a dialog and not a row that expands ────────────────────────
 *
 * This is the only request in the portal that returns somebody's bank
 * details, and the server logs every one of them. Opening it should feel like
 * opening something — a deliberate act with a clear way out — rather than a
 * panel that unfolds under the cursor on the way to somewhere else. The
 * pipeline list carries none of these columns at all.
 *
 * ── Shown in full, not masked ──────────────────────────────────────────────
 *
 * Decided 2 Dec: the account number is shown whole. A manager setting up a
 * salary payment needs the entire number, and showing half of it invites a
 * transcription error — which is a wrong payment, to a real person, in a
 * month they are counting on it. What protects the data is that this is one
 * record at a time, logged, behind a manager's own credentials.
 *
 * ── A field that cannot be read says so ────────────────────────────────────
 *
 * The server returns `error: 'no-key'` or `'unreadable'` for a value it could
 * not decrypt. Those are rendered as what they are. An empty box where an
 * account number should be, and an account number that was never given, must
 * never look the same.
 */

const STAGE_LABEL = {
  selected: 'Selected',
  documents_submitted: 'Documents in',
  documents_approved: 'Documents approved',
  contract_sent: 'Contract sent',
  contract_signed: 'Contract signed',
  hired: 'Hired',
  not_selected: 'Not selected',
};

const STAGE_TONE = {
  selected: 'ok',
  documents_submitted: 'info',
  documents_approved: 'info',
  contract_sent: 'brand',
  contract_signed: 'brand',
  hired: 'ok',
  not_selected: 'danger',
};

const KB = (bytes) => `${Math.max(1, Math.round((bytes ?? 0) / 1024))} KB`;

const FIELD_PROBLEM = {
  'no-key': 'Cannot be read — the encryption key is missing from the server.',
  unreadable: 'Cannot be read — the stored value did not decrypt.',
};

/** One label/value pair, or an honest account of why there is no value. */
function BankField({ field }) {
  const problem = field.error ? FIELD_PROBLEM[field.error] ?? 'Cannot be read.' : null;

  return (
    <div className="border-b border-line py-3 last:border-0">
      <span className="block text-[0.74rem] font-semibold uppercase tracking-[0.06em] text-muted">
        {field.label}
      </span>
      {problem ? (
        <span className="mt-1 flex items-start gap-1.5 text-[0.86rem] font-medium text-danger">
          <Icon name="alert" size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          {problem}
        </span>
      ) : field.value ? (
        /* Selectable and monospaced: this gets copied into a banking screen,
           and a digit misread there is a wrong payment to a real person. */
        <span className="mt-1 block select-all font-mono text-[0.95rem] font-semibold text-ink">
          {field.value}
        </span>
      ) : (
        <span className="mt-1 block text-[0.86rem] text-muted">Not given</span>
      )}
    </div>
  );
}

function Row({ label, children }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-1.5">
      <span className="min-w-[8.5rem] text-[0.78rem] font-semibold uppercase tracking-[0.06em] text-muted">
        {label}
      </span>
      <span className="text-[0.88rem] text-body">{children}</span>
    </div>
  );
}

export function OnboardingDetail({ id, onClose, onChanged }) {
  const [record, setRecord] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [busy, setBusy] = useState('');
  const [actionError, setActionError] = useState('');
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState('');

  const errorRef = useRef(null);
  const titleId = 'onboarding-detail-title';

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const result = await adminOnboardingRecord(id);
      setRecord(result.record);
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

  const download = async () => {
    setBusy('download');
    setActionError('');
    try {
      await adminDownloadIdDocument(id, record?.idDocument?.mime);
    } catch (failure) {
      setActionError(failure.message);
    } finally {
      setBusy('');
    }
  };

  const approve = async () => {
    setBusy('approve');
    setActionError('');
    try {
      await adminApproveDocs(id);
      // Reloaded before the caller refreshes, so the dialog never shows the
      // old stage for a moment after the decision has been taken.
      await load();
      onChanged?.();
    } catch (failure) {
      setActionError(failure.message);
      // 409 means somebody else decided, or nothing has arrived. Either way
      // what is on screen is stale, so fetch it again rather than let the
      // button be pressed at the same dead state.
      if (failure.status === 409) await load();
    } finally {
      setBusy('');
    }
  };

  const requestAgain = async () => {
    const text = reason.trim();
    if (!text || busy) return;

    setBusy('resubmit');
    setActionError('');
    try {
      await adminRequestResubmit(id, text);
      setAsking(false);
      setReason('');
      await load();
      onChanged?.();
    } catch (failure) {
      setActionError(failure.message);
      if (failure.status === 409) await load();
    } finally {
      setBusy('');
    }
  };

  const canDecide = record?.stage === 'documents_submitted';
  // Asking again is also allowed at `selected` — a candidate whose link went
  // to the wrong address has submitted nothing, and that is exactly when a
  // fresh link is needed most.
  const canAskAgain = record?.stage === 'documents_submitted' || record?.stage === 'selected';

  return (
    <Modal titleId={titleId} onClose={onClose} className="max-w-[40rem]">
      {loading && !record ? (
        <p className="px-2 py-10 text-center text-[0.9rem] text-muted">Loading…</p>
      ) : error ? (
        <div className="px-2 py-8 text-center">
          <p role="alert" className="text-[0.9rem] font-semibold text-danger">
            {error}
          </p>
          <Button variant="secondary" onClick={load} className="mt-4">
            Try again
          </Button>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 id={titleId} className="text-[1.15rem] font-extrabold text-ink">
                {record.fullName}
              </h2>
              <p className="mt-0.5 break-words text-[0.85rem] text-muted">{record.email}</p>
            </div>
            <Badge tone={STAGE_TONE[record.stage] ?? 'quiet'}>
              {STAGE_LABEL[record.stage] ?? record.stage}
            </Badge>
          </div>

          <div className="mt-4 border-t border-line pt-3">
            <Row label="Interview">
              {record.interviewAt ? formatDateTime(record.interviewAt) : '—'}
            </Row>
            <Row label="Selected">
              {record.decidedAt ? formatDateTime(record.decidedAt) : '—'}
            </Row>
            {record.documentsSubmittedAt ? (
              <Row label="Documents in">{formatDateTime(record.documentsSubmittedAt)}</Row>
            ) : null}
            {record.documentsApprovedAt ? (
              <Row label="Approved">{formatDateTime(record.documentsApprovedAt)}</Row>
            ) : null}
            {/* Only while a link is live and unused. Once they have submitted
                the expiry is history and showing it only confuses. */}
            {!record.documentsSubmittedAt && record.docLinkExpiresAt ? (
              <Row label="Link expires">{formatDateTime(record.docLinkExpiresAt)}</Row>
            ) : null}
          </div>

          {/* Asked for again, and still waiting. Shown because the manager
              reading this needs to know a request is already outstanding —
              otherwise they ask twice and the candidate gets two links. */}
          {record.resubmitRequestedAt && !record.documentsSubmittedAt ? (
            <div className="mt-4 rounded-panel border-l-4 border-amber-400 bg-amber-50 px-4 py-3">
              <p className="text-[0.78rem] font-bold uppercase tracking-[0.06em] text-amber-700">
                Asked again {formatDateTime(record.resubmitRequestedAt)}
              </p>
              <p className="mt-1 text-[0.88rem] leading-relaxed text-body">
                {record.resubmitReason}
              </p>
            </div>
          ) : null}

          {/* Destroyed under the retention policy.
              Said once, at the top of both sections it affects, because
              otherwise a manager reads two empty panels and concludes the
              candidate never sent anything — about data we did receive and
              then deliberately deleted. */}
          {record.documentsDeletedAt ? (
            <div className="mt-4 rounded-panel border-l-4 border-slate-400 bg-slate-50 px-4 py-3">
              <p className="text-[0.78rem] font-bold uppercase tracking-[0.06em] text-muted">
                Documents deleted {formatDateTime(record.documentsDeletedAt)}
              </p>
              <p className="mt-1 text-[0.86rem] leading-relaxed text-body">
                Removed under the retention policy. The ID document and bank details were
                received and have since been destroyed; the decision and the audit trail remain.
              </p>
            </div>
          ) : null}

          {/* ── The ID document ── */}
          <section className="mt-5">
            <h3 className="text-[0.95rem] font-bold text-ink">Proof of identity</h3>
            {record.documentsDeletedAt ? (
              <p className="mt-2 text-[0.88rem] text-muted">Deleted under the retention policy.</p>
            ) : record.idDocument ? (
              <div className="mt-2 flex flex-wrap items-center gap-3 rounded-panel bg-lav px-4 py-3">
                <Icon name="file" size={18} aria-hidden="true" />
                <span className="text-[0.88rem] font-semibold text-ink">
                  {record.idDocument.mime}
                </span>
                <span className="text-[0.84rem] text-muted tabular">
                  {KB(record.idDocument.bytes)}
                </span>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={download}
                  disabled={busy === 'download'}
                  className="ml-auto"
                >
                  {busy === 'download' ? 'Fetching…' : 'Download'}
                </Button>
              </div>
            ) : (
              <p className="mt-2 text-[0.88rem] text-muted">
                Nothing submitted yet.
              </p>
            )}
            {record.idDocument ? (
              <p className="mt-2 text-[0.78rem] leading-relaxed text-muted">
                Every download is recorded against your account.
              </p>
            ) : null}
          </section>

          {/* ── Bank details ── */}
          <section className="mt-5">
            <h3 className="text-[0.95rem] font-bold text-ink">Where the salary goes</h3>
            {record.documentsDeletedAt ? (
              <p className="mt-2 text-[0.88rem] text-muted">Deleted under the retention policy.</p>
            ) : record.bank?.length ? (
              <div className="mt-1">
                {record.bank.map((field) => (
                  <BankField key={field.name} field={field} />
                ))}
              </div>
            ) : (
              <p className="mt-2 text-[0.88rem] text-muted">
                This role does not collect bank details.
              </p>
            )}
          </section>

          {actionError ? (
            <p
              ref={errorRef}
              tabIndex={-1}
              role="alert"
              className="mt-5 rounded-panel bg-red-50 px-4 py-3 text-[0.88rem] font-semibold text-danger"
            >
              {actionError}
            </p>
          ) : null}

          {/* ── The two decisions ── */}
          {asking ? (
            <div className="mt-5 border-t border-line pt-4">
              <label
                htmlFor="resubmit-reason"
                className="block text-[0.82rem] font-semibold text-ink"
              >
                What needs correcting?
              </label>
              <p className="mt-1 text-[0.8rem] leading-relaxed text-muted">
                The candidate reads this, so write it to them. Their current link stops working
                and a new one is emailed with this quoted.
              </p>
              <TextArea
                id="resubmit-reason"
                value={reason}
                maxLength={500}
                disabled={busy === 'resubmit'}
                placeholder="The photo of your ID was too blurry to read the date of birth."
                onChange={(event) => setReason(event.target.value)}
                className="mt-2 min-h-[88px]"
              />
              <div className="mt-3 flex flex-wrap justify-end gap-2">
                <Button
                  variant="secondary"
                  onClick={() => {
                    setAsking(false);
                    setReason('');
                  }}
                  disabled={busy === 'resubmit'}
                >
                  Cancel
                </Button>
                <Button onClick={requestAgain} disabled={!reason.trim() || busy === 'resubmit'}>
                  {busy === 'resubmit' ? 'Sending…' : 'Send the request'}
                </Button>
              </div>
            </div>
          ) : (
            <div
              className={cn(
                'mt-5 flex flex-wrap justify-end gap-2',
                (canDecide || canAskAgain) && 'border-t border-line pt-4',
              )}
            >
              <Button variant="secondary" onClick={onClose}>
                Close
              </Button>
              {canAskAgain ? (
                <Button variant="secondary" onClick={() => setAsking(true)} disabled={Boolean(busy)}>
                  Ask again
                </Button>
              ) : null}
              {canDecide ? (
                <Button onClick={approve} disabled={busy === 'approve'}>
                  {busy === 'approve' ? 'Approving…' : 'Approve documents'}
                </Button>
              ) : null}
            </div>
          )}
        </>
      )}
    </Modal>
  );
}

export default OnboardingDetail;
