import { useEffect, useMemo, useRef, useState } from 'react';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { adminContractPreview, adminSendContract } from '@/lib/api';
import { ContractFieldGroup } from './ContractFieldGroup';
import { LinkOnce } from './LinkOnce';
import { SECTIONS, fieldsOf, filled, formValues, readinessProblems } from './contractFields';

/**
 * New contract: fill in -> check the PDF -> send -> hand over the link.
 *
 * Send is only offered from the preview, so nobody sends a legal document
 * they have not looked at. The preview is exactly what will be frozen: the
 * same fields, the same renderer, the same template.
 *
 * Company, signatory and terms are prefilled from contract Settings and may
 * be changed for this contract only -- whatever is sent is frozen on the
 * contract, so a later Settings change never alters it.
 *
 * `prefill` is an earlier contract's fields, for "Send again". Its send date
 * is dropped: a new contract is dated the day it is sent.
 *
 * From an onboarding record the same form is used with:
 *   `sendWith(templateKey, fields)`  how to send (the hire's own endpoint)
 *   `locked`                         field names shown but not editable
 *                                    (the email: it is the applicant's)
 *   `title`, `sendLabel`             e.g. "Approve documents & send"
 */
export function NewContractForm({
  setup,
  prefill,
  onClose,
  onSent,
  onHoldChange,
  sendWith = null,
  locked = [],
  title = null,
  sendLabel = null,
  titleId = 'new-contract-title',
}) {
  const templateKey = setup.templates[0]?.key;
  const specs = setup.fields;
  const defaults = setup.defaults?.[templateKey] ?? { values: {}, missing: [] };

  const sections = useMemo(
    () => SECTIONS.map((s) => ({ ...s, names: fieldsOf(s.key, specs) })).filter((s) => s.names.length),
    [specs],
  );
  const allNames = useMemo(() => sections.flatMap((s) => s.names), [sections]);

  const [values, setValues] = useState(() => {
    const { company_signed_date: _dropped, ...earlier } = prefill ?? {};
    return formValues(allNames, { ...defaults.values, ...earlier });
  });
  const [errors, setErrors] = useState({});
  const [step, setStep] = useState('form'); // form | preview | sent
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [previewUrl, setPreviewUrl] = useState('');
  const [result, setResult] = useState(null);
  const errorRef = useRef(null);

  // A section the saved settings leave incomplete starts open, so the gap is
  // in front of the manager rather than discovered as a red Send.
  const missing = new Set(defaults.missing ?? []);
  const sectionMissing = (names) => names.some((n) => missing.has(n));
  const signatoryUnset = sectionMissing(fieldsOf('signatory', specs));

  // Once sent, the link exists only on this screen; while busy, a request is
  // in flight. Either way whatever contains this form must not close it.
  const hold = step === 'sent' || Boolean(busy);
  useEffect(() => {
    onHoldChange?.(hold);
    // `onHoldChange` is a notification, not an input.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hold]);

  useEffect(() => () => previewUrl && URL.revokeObjectURL(previewUrl), [previewUrl]);
  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);

  const change = (name, value) => {
    setValues((v) => ({ ...v, [name]: value }));
    if (errors[name]) setErrors(({ [name]: _gone, ...rest }) => rest);
  };

  /** A 400 names the fields: mark them and go back to the form. */
  const handle = (failure) => {
    const fields = failure.payload?.fields;
    if (failure.status === 400 && fields && typeof fields === 'object') {
      setErrors(fields);
      setStep('form');
      setError('Some details need correcting. They are marked below.');
    } else {
      setError(failure.message);
    }
  };

  const preview = async () => {
    setBusy('preview');
    setError('');
    try {
      const blob = await adminContractPreview(templateKey, filled(values));
      setPreviewUrl(URL.createObjectURL(blob));
      setStep('preview');
    } catch (failure) {
      handle(failure);
    } finally {
      setBusy('');
    }
  };

  const send = async () => {
    setBusy('send');
    setError('');
    try {
      const sent = await (sendWith ?? adminSendContract)(templateKey, filled(values));
      setResult(sent);
      setStep('sent');
      onSent?.(sent.contract);
    } catch (failure) {
      handle(failure);
    } finally {
      setBusy('');
    }
  };

  const notReady = setup.readiness?.converter || setup.readiness?.evidence;
  const emailProblems = readinessProblems(result?.readiness ?? setup.readiness).filter((p) => p.tone === 'warn');

  return (
    <>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id={titleId} className="text-[1.15rem] font-extrabold text-ink">
            {step === 'sent' ? 'Contract sent' : title ?? (prefill ? 'Send a new contract' : 'New contract')}
          </h2>
          <p className="mt-0.5 text-[0.85rem] text-muted">
            {setup.templates[0]?.label} · Contract for Services
          </p>
        </div>
        {step !== 'sent' ? (
          <Button variant="quiet" size="sm" onClick={onClose} disabled={Boolean(busy)} aria-label="Close">
            <Icon name="close" size={18} aria-hidden="true" />
          </Button>
        ) : null}
      </div>

      {error ? (
        <p
          ref={errorRef}
          tabIndex={-1}
          role="alert"
          className="mt-4 rounded-panel bg-red-50 px-4 py-3 text-[0.88rem] font-semibold text-danger outline-none"
        >
          {error}
        </p>
      ) : null}

      {step === 'form' ? (
        <form
          className="mt-5"
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy && !notReady) preview();
          }}
          noValidate
        >
          {signatoryUnset ? (
            <p className="mb-4 rounded-panel border-l-4 border-amber-400 bg-amber-50 px-4 py-3 text-[0.86rem] text-body">
              The firm&rsquo;s signatory is not set in contract settings. Fill it in below for this contract, or ask an
              administrator to set it once for everyone.
            </p>
          ) : null}

          {sections.map((section) => {
            const body = (
              <ContractFieldGroup
                names={section.names}
                specs={specs}
                values={values}
                errors={errors}
                onChange={change}
                disabled={Boolean(busy)}
                locked={locked}
              />
            );
            if (section.key === 'candidate') {
              return (
                <fieldset key={section.key} className="mb-5">
                  <legend className="mb-3 text-[0.95rem] font-bold text-ink">{section.title}</legend>
                  {body}
                </fieldset>
              );
            }
            const hasError = section.names.some((n) => errors[n]);
            return (
              // Open when something in it needs attention; otherwise folded,
              // because these come from Settings and are usually right.
              <details
                key={section.key}
                className="group mb-3 rounded-panel border border-line"
                open={hasError || sectionMissing(section.names) || undefined}
              >
                <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between gap-3 px-4 py-2.5 text-[0.92rem] font-bold text-ink">
                  <span>
                    {section.title}
                    <span className="ml-2 text-[0.78rem] font-normal text-muted">
                      {hasError ? 'needs correcting' : sectionMissing(section.names) ? 'incomplete in Settings' : 'from Settings'}
                    </span>
                  </span>
                  <Icon name="plus" size={16} className="shrink-0 transition-transform group-open:rotate-45" aria-hidden="true" />
                </summary>
                <div className="border-t border-line px-4 py-4">{body}</div>
              </details>
            );
          })}

          <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="secondary" onClick={onClose} disabled={Boolean(busy)}>
              Cancel
            </Button>
            <Button type="submit" disabled={Boolean(busy) || Boolean(notReady)}>
              {busy === 'preview' ? 'Preparing preview…' : 'Preview contract'}
            </Button>
          </div>
        </form>
      ) : null}

      {step === 'preview' ? (
        <div className="mt-5">
          <p className="text-[0.88rem] text-body">
            This is the contract exactly as it will be sent to{' '}
            <strong className="break-all text-ink">{values.contractor_email}</strong>. Check it, then send.
          </p>
          <iframe
            title="Contract preview"
            src={previewUrl}
            className="mt-3 h-[65vh] min-h-[22rem] w-full rounded-panel border border-line bg-slate-50"
          />
          <a
            href={previewUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-2 inline-flex min-h-[44px] items-center gap-1.5 text-[0.84rem] font-semibold text-violet-deep underline-offset-2 hover:underline"
          >
            <Icon name="file" size={14} aria-hidden="true" />
            Open the preview in a new tab
          </a>
          <div className="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="secondary" onClick={() => setStep('form')} disabled={Boolean(busy)}>
              Back to edit
            </Button>
            <Button onClick={send} disabled={Boolean(busy)}>
              <Icon name="mail" size={16} aria-hidden="true" />
              {busy === 'send' ? 'Sending…' : sendLabel ?? 'Send to candidate'}
            </Button>
          </div>
        </div>
      ) : null}

      {step === 'sent' && result ? (
        <div className="mt-5">
          <p className="flex items-start gap-2 text-[0.9rem] text-body">
            <Icon name="check" size={18} className="mt-0.5 shrink-0 text-ok" aria-hidden="true" />
            <span>
              Sent to <strong className="break-all text-ink">{result.contract.candidate_email}</strong>. The link works for{' '}
              {setup.expiryDays} days.
            </span>
          </p>
          {emailProblems.map((p) => (
            <p key={p.text} className="mt-3 rounded-panel border-l-4 border-amber-400 bg-amber-50 px-4 py-3 text-[0.86rem] text-body">
              {p.text}
            </p>
          ))}
          <div className="mt-4">
            <LinkOnce link={result.link} emailNote={emailProblems.length ? null : 'The candidate has been emailed this link.'} />
          </div>
          <div className="mt-5 flex justify-end">
            <Button onClick={onClose}>Done</Button>
          </div>
        </div>
      ) : null}
    </>
  );
}

/** The form in its own dialog: the Contracts page's "New contract". */
export function NewContractModal({ onClose, ...props }) {
  const [hold, setHold] = useState(false);
  return (
    // Once sent, the link exists only on this screen. A stray Escape must
    // not be able to lose it.
    <Modal titleId="new-contract-title" onClose={onClose} dismissable={!hold} className="max-w-[52rem]">
      <NewContractForm {...props} onClose={onClose} onHoldChange={setHold} />
    </Modal>
  );
}

export default NewContractModal;
