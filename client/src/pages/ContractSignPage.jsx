import { Component, useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { AppShell } from '@/components/layout/AppShell';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { PdfViewer } from '@/features/contracts/PdfViewer';
import { SignaturePad } from '@/features/contracts/SignaturePad';
import { contractPdfUrl, fetchContractForSigning, fetchContractPdf, signContractByToken, signedCopyUrl } from '@/lib/api';
import { formatDate, formatDateTime } from '@/lib/format';
import { noResponse, sendWithRetry } from '@/lib/submitRetry';
import usePageMeta from '@/hooks/usePageMeta';
import { cn } from '@/lib/cn';

/**
 * /recruitment/contract/:token -- the candidate reads their Contract for
 * Services and signs it on screen.
 *
 * No login and no code: the link is the credential (decided 3 Dec 2026).
 * So the page says as little as it can about a link that does not work --
 * one calm message, whatever the reason -- and nothing about the contract
 * beyond what the candidate is about to read anyway.
 *
 * Signing is retried only when there was no answer at all: the server treats
 * a repeat as "already signed", so a retry can never sign twice.
 */

function Notice({ icon, tone = 'neutral', title, children }) {
  const TONES = { neutral: 'bg-lav text-violet-deep', success: 'bg-cta text-white' };
  return (
    <AppShell>
      <Card className="mx-auto my-12 max-w-form text-center">
        <span aria-hidden="true" className={cn('mx-auto mb-4 grid h-12 w-12 place-items-center rounded-full', TONES[tone])}>
          <Icon name={icon} size={22} strokeWidth={2.4} />
        </span>
        <h1 className="text-display-md font-extrabold text-ink">{title}</h1>
        <div className="mt-3 text-[0.95rem] leading-relaxed text-muted">{children}</div>
      </Card>
    </AppShell>
  );
}

/**
 * The viewer is the most complex thing on the page, and the least essential:
 * the candidate can always download the PDF instead. Whatever goes wrong
 * inside it must not take the signing form with it.
 */
class ViewerBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { failed: false };
  }

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error) {
    this.props.onError?.(error);
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}

const UNAVAILABLE_TEXT =
  'If you still need to sign your contract, reply to the email you received and we will send you a new link.';

