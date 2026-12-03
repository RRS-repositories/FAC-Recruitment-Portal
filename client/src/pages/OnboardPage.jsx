import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { AppShell } from '@/components/layout/AppShell';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { Field, Select, TextInput } from '@/components/ui/Field';
import { Turnstile, captchaConfigured } from '@/components/ui/Turnstile';
import { fetchOnboarding, submitOnboarding } from '@/lib/api';
import { readIntoMemory } from '@/features/role-page/readIntoMemory';
import { noResponse, sendWithRetry } from '@/lib/submitRetry';
import usePageMeta from '@/hooks/usePageMeta';
import { cn } from '@/lib/cn';

/**
 * Where a selected candidate sends their ID and bank details.
 *
 * Not to be confused with OnboardingPage.jsx, which is the manager's pipeline
 * at /admin/onboarding. This is the candidate's own page at /onboard/:token —
 * public, reached from the Selected email, and the only screen in the portal
 * where somebody types an account number.
 *
 * Built on BookingPage's shape, because it is the same kind of thing: a
 * tokenised page personal to one candidate, with no login behind it because
 * they have no account. The token in the URL is the whole credential.
 *
 * ── The form is not written here ───────────────────────────────────────────
 *
 * The fields, their labels, their hints and the accepted file types all
 * arrive from the server (lib/onboarding/roles.js). Nothing here knows that
 * South African hires give a branch code — so the day another role is
 * switched on, with an IFSC code instead, this page renders it correctly
 * without being touched.
 *
 * ── What it never does ─────────────────────────────────────────────────────
 *
 * It does not keep what was typed. No draft in localStorage, no retry buffer:
 * an account number is not something to leave on a shared device because a
 * submission failed. A failure asks them to send it again, which costs a
 * minute and leaves nothing behind.
 */

/**
 * The server answers `expired` and `already_submitted` as codes, not
 * sentences — a message that must not vary is not a message. The wording
 * lives here with the rest of the copy, as the booking page does it.
 */
const DEAD_LINK = {
  /*
   * Deliberately covers two cases in one sentence, because the server cannot
   * tell them apart and must not pretend to.
   *
   * The token is stored only as a hash, and the hash is cleared the moment
   * documents are submitted -- which is what makes the link single use. So a
   * candidate who has already sent everything and a candidate whose link ran
   * out unused both arrive here as "no such token".
   *
   * Saying "expired" alone was wrong for the commoner of the two: somebody
   * who had just sent their bank details was told to ask for a new link, and
   * would reasonably wonder whether anything had arrived. Naming both
   * possibilities is the honest version of what we actually know.
   */
  expired: {
    icon: 'clock',
    // Neutral, not a warning: for most people reaching this the submission
    // worked, and amber on a page about their bank details reads as a problem.
    tone: 'neutral',
    title: 'This link has already been used, or has expired',
    body: 'If you’ve already sent your documents there’s nothing more to do.',
  },
  already_submitted: {
    icon: 'check',
    tone: 'success',
    title: 'We already have these',
    body: 'Your documents are with us and someone is reviewing them. We’ll be in touch — there is nothing more for you to do here.',
  },
};

/** The panel every terminal state uses, so they cannot drift apart. */
function Notice({ icon, tone = 'neutral', title, children }) {
  const TONES = {
    neutral: 'bg-lav text-violet-deep',
    warn: 'bg-amber-100 text-amber-700',
    success: 'bg-cta text-white',
  };
  return (
    <AppShell>
      <Card className="mx-auto my-12 max-w-form text-center">
        <span
          aria-hidden="true"
          className={cn('mx-auto mb-4 grid h-12 w-12 place-items-center rounded-full', TONES[tone])}
        >
          <Icon name={icon} size={22} strokeWidth={2.4} />
        </span>
        <h1 className="text-display-md font-extrabold text-ink">{title}</h1>
        <div className="mt-3 text-[0.95rem] leading-relaxed text-muted">{children}</div>
      </Card>
    </AppShell>
  );
}

