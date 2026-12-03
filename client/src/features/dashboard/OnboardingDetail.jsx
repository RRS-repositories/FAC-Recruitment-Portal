import { useCallback, useEffect, useRef, useState } from 'react';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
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
import { RoleLine, StagePill } from './onboardingUi';
import { EmailLink } from '@/features/email/compose';
import { OnboardingContractPanel } from '@/features/contracts/OnboardingContractPanel';

/**
 * One candidate's onboarding record, and the two decisions a manager makes
 * about it: these documents are good, or send them back.
 *
 * ── Why this is a side panel and not a row that expands ────────────────────
 *
 * This is the only request in the portal that returns somebody's bank
 * details, and the server logs every one of them. Opening it should feel like
 * opening something — a deliberate act with a clear way out — rather than a
 * section that unfolds under the cursor on the way to somewhere else. It is a
 * dialog in every respect that matters (focus kept inside, Escape closes);
 * drawn down the right-hand edge, as the signed-off design has it, so the
 * list stays in view behind it. The pipeline list carries none of these
 * columns at all.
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

const KB = (bytes) => `${Math.max(1, Math.round((bytes ?? 0) / 1024))} KB`;

const FIELD_PROBLEM = {
  'no-key': 'Cannot be read — the encryption key is missing from the server.',
  unreadable: 'Cannot be read — the stored value did not decrypt.',
};

/** One label/value pair, or an honest account of why there is no value. */
function BankField({ field }) {
  const problem = field.error ? FIELD_PROBLEM[field.error] ?? 'Cannot be read.' : null;

  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-lav px-4 py-3 last:border-0">
      <span className="text-[0.84rem] font-medium text-muted">{field.label}</span>
      {problem ? (
        <span className="flex items-start gap-1.5 text-[0.84rem] font-medium text-danger">
          <Icon name="alert" size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          {problem}
        </span>
      ) : field.value ? (
        /* Selectable and monospaced: this gets copied into a banking screen,
           and a digit misread there is a wrong payment to a real person. */
        <span
          className={cn(
            'select-all text-right text-[0.9rem] font-semibold text-ink',
            // Numbers in a fixed-width face, where a misread digit costs a
            // payment; names and the account type in the ordinary one.
            /^[\d\s-]+$/.test(field.value) && 'font-mono tabular',
          )}
        >
          {field.value}
        </span>
      ) : (
        <span className="text-[0.84rem] text-muted">Not given</span>
      )}
    </div>
  );
}

function Row({ label, children }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-line py-2.5 last:border-0">
      <span className="text-[0.84rem] font-medium text-muted">{label}</span>
      <span className="text-right text-[0.86rem] font-semibold text-ink">{children}</span>
    </div>
  );
}