export function ContractSignPage() {
  const { token } = useParams();
  usePageMeta({
    title: 'Your contract — Beacon Legal Group',
    // Reached by a private link and naming a person: never in a search result.
    robots: 'noindex, nofollow',
  });

  const [state, setState] = useState('loading'); // loading | ready | unavailable | alreadySigned | error | signed
  const [contract, setContract] = useState(null);
  const [pdf, setPdf] = useState(null);
  const [pdfFailed, setPdfFailed] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [signedAt, setSignedAt] = useState(null);
  const [download, setDownload] = useState(null);

  const [signature, setSignature] = useState(null);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [signatureError, setSignatureError] = useState('');
  const [tried, setTried] = useState(false);
  const errorRef = useRef(null);

  const load = useCallback(async () => {
    setState('loading');
    setLoadError('');
    try {
      const out = await fetchContractForSigning(token);
      if (out.alreadySigned) {
        setSignedAt(out.alreadySigned.signedAt);
        setState('alreadySigned');
        return;
      }
      setContract(out.contract);
      setState('ready');
      // The document follows the page, so the heading appears at once.
      setPdfFailed(false);
      fetchContractPdf(token).then(setPdf, () => setPdfFailed(true));
    } catch (failure) {
      if (failure.payload?.error === 'unavailable') setState('unavailable');
      else {
        setLoadError(failure.payload?.message || failure.message);
        setState('error');
      }
    }
  }, [token]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);

  const sign = async (event) => {
    event.preventDefault();
    setTried(true);
    setError('');
    setSignatureError('');
    if (!signature || !consent || busy) return;

    setBusy(true);
    try {
      const out = await sendWithRetry(() => signContractByToken(token, { signatureImage: signature, consent }), {
        canRetry: true,
      });
      if (out.alreadySigned) {
        setSignedAt(out.alreadySigned.signedAt);
        setState('alreadySigned');
      } else {
        setSignedAt(out.signedAt);
        setDownload(out.download);
        setState('signed');
      }
      window.scrollTo({ top: 0 });
    } catch (failure) {
      const code = failure.payload?.error;
      const message = failure.payload?.message || failure.message;
      if (code === 'unavailable') setState('unavailable');
      else if (code === 'signature_rejected' || code === 'signature_invalid') setSignatureError(message);
      else if (noResponse(failure)) {
        setError('We could not reach our servers, so your contract has not been signed. Check your connection and press Sign again.');
      } else setError(message);
    } finally {
      setBusy(false);
    }
  };

  if (state === 'loading') {
    return (
      <AppShell>
        <p role="status" className="my-20 text-center text-[0.95rem] text-muted">Opening your contract…</p>
      </AppShell>
    );
  }

  if (state === 'unavailable') {
    return (
      <Notice icon="clock" title="This link is no longer available">
        <p>{UNAVAILABLE_TEXT}</p>
      </Notice>
    );
  }

  if (state === 'error') {
    return (
      <Notice icon="alert" title="We could not open your contract">
        <p>{loadError}</p>
        <Button onClick={load} className="mt-5">Try again</Button>
      </Notice>
    );
  }

  if (state === 'alreadySigned') {
    return (
      <Notice icon="check" tone="success" title="Your contract is signed">
        <p>
          {signedAt ? `You signed it on ${formatDateTime(signedAt)}. ` : ''}There is nothing more to do here. If you need
          another copy, reply to the email you received and we will send one.
        </p>
      </Notice>
    );
  }

  if (state === 'signed') {
    return (
      <Notice icon="check" tone="success" title="Thank you — your contract is signed">
        <p>Signed {formatDateTime(signedAt)}. Please download your copy now and keep it somewhere safe.</p>
        {download ? (
          <>
            <Button href={signedCopyUrl(download.token)} className="mt-5" download>
              <Icon name="file" size={18} aria-hidden="true" />
              Download your signed contract
            </Button>
            <p className="mt-3 text-[0.82rem]">This download works until {formatDateTime(download.expiresAt)}.</p>
          </>
        ) : null}
      </Notice>
    );
  }

  const firstName = String(contract.candidateName ?? '').trim().split(/\s+/)[0];
  const missingSignature = tried && !signature && !signatureError;
  const missingConsent = tried && !consent;

  return (
    <AppShell>
      <div className="mx-auto my-10 max-w-form px-1">
        <header className="mb-6 text-center">
          <span aria-hidden="true" className="mx-auto mb-4 grid h-12 w-12 place-items-center rounded-full bg-cta text-white">
            <Icon name="file" size={22} strokeWidth={2.4} />
          </span>
          <h1 className="text-display-md font-extrabold text-ink">Your contract{firstName ? `, ${firstName}` : ''}</h1>
          <p className="mt-3 text-[0.95rem] leading-relaxed text-muted">
            Please read your Contract for Services{contract.companyName ? ` with ${contract.companyName}` : ''}, then sign it at
            the bottom of this page.
            {contract.commencementDate ? ` It starts on ${formatDate(`${contract.commencementDate}T12:00:00Z`)}.` : ''}
          </p>
          <p className="mt-2 text-[0.82rem] text-muted">This link works until {formatDateTime(contract.expiresAt)}.</p>
        </header>

        <Card padded={false} className="mb-5 overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-5 py-3">
            <h2 className="text-[1rem] font-extrabold text-ink">Contract for Services</h2>
            <a
              href={contractPdfUrl(token)}
              className="inline-flex min-h-[44px] items-center gap-1.5 text-[0.84rem] font-semibold text-violet-deep underline-offset-2 hover:underline"
            >
              <Icon name="file" size={14} aria-hidden="true" />
              Download PDF
            </a>
          </div>
          <div className="h-[70vh] min-h-[20rem] overflow-y-auto bg-slate-100 p-3 sm:p-4" tabIndex={0} aria-label="The contract">
            {pdfFailed ? (
              <div className="py-12 text-center text-[0.9rem] text-body">
                <p>The contract could not be shown on this page.</p>
                <p className="mt-1">
                  Please{' '}
                  <a href={contractPdfUrl(token)} className="font-semibold text-violet-deep underline">
                    download it
                  </a>{' '}
                  and read it before signing.
                </p>
              </div>
            ) : pdf ? (
              <ViewerBoundary onError={() => setPdfFailed(true)}>
                <PdfViewer data={pdf} onError={() => setPdfFailed(true)} />
              </ViewerBoundary>
            ) : (
              <p role="status" className="py-16 text-center text-[0.9rem] text-muted">Loading the contract…</p>
            )}
          </div>
        </Card>

        <Card as="form" onSubmit={sign} noValidate>
          <h2 id="sign-heading" className="text-[1.05rem] font-extrabold text-ink">Sign your contract</h2>
          <p className="mt-1.5 text-[0.88rem] leading-relaxed text-muted">
            Signing as <strong className="text-ink">{contract.candidateName}</strong>. Your signature and today&rsquo;s date
            are added to the contract, and you can download your signed copy straight away.
          </p>

          {error ? (
            <p ref={errorRef} tabIndex={-1} role="alert" className="mt-4 rounded-panel bg-red-50 px-4 py-3 text-[0.88rem] font-semibold text-danger outline-none">
              {error}
            </p>
          ) : null}

          <div className="mt-5">
            <p id="signature-label" className="mb-2 text-[0.82rem] font-semibold text-ink">Your signature</p>
            <SignaturePad
              labelledBy="signature-label"
              disabled={busy}
              invalid={missingSignature || Boolean(signatureError)}
              onChange={(value) => {
                setSignature(value);
                if (value) setSignatureError('');
              }}
            />
            {signatureError ? <p role="alert" className="mt-1 px-1 text-[0.8rem] font-medium text-danger">{signatureError}</p> : null}
          </div>

          <label
            className={cn(
              'mt-5 flex cursor-pointer items-start gap-3 rounded-panel border-[1.5px] p-4',
              missingConsent ? 'border-danger bg-red-50' : 'border-line',
            )}
          >
            <input
              type="checkbox"
              checked={consent}
              onChange={(event) => setConsent(event.target.checked)}
              disabled={busy}
              aria-invalid={missingConsent || undefined}
              className="mt-0.5 h-5 w-5 shrink-0 accent-violet-700"
            />
            <span className="text-[0.88rem] leading-relaxed text-body">{contract.consentText}</span>
          </label>
          {missingConsent ? <p className="mt-1 px-1 text-[0.8rem] font-medium text-danger">Please tick the box to agree.</p> : null}

          <Button type="submit" size="lg" className="mt-6 w-full" disabled={busy}>
            {busy ? 'Signing…' : 'Sign my contract'}
          </Button>
          <p className="mt-3 text-center text-[0.8rem] text-muted">
            Questions about the contract? Reply to the email you received before signing.
          </p>
        </Card>
      </div>
    </AppShell>
  );
}

export default ContractSignPage;