/**
 * Shown when every attempt to send got no response at all.
 *
 * Deliberately not submitRetry's own NOT_SENT_MESSAGE, which tells the
 * candidate to choose their CV again — the wrong file and the wrong button on
 * this page. Same situation, different instruction.
 */
const NOT_SENT =
  'That didn’t send — your connection may have dropped, or your phone can no longer open the file you chose. Nothing has been lost: choose your ID document again, then press Send.';

const MB = (bytes) => Math.round((bytes / (1024 * 1024)) * 10) / 10;

/** "pdf, jpg, png" from the server's [".pdf", ".jpg", …], for the eye. */
const extList = (accept) =>
  accept.map((ext) => ext.replace(/^\./, '').toUpperCase()).join(', ');

/**
 * Whether a chosen file can even be sent, checked before it leaves the device.
 *
 * UX only — storeIdDocument checks the real bytes server-side, and that is the
 * boundary. This exists so somebody who picks a 40 MB photo hears about it
 * now rather than after a long upload.
 */
function checkFile(file, { accept, maxBytes }) {
  const name = String(file.name ?? '');
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot).toLowerCase() : '';
  if (!accept.includes(ext)) {
    return `That file type isn’t one we can accept. Please use ${extList(accept)}.`;
  }
  if (file.size > maxBytes) {
    return `That file is ${MB(file.size)} MB. The limit is ${MB(maxBytes)} MB — a photo taken on a phone is usually well under it.`;
  }
  if (file.size === 0) return 'That file is empty. Please choose it again.';
  return '';
}