/** A section heading, as the design sets them: small, bold, upper case. */
function SectionTitle({ children }) {
  return (
    <h3 className="mb-3 text-[0.8rem] font-bold uppercase tracking-[0.05em] text-ink">{children}</h3>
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
  // What the contract section offers ('approve_and_send', 'send', 'hire' or
  // null), once it has loaded; undefined until then.
  const [contractNext, setContractNext] = useState(undefined);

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

  // With documents in and a contract for the role, the contract section holds
  // the decision ("Approve & send contract" beside "Request resubmission"), so
  // neither button is repeated here. Until it has said, neither shows -- no
  // "Approve documents" that flickers away. A role without a contract, or a
  // section that failed to load (null), keeps "Approve documents" here.
  const submitted = record?.stage === 'documents_submitted';
  const contractDecides = submitted && contractNext !== null;
  const canDecide = submitted && !contractDecides;
  // Asking again is also allowed at `selected` — a candidate whose link went
  // to the wrong address has submitted nothing, and that is exactly when a
  // fresh link is needed most.
  const canAskAgain = (submitted && !contractDecides) || record?.stage === 'selected';

  return (
    <Modal titleId={titleId} onClose={onClose} side>
      <button
        type="button"
        onClick={onClose}
        aria-label="Close"
        className="absolute right-4 top-4 grid h-9 w-9 place-items-center rounded-control border-[1.5px] border-line bg-white text-muted transition-colors hover:bg-lav-soft hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet"
      >
        <Icon name="close" size={18} aria-hidden="true" />
      </button>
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
          <header className="mb-6 pr-12">
            <h2 id={titleId} className="text-[1.4rem] font-extrabold tracking-tight text-ink">
              {record.fullName}
            </h2>
            <RoleLine apiKey={record.role} full className="mt-1 text-[0.86rem]" />
            {/* The panel closes first: it keeps focus inside itself, and the
                compose window needs the keyboard. */}
            <EmailLink
              applicantId={record.applicantId}
              name={record.fullName}
              email={record.email}
              before={onClose}
              className="mt-1 block break-all text-[0.86rem] text-body"
            />
            <div className="mt-3">
              <StagePill stage={record.stage} />
            </div>
          </header>

          <section>
            <SectionTitle>Timeline</SectionTitle>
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
          </section>

          {/* Asked for again, and still waiting. Shown because the manager
              reading this needs to know a request is already outstanding —
              otherwise they ask twice and the candidate gets two links. */}
          {record.resubmitRequestedAt && !record.documentsSubmittedAt ? (
            <div className="mt-5 rounded-panel border-l-4 border-amber-400 bg-amber-50 px-4 py-3">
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
            <div className="mt-5 rounded-panel border-l-4 border-slate-400 bg-slate-50 px-4 py-3">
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
          <section className="mt-6">
            <SectionTitle>ID document</SectionTitle>
            {record.documentsDeletedAt ? (
              <p className="text-[0.88rem] text-muted">Deleted under the retention policy.</p>
            ) : record.idDocument ? (
              <>
                {/* Described, not previewed: showing the image would mean
                    fetching it every time the panel opens, and every fetch
                    is recorded as a download of somebody's ID. */}
                <div className="flex items-center justify-center gap-3 rounded-panel border-[1.5px] border-line bg-lav px-4 py-8 text-violet-deep">
                  <Icon name="file" size={32} aria-hidden="true" className="opacity-60" />
                  <span>
                    <span className="block text-[0.9rem] font-semibold">{record.idDocument.mime}</span>
                    <span className="block text-[0.8rem] tabular opacity-80">{KB(record.idDocument.bytes)}</span>
                  </span>
                </div>
                <Button
                  size="sm"
                  onClick={download}
                  disabled={busy === 'download'}
                  className="mt-3"
                >
                  {busy === 'download' ? 'Fetching…' : 'Download ID'}
                </Button>
              </>
            ) : (
              <p className="text-[0.88rem] text-muted">Nothing submitted yet.</p>
            )}
            {record.idDocument ? (
              <p className="mt-2 text-[0.78rem] leading-relaxed text-muted">
                Every download is recorded against your account.
              </p>
            ) : null}
          </section>

          {/* ── Bank details ── */}
          <section className="mt-6">
            <SectionTitle>Bank details</SectionTitle>
            {record.documentsDeletedAt ? (
              <p className="text-[0.88rem] text-muted">Deleted under the retention policy.</p>
            ) : record.bank?.length ? (
              <div className="overflow-hidden rounded-panel border border-lav bg-lav-soft">
                {record.bank.map((field) => (
                  <BankField key={field.name} field={field} />
                ))}
              </div>
            ) : (
              <p className="text-[0.88rem] text-muted">This role does not collect bank details.</p>
            )}
          </section>

          {/* ── The contract: send, track, mark hired. features/contracts. ── */}
          <OnboardingContractPanel
            record={record}
            onChanged={async () => { await load(); onChanged?.(); }}
            onNext={setContractNext}
            asking={asking}
            busy={Boolean(busy)}
            onRequestResubmit={() => setAsking(true)}
          />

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
                <Button
                  variant="caution"
                  onClick={requestAgain}
                  disabled={!reason.trim() || busy === 'resubmit'}
                >
                  {busy === 'resubmit' ? 'Sending…' : 'Send the request'}
                </Button>
              </div>
            </div>
          ) : (
            (canDecide || canAskAgain) ? (
              <div className="mt-6 flex flex-wrap gap-2.5 border-t border-line pt-5">
                {canDecide ? (
                  <Button
                    variant="success"
                    onClick={approve}
                    disabled={busy === 'approve'}
                    className="flex-1"
                  >
                    <Icon name="check" size={16} aria-hidden="true" />
                    {busy === 'approve' ? 'Approving…' : 'Approve documents'}
                  </Button>
                ) : null}
                {canAskAgain ? (
                  <Button
                    variant="caution"
                    onClick={() => setAsking(true)}
                    disabled={Boolean(busy)}
                    className={cn(!canDecide && 'flex-1')}
                  >
                    Request resubmission
                  </Button>
                ) : null}
              </div>
            ) : null
          )}
        </>
      )}
    </Modal>
  );
}

export default OnboardingDetail;
