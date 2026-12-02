import { useState } from 'react';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { Field } from '@/components/ui/Field';
import { adminInterviewDecision } from '@/lib/api';
import { NOT_SELECTED_REASONS, NO_REASON } from '@shared/notSelectedReasons.js';

/**
 * Selected / Not Selected — the confirm dialog for the post-interview decision.
 *
 * One dialog for both answers, because they are one decision. Which one it is
 * showing comes in as `selected`, and the two differ only in what they warn
 * about: Selected sends congratulations, Not Selected ends the candidate's
 * journey.
 *
 * Both need confirming because both email the candidate the moment they are
 * pressed, and neither can be taken back from this screen.
 *
 * The reason list is the shared one, so the codes offered here are exactly the
 * codes the server will accept. It is for the team only — the dialog says so,
 * because a manager picking "Culture fit" should know the candidate will not
 * be told that.
 *
 * `onDone()` is called after a successful press so the page can reload.
 */
export function HireDecisionModal({ applicant, selected, onClose, onDone }) {
  const [reason, setReason] = useState(NO_REASON);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const needsNote = reason === 'other';
  const blocked = needsNote && !note.trim();

  const confirm = async () => {
    setBusy(true);
    setError('');
    try {
      await adminInterviewDecision(applicant.interviewId, selected, {
        reason,
        reasonNote: note.trim(),
      });
      onDone?.();
    } catch (failure) {
      // 409: the interview is no longer attended, or somebody already decided
      // it. Nothing was changed by this press; the message says what happened.
      setError(failure.message);
      setBusy(false);
    }
  };

  return (
    <Modal
      titleId="hire-decision-title"
      className="max-w-lg"
      onClose={() => (busy ? null : onClose())}
    >
      <h2 id="hire-decision-title" className="text-[1.05rem] font-bold text-ink">
        {selected ? 'Select this candidate?' : 'Do not select this candidate?'}
      </h2>

      <p className="mt-2 text-[0.88rem] leading-relaxed text-body">
        {selected ? (
          <>
            <strong>{applicant.fullName}</strong> will be emailed to say they have been selected for
            the {applicant.roleTitle ?? 'role'}.
          </>
        ) : (
          <>
            <strong>{applicant.fullName}</strong> will be emailed to say we are not taking their
            application further. This ends their application.
          </>
        )}
      </p>

      {!selected ? (
        <div className="mt-4 grid gap-3">
          <Field label="Reason (for the team)">
            <select
              className="w-full rounded-control border border-line bg-white px-3 py-2 text-[0.88rem] text-ink"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              disabled={busy}
            >
              {NOT_SELECTED_REASONS.map((option) => (
                <option key={option.code} value={option.code}>
                  {option.label}
                </option>
              ))}
            </select>
          </Field>

          {needsNote ? (
            <Field label="Your reason" required>
              <textarea
                className="w-full rounded-control border border-line bg-white px-3 py-2 text-[0.88rem] text-ink"
                rows={3}
                maxLength={500}
                value={note}
                onChange={(event) => setNote(event.target.value)}
                disabled={busy}
                placeholder="Recorded for the team. Not sent to the candidate."
              />
            </Field>
          ) : null}

          {/* Said plainly, where the choice is made: a manager picking
              "Culture fit" should not have to wonder whether the candidate
              will read it. */}
          <p className="rounded-panel bg-lav-soft px-3 py-2 text-[0.8rem] leading-relaxed text-plum">
            <Icon name="shield" size={13} className="mr-1 inline align-[-2px]" />
            The reason is recorded for the team and in the audit trail. The candidate is never told
            why — their email thanks them for coming and invites them to apply again.
          </p>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="mt-3 text-[0.84rem] font-semibold text-danger">
          {error}
        </p>
      ) : null}

      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <Button variant="secondary" size="sm" onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button
          variant={selected ? 'primary' : 'danger'}
          size="sm"
          onClick={confirm}
          disabled={busy || blocked}
        >
          <Icon name={selected ? 'check' : 'close'} size={15} />
          {busy ? 'Saving…' : selected ? 'Yes, select them' : 'Yes, do not select'}
        </Button>
      </div>
    </Modal>
  );
}

export default HireDecisionModal;