export function OnboardPage() {
  const { token } = useParams();

  usePageMeta({
    title: 'Send us your documents — Beacon Legal Group',
    // A page reached by a secret link, naming a person and asking for their
    // bank details. It must never appear in a search result.
    robots: 'noindex, nofollow',
  });

  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [deadLink, setDeadLink] = useState(null);
  const [loadError, setLoadError] = useState('');

  const [values, setValues] = useState({});
  const [file, setFile] = useState(null);
  /*
   * An object URL for the chosen image, so they can see what they are about
   * to send.
   *
   * This is the cheapest thing on the page that prevents a resubmission: the
   * commonest reason a manager asks again is a photo too dark or too blurry
   * to read, and the candidate is the only person who can tell before it is
   * sent. Without a preview they find out days later, by email.
   *
   * Images only. A PDF would have to be embedded to be shown, and embedding
   * a candidate's own file is exactly what the manager's download endpoint
   * refuses to do -- the same reasoning applies on this side.
   */
  const [preview, setPreview] = useState(null);
  const [reading, setReading] = useState(false);
  const [fileError, setFileError] = useState('');
  const [invalid, setInvalid] = useState([]);
  const [captchaToken, setCaptchaToken] = useState(null);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [done, setDone] = useState(false);

  const inputRef = useRef(null);
  const errorRef = useRef(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      setData(await fetchOnboarding(token));
    } catch (failure) {
      // 404, 410 and 409 are all "this page has nothing for you", and the
      // server deliberately does not distinguish a wrong token from an
      // expired one.
      const code = failure.payload?.error;
      if (code in DEAD_LINK) setDeadLink(code);
      else setLoadError(failure.message);
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    load();
  }, [load]);

  // A failure has to be announced, not just drawn — on a phone the button
  // that caused it is well below the fold.
  useEffect(() => {
    if (submitError) errorRef.current?.focus();
  }, [submitError]);

  /*
   * Releases the object URL when it is replaced, cleared, or the page goes.
   *
   * An object URL pins the whole file in memory until it is revoked, and this
   * one holds a photograph of somebody's passport. Choosing three files in a
   * row without this would keep all three.
   */
  useEffect(() => {
    if (!preview) return undefined;
    return () => URL.revokeObjectURL(preview);
  }, [preview]);

  const bankFields = data?.bankFields ?? [];
  const idDocument = data?.idDocument ?? null;

  const pick = async (picked) => {
    if (!picked || !idDocument) return;
    const problem = checkFile(picked, idDocument);
    if (problem) {
      setFileError(problem);
      return;
    }
    setFileError('');
    setReading(true);
    try {
      // Copied into memory at selection time: a phone can revoke the picked
      // file's handle before Submit, and the upload then fails minutes later
      // with no reply at all.
      const held = await readIntoMemory(picked);
      setFile(held);
      // Built from the in-memory copy, not the original handle, so the
      // preview cannot outlive the bytes it is showing.
      setPreview(held.type?.startsWith('image/') ? URL.createObjectURL(held) : null);
    } catch {
      setFileError('We couldn’t read that file. Please choose it again.');
    } finally {
      setReading(false);
    }
  };

  const set = (name, value) => {
    setValues((prev) => ({ ...prev, [name]: value }));
    setInvalid((prev) => prev.filter((f) => f !== name));
  };

  const waitingForCaptcha = data?.captcha === 'on' && captchaConfigured && !captchaToken;
  const ready = useMemo(
    () => Boolean(file) && bankFields.every((f) => String(values[f.name] ?? '').trim()),
    [file, bankFields, values],
  );

  const submit = async (event) => {
    event.preventDefault();
    if (submitting || !ready || waitingForCaptcha) return;

    setSubmitting(true);
    setSubmitError('');
    setInvalid([]);
    try {
      /*
       * Retried only when there was no response at all (status 0).
       *
       * A phone on a weak connection loses the upload part-way and the
       * browser reports nothing, which is the one failure where trying again
       * is right. A resend cannot double-submit: the server's UPDATE requires
       * the submission to be unmade, so an attempt that silently succeeded
       * answers the retry as a used link, handled below.
       *
       * Any actual answer from the server -- a rejected field, a bad file, a
       * missing key -- is shown as it is and never retried.
       */
      await sendWithRetry(
        () => submitOnboarding({ token, fields: values, idDocument: file, captchaToken }),
        { canRetry: true },
      );
      // Cleared the moment it is accepted. Nothing is kept for a retry that
      // can no longer happen — the link is single use.
      setValues({});
      setFile(null);
      setPreview(null);
      setDone(true);
    } catch (failure) {
      /*
       * Both of these mean the form on screen can no longer be submitted, so
       * they go to the full-page notice rather than an error above the
       * button. `expired` matters more than it looks: without this branch the
       * candidate would be shown the bare word "expired" as an error message,
       * because that is the code the server sends as its whole body.
       */
      const code = failure.payload?.error;
      if (code === 'already_submitted' || code === 'expired') {
        setDeadLink(code);
        return;
      }

      // Every attempt got no response. Said specifically, because the fix is
      // theirs to make and "something went wrong" does not tell them what.
      setSubmitError(noResponse(failure) ? NOT_SENT : failure.message);
      // The server names the fields it could not accept; marking them is the
      // difference between "complete every field" and knowing which one.
      setInvalid(failure.payload?.fields ?? []);
    } finally {
      setSubmitting(false);
    }
  };

  if (deadLink) {
    const notice = DEAD_LINK[deadLink];
    return (
      <Notice icon={notice.icon} tone={notice.tone} title={notice.title}>
        <p>{notice.body}</p>
      </Notice>
    );
  }

  if (done) {
    return (
      <Notice icon="check" tone="success" title="Thank you — that’s everything">
        <p>
          We have your documents and someone will check them shortly. If anything needs
          correcting we’ll email you; otherwise your contract follows.
        </p>
        <p className="mt-3">You can close this page.</p>
      </Notice>
    );
  }

  if (loading) {
    return (
      <AppShell>
        <Card className="mx-auto my-12 max-w-form text-center">
          <p className="text-[0.95rem] text-muted">Loading…</p>
        </Card>
      </AppShell>
    );
  }

  if (loadError) {
    return (
      <Notice icon="alert" tone="warn" title="We couldn’t load that page">
        <p>{loadError}</p>
        <Button variant="secondary" onClick={load} className="mt-4">
          Try again
        </Button>
      </Notice>
    );
  }

  return (
    <AppShell>
      <div className="mx-auto my-10 max-w-form px-1">
        <header className="mb-6 text-center">
          <span
            aria-hidden="true"
            className="mx-auto mb-4 grid h-12 w-12 place-items-center rounded-full bg-cta text-white"
          >
            <Icon name="shield" size={22} strokeWidth={2.4} />
          </span>
          <h1 className="text-display-md font-extrabold text-ink">
            Welcome aboard, {data.firstName}
          </h1>
          <p className="mt-3 text-[0.95rem] leading-relaxed text-muted">
            Two last things before we can send your contract for{' '}
            <strong className="text-ink">{data.roleTitle}</strong>: proof of who you are, and
            where your salary should go.
          </p>
        </header>

        {/* Set when a manager asked for a resubmission. Shown prominently and
            in their words, because otherwise the candidate has to guess what
            was wrong with what they already sent. */}
        {data.resubmitReason ? (
          <div
            role="status"
            className="mb-6 rounded-panel border-l-4 border-amber-400 bg-amber-50 px-5 py-4"
          >
            <p className="text-[0.84rem] font-bold uppercase tracking-[0.06em] text-amber-700">
              Something needs correcting
            </p>
            <p className="mt-1.5 text-[0.92rem] leading-relaxed text-body">{data.resubmitReason}</p>
          </div>
        ) : null}

        <form onSubmit={submit} noValidate>
          <Card className="mb-5">
            <h2 className="text-[1.05rem] font-extrabold text-ink">Proof of identity</h2>
            <p className="mt-1.5 text-[0.88rem] leading-relaxed text-muted">
              {idDocument.kinds.join(', ')} — a clear photo or scan is fine. {extList(idDocument.accept)},
              up to {MB(idDocument.maxBytes)} MB.
            </p>

            <button
              type="button"
              disabled={reading || submitting}
              onClick={() => inputRef.current?.click()}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault();
                pick(event.dataTransfer.files?.[0]);
              }}
              className={cn(
                'mt-4 grid w-full place-items-center gap-1 rounded-control border-[1.5px] border-dashed px-5 py-8',
                'transition-colors duration-200 hover:border-violet focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet',
                fileError ? 'border-danger' : 'border-line',
                'disabled:cursor-not-allowed disabled:bg-slate-50',
              )}
            >
              <Icon name="upload" size={20} aria-hidden="true" />
              <b className="text-[0.95rem] font-bold text-ink">
                {reading ? 'Reading your document…' : 'Choose your ID document'}
              </b>
              <span className="text-[0.82rem] text-muted">or drag it here</span>
            </button>
            <input
              ref={inputRef}
              type="file"
              accept={idDocument.accept.join(',')}
              className="hidden"
              tabIndex={-1}
              aria-hidden="true"
              onChange={(event) => {
                const picked = event.target.files?.[0];
                // Cleared so choosing the same file twice still fires change.
                event.target.value = '';
                pick(picked);
              }}
            />

            {file ? (
              <div className="mt-3 rounded-control bg-lav p-3">
                <div className="flex items-center gap-2 text-[0.88rem]">
                  <Icon name="file" size={16} aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate font-semibold text-ink">{file.name}</span>
                  <span className="shrink-0 text-muted tabular">{MB(file.size)} MB</span>
                  <button
                    type="button"
                    onClick={() => {
                      setFile(null);
                      setPreview(null);
                    }}
                    disabled={submitting}
                    aria-label={`Remove ${file.name}`}
                    className="shrink-0 rounded p-1 text-muted hover:text-danger focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet"
                  >
                    <Icon name="close" size={16} aria-hidden="true" />
                  </button>
                </div>

                {preview ? (
                  <>
                    {/* Capped in height so a portrait phone photo cannot push
                        the form off the screen. object-contain, never cover:
                        cropping the preview would hide the very edge of a
                        document that is cut off, which is the problem the
                        preview exists to catch. */}
                    <img
                      src={preview}
                      alt="The document you have chosen, as we will receive it"
                      className="mt-3 max-h-64 w-full rounded-control bg-white object-contain"
                    />
                    <p className="mt-2 text-[0.8rem] leading-relaxed text-muted">
                      Please check it is the right way up, fully in frame, and that the text can
                      be read. A blurry photo is the usual reason we have to ask again.
                    </p>
                  </>
                ) : (
                  <p className="mt-2 text-[0.8rem] leading-relaxed text-muted">
                    We can’t show a preview of a PDF here — please make sure you chose the right
                    file.
                  </p>
                )}
              </div>
            ) : null}

            {fileError ? (
              <p role="alert" className="mt-2 text-[0.82rem] font-medium text-danger">
                {fileError}
              </p>
            ) : null}
            {invalid.includes('idDocument') && !fileError ? (
              <p role="alert" className="mt-2 text-[0.82rem] font-medium text-danger">
                Please attach a photo or scan of your ID.
              </p>
            ) : null}
          </Card>

          <Card className="mb-5">
            <h2 className="text-[1.05rem] font-extrabold text-ink">Where your salary goes</h2>
            <p className="mt-1.5 text-[0.88rem] leading-relaxed text-muted">
              Please check these carefully — a wrong digit means a late first payment.
            </p>

            <div className="mt-4 grid gap-4">
              {/* Rendered from the server's list, in its order. The labels and
                  hints are the server's words, so this page needs no knowledge
                  of which country's banking details a role asks for. */}
              {bankFields.map((f) => (
                <Field
                  key={f.name}
                  label={f.label}
                  hint={f.hint || undefined}
                  required
                  error={invalid.includes(f.name) ? 'Please complete this field.' : ''}
                >
                  {(props) =>
                    f.options ? (
                      <Select
                        {...props}
                        name={f.name}
                        value={values[f.name] ?? ''}
                        disabled={submitting}
                        error={invalid.includes(f.name)}
                        onChange={(event) => set(f.name, event.target.value)}
                      >
                        <option value="">Select {f.label.toLowerCase()}</option>
                        {f.options.map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </Select>
                    ) : (
                      <TextInput
                        {...props}
                        name={f.name}
                        value={values[f.name] ?? ''}
                        maxLength={f.max}
                        disabled={submitting}
                        autoComplete="off"
                        error={invalid.includes(f.name)}
                        onChange={(event) => set(f.name, event.target.value)}
                      />
                    )
                  }
                </Field>
              ))}
            </div>
          </Card>

          <Card>
            <p className="flex gap-3 text-[0.85rem] leading-relaxed text-muted">
              <Icon name="shield" size={18} className="mt-0.5 shrink-0 text-violet-deep" aria-hidden="true" />
              <span>
                Your account details are encrypted the moment they reach us, and only the
                manager handling your offer can see them. This link works once and then stops.
              </span>
            </p>

            {data.captcha === 'on' ? <Turnstile onToken={setCaptchaToken} className="mt-4" /> : null}

            {submitError ? (
              <p
                ref={errorRef}
                tabIndex={-1}
                role="alert"
                className="mt-4 rounded-control bg-red-50 px-4 py-3 text-[0.88rem] font-semibold text-danger"
              >
                {submitError}
              </p>
            ) : null}

            <Button
              type="submit"
              className="mt-5 w-full"
              disabled={submitting || !ready || waitingForCaptcha}
            >
              {submitting ? 'Sending…' : 'Send my documents'}
            </Button>

            {!ready && !submitting ? (
              <p className="mt-3 text-center text-[0.8rem] text-muted">
                {file ? 'Please complete every field above.' : 'Please attach your ID document.'}
              </p>
            ) : null}
          </Card>
        </form>
      </div>
    </AppShell>
  );
}

export default OnboardPage;
