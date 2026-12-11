/**
 * The single place the client talks to the API.
 *
 * Same-origin by design — nginx serves the build and proxies `/api` in
 * production, and vite.config.js mirrors that in development — so there is no
 * base URL to configure and CORS never has to exist anywhere.
 */

export class ApiError extends Error {
  constructor(message, { status, payload } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.payload = payload;
  }
}

const FRIENDLY = {
  0: 'We could not reach our servers. Check your connection and try again.',
  429: 'Too many attempts from this connection. Please wait a moment and try again.',
  503: 'We could not save that just now. Please try again shortly.',
};

async function request(path, { body, method = 'GET', headers } = {}) {
  let response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      // FormData sets its own multipart boundary — setting Content-Type by
      // hand would corrupt the body.
      headers:
        body instanceof FormData ? headers : { 'Content-Type': 'application/json', ...headers },
      body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(FRIENDLY[0], { status: 0 });
  }

  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new ApiError(
      payload.error || FRIENDLY[response.status] || 'Something went wrong. Please try again.',
      { status: response.status, payload },
    );
  }
  return payload;
}

/** Role copy and the questions — with the marking weights stripped server-side. */
export const fetchRole = (slug) => request(`/recruit/roles/${slug}`);

/** Opens a session so the server can time the application itself. */
export const startApplication = (role) =>
  request('/recruit/applications/start', { method: 'POST', body: { role } });

/**
 * Submits the application.
 *
 * Multipart because it carries the CV. The JSON parts go as string fields,
 * which is what the server expects — one request, so a submission can never
 * half-succeed with the answers stored but the CV lost.
 */
export function submitApplication({
  role,
  details,
  written,
  answers,
  telemetry,
  sessionId,
  cv,
  source,
  captchaToken,
}) {
  const form = new FormData();
  form.set('role', role);
  for (const [key, value] of Object.entries(details)) form.set(key, value ?? '');
  form.set('written', JSON.stringify(written));
  form.set('answers', JSON.stringify(answers));
  form.set('telemetry', JSON.stringify(telemetry));
  if (sessionId) form.set('sessionId', sessionId);
  if (source) form.set('source', source);
  if (cv) form.set('cv', cv, cv.name);
  if (captchaToken) form.set('captchaToken', captchaToken);

  return request('/recruit/applications', { method: 'POST', body: form });
}

/* ── Booking ──────────────────────────────────────────────────────────────
 * The token in the URL is the entire credential — the candidate has no
 * account and never signs in. So it is never put in a query string, where it
 * would end up in proxy and browser history logs; it stays in the path, which
 * the server matches against a stored hash.
 */

/** The slots on offer, plus who they are meeting. Bookable slots only. */
export const fetchBooking = (token) => request(`/recruit/book/${encodeURIComponent(token)}`);

/** Takes a slot. The server re-checks it — the list may be minutes stale. */
export const confirmBooking = (token, startsAt) =>
  request(`/recruit/book/${encodeURIComponent(token)}`, { method: 'POST', body: { startsAt } });

export const rescheduleBooking = (token, startsAt) =>
  request(`/recruit/book/${encodeURIComponent(token)}/reschedule`, {
    method: 'POST',
    body: { startsAt },
  });

export const cancelBooking = (token) =>
  request(`/recruit/book/${encodeURIComponent(token)}/cancel`, { method: 'POST' });

/* ── Onboarding documents ─────────────────────────────────────────────────
 * The same arrangement as booking above, and for the same reason: a tokenised
 * page a selected candidate reaches from an email, with no account behind it.
 * The token stays in the path.
 */

/**
 * What the form needs to draw itself.
 *
 * The fields, their labels and the accepted file types all come from the
 * server, so the form and the values the server accepts cannot drift apart.
 */
export const fetchOnboarding = (token) =>
  request(`/recruit/onboard/${encodeURIComponent(token)}`);

/**
 * The submission: the ID document and the role's bank fields, in one request.
 *
 * Multipart, like the application, so it cannot half-succeed with the bank
 * details stored and the ID lost. `fields` is passed through as the server
 * named them — the client never hardcodes which fields a role asks for.
 */
export function submitOnboarding({ token, fields, idDocument, captchaToken }) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields ?? {})) form.set(key, value ?? '');
  if (idDocument) form.set('idDocument', idDocument, idDocument.name);
  if (captchaToken) form.set('captchaToken', captchaToken);

  return request(`/recruit/onboard/${encodeURIComponent(token)}`, { method: 'POST', body: form });
}

/* ── Admin ────────────────────────────────────────────────────────────────
 * The token is held in sessionStorage rather than localStorage: it should not
 * outlive the browser session, and an admin who closes the tab should be
 * signed out. It is short-lived and signed server-side, so a stale one simply
 * stops working rather than needing revocation.
 */
const TOKEN_KEY = 'fac.admin.token';

export const getAdminToken = () => {
  try {
    return sessionStorage.getItem(TOKEN_KEY);
  } catch {
    // Private browsing, or storage blocked. Sign-in still works for this
    // page load; it just will not survive a refresh.
    return null;
  }
};

export const setAdminToken = (token) => {
  try {
    if (token) sessionStorage.setItem(TOKEN_KEY, token);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    /* ignore — see above */
  }
};

const withAuth = (headers = {}) => {
  const token = getAdminToken();
  return token ? { ...headers, Authorization: `Bearer ${token}` } : headers;
};

export async function adminSignIn(username, password) {
  const result = await request('/recruit/admin/session', {
    method: 'POST',
    body: { username, password },
  });
  setAdminToken(result.token);
  return result;
}

export const adminSignOut = () => setAdminToken(null);

/** Who the held token belongs to. Also the cheapest way to test it is still valid. */
export const adminMe = () => request('/recruit/admin/me', { headers: withAuth() });

export function adminApplications({ status, role, q, page = 1, from, to, sort, ai, scope, interview } = {}) {
  const params = new URLSearchParams();
  if (status && status !== 'all') params.set('status', status);
  if (role && role !== 'all') params.set('role', role);
  // A role's own page: the summary figures are that role's. Absent on /admin.
  if (scope) params.set('scope', scope);
  if (q) params.set('q', q);
  // Both are left off when they mean "no narrowing", so the request says only
  // what was actually asked for. The server ignores anything it does not
  // recognise rather than returning an empty list.
  if (sort) params.set('sort', sort);
  if (ai && ai !== 'all') params.set('ai', ai);
  if (interview && interview !== 'all') params.set('interview', interview);
  // Half-typed dates are left off rather than sent: the server ignores them
  // anyway, and not sending them keeps the request honest about what it asked.
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  params.set('page', String(page));
  return request(`/recruit/admin/applications?${params}`, { headers: withAuth() });
}

export const adminApplication = (id) =>
  request(`/recruit/admin/applications/${id}`, { headers: withAuth() });

/** Who a hand-written email is sent as, and whether mail is really delivered. */
export const adminComposeConfig = () => request('/recruit/admin/compose', { headers: withAuth() });

/**
 * Sends one email a manager wrote to one candidate. `body` is the editor as a
 * tree (features/email/bodyTree.js), never HTML — the server builds the HTML.
 * The recipient is the candidate on file; it is not ours to name here.
 */
export function adminSendEmail(applicantId, { subject, body, cc, bcc, files = [] }) {
  const form = new FormData();
  form.set('subject', subject);
  form.set('body', JSON.stringify(body));
  if (cc) form.set('cc', cc);
  if (bcc) form.set('bcc', bcc);
  for (const file of files) form.append('attachments', file, file.name);
  return request(`/recruit/admin/applications/${applicantId}/email`, {
    method: 'POST',
    body: form,
    headers: withAuth(),
  });
}

/**
 * Accept or decline.
 *
 * `why` is only meaningful on a decline — `{ reason, reasonNote }`, where the
 * note is used only when the reason is 'other'. Left off entirely for an
 * accept, so the request says only what was actually asked.
 */
export const adminDecide = (id, status, why) =>
  request(`/recruit/admin/applications/${id}`, {
    method: 'PATCH',
    body: why ? { status, reason: why.reason, reasonNote: why.reasonNote } : { status },
    headers: withAuth(),
  });

/**
 * The decision after the interview: selected, or not.
 *
 * Takes the INTERVIEW's id, not the applicant's — the decision is about the
 * interview that was attended, which is also why the server refuses it for an
 * interview that is not marked attended.
 *
 * `why` is only meaningful when not selecting — `{ reason, reasonNote }`,
 * where the note is used only when the reason is 'other'. The reason is
 * recorded for the team and never sent to the candidate.
 */
export const adminInterviewDecision = (interviewId, selected, why) =>
  request(`/recruit/admin/interviews/${interviewId}/${selected ? 'select' : 'not-select'}`, {
    method: 'POST',
    body: !selected && why ? { reason: why.reason, reasonNote: why.reasonNote } : {},
    headers: withAuth(),
  });

/**
 * A fresh booking link for an accepted applicant.
 *
 * The previous one stops working — which is the point when the reason for
 * reissuing is that the first went to the wrong address.
 */
export const adminReissueLink = (id) =>
  request(`/recruit/admin/applications/${id}/booking-link`, {
    method: 'POST',
    headers: withAuth(),
  });

/**
 * The onboarding pipeline: everyone past the interview, and the counts.
 *
 * `stage` narrows to one step; anything the server does not recognise is
 * ignored rather than refused, so a stale bookmark still loads.
 */
export function adminOnboarding(stage, role, awaitingPage = 1) {
  const params = new URLSearchParams();
  if (stage) params.set('stage', stage);
  // One role's hires (the role chips); left out, every role.
  if (role) params.set('role', role);
  // The page of the "Awaiting decision" list (20 a page); left out, the first.
  if (awaitingPage > 1) params.set('awaitingPage', String(awaitingPage));
  const query = params.toString();
  return request(`/recruit/admin/onboarding${query ? `?${query}` : ''}`, { headers: withAuth() });
}

/**
 * One candidate's record, including their bank details in full.
 *
 * Separate from the list on purpose: the list never carries bank details or
 * the document key, so opening one person's record is a deliberate act and
 * the server logs it as one.
 */
export const adminOnboardingRecord = (id) =>
  request(`/recruit/admin/onboarding/${encodeURIComponent(id)}`, { headers: withAuth() });

/** The documents are good; let whatever comes next proceed. */
export const adminApproveDocs = (id) =>
  request(`/recruit/admin/onboarding/${encodeURIComponent(id)}/approve-docs`, {
    method: 'POST',
    headers: withAuth(),
  });

/**
 * Ask for the documents again, with a reason the candidate reads.
 *
 * The server mints a new link, which is what kills the old one, and emails it
 * with this reason quoted.
 */
export const adminRequestResubmit = (id, reason) =>
  request(`/recruit/admin/onboarding/${encodeURIComponent(id)}/resubmit-docs`, {
    method: 'POST',
    headers: withAuth(),
    body: { reason },
  });

/**
 * The ID document, downloaded like the CV: it needs the auth header, so it
 * cannot be a plain link.
 *
 * The server sends it as an attachment with an opaque type, so the manager's
 * browser is never asked to interpret a candidate's file. The extension comes
 * from the stored MIME type here rather than from anything the candidate
 * named the file.
 */
export async function adminDownloadIdDocument(id, mime) {
  const response = await fetch(
    `/api/recruit/admin/onboarding/${encodeURIComponent(id)}/document`,
    { headers: withAuth() },
  );
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new ApiError(payload.error || 'Could not download that document.', {
      status: response.status,
      payload,
    });
  }

  const EXT = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png' };
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `id-document.${EXT[mime] ?? 'bin'}`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/**
 * Every email the portal can send, rendered from sample data.
 *
 * Also reports whether mail is actually being delivered — the templates are
 * only half the question.
 */
export const adminTemplates = () => request('/recruit/admin/templates', { headers: withAuth() });

/**
 * The manager's calendar for a date range, as YYYY-MM-DD.
 *
 * The grid comes from the server already worked out — which instants make up
 * a working day across a clock change is arithmetic that should exist once,
 * and it already exists there.
 */
export const adminCalendar = (from, to, role) =>
  request(
    `/recruit/admin/calendar?from=${from}&to=${to}${role ? `&role=${encodeURIComponent(role)}` : ''}`,
    { headers: withAuth() },
  );

/* ── The team (spec §8.1) ───────────────────────────────────────────────── */

/** Everyone with a login. Administrators only. */
export const adminTeam = () => request('/recruit/admin/team', { headers: withAuth() });

export const adminAddTeamMember = (body) =>
  request('/recruit/admin/team', { method: 'POST', body, headers: withAuth() });

/** Changes a role, deactivates, reactivates, or sets someone a new password. */
export const adminUpdateTeamMember = (id, body) =>
  request(`/recruit/admin/team/${id}`, { method: 'PATCH', body, headers: withAuth() });

/** Your own password. Everyone can change theirs; nobody could before. */
export const adminChangePassword = (currentPassword, newPassword) =>
  request('/recruit/admin/me/password', {
    method: 'PUT',
    body: { currentPassword, newPassword },
    headers: withAuth(),
  });

/* ── Settings (spec §8.3 and §2) ────────────────────────────────────────── */

/** The interviewer, their availability rules, their time off, and the flags. */
export const adminSettings = () => request('/recruit/admin/settings', { headers: withAuth() });

export const adminSaveAvailability = (body) =>
  request('/recruit/admin/settings/availability', { method: 'PUT', body, headers: withAuth() });

/**
 * One role's interview hours: each field its value, or null for "the
 * default's". The default's own hours are saved by adminSaveAvailability.
 */
export const adminSaveRoleHours = (interviewerId, role, fields) =>
  request('/recruit/admin/settings/availability', {
    method: 'PUT',
    body: { interviewerId, role, fields },
    headers: withAuth(),
  });

/** Who else joins interviews: `{ common: [...], roles: { <role>: [...] } }`. */
export const adminSaveGuests = (lists) =>
  request('/recruit/admin/settings/guests', { method: 'PUT', body: lists, headers: withAuth() });

/** One role's own interviewer ({ name, email, title?, timezone? }), or null for the default. */
export const adminSaveRoleInterviewer = (role, interviewer) =>
  request('/recruit/admin/settings/interviewer/role', { method: 'PUT', body: { role, interviewer }, headers: withAuth() });

/**
 * Sends the candidate their video link, and saves it on the interview.
 *
 * Saving is the half that keeps working: both reminders resolve their merge
 * fields when they send, so they carry the link from here on.
 */
export const adminSendMeetingLink = (id, link) =>
  request(`/recruit/admin/applications/${id}/meeting-link`, {
    method: 'POST',
    body: { link },
    headers: withAuth(),
  });

/** The address the interviewer is told about bookings at. */
export const adminSaveInterviewer = (email) =>
  request('/recruit/admin/settings/interviewer', {
    method: 'PUT',
    body: { email },
    headers: withAuth(),
  });

/**
 * Marks a period unavailable.
 *
 * The response reports any interviews already booked inside it. They are not
 * cancelled — the screen shows them so a person can decide.
 */
export const adminAddBlackout = (body) =>
  request('/recruit/admin/settings/blackouts', { method: 'POST', body, headers: withAuth() });

export const adminRemoveBlackout = (id, interviewerId) =>
  request(`/recruit/admin/settings/blackouts/${id}?interviewerId=${interviewerId}`, {
    method: 'DELETE',
    headers: withAuth(),
  });

/** How long a declined applicant's CV is kept. 0 switches deletion off. */
export const adminSetRetention = (months) =>
  request('/recruit/admin/settings/retention', {
    method: 'PUT',
    body: { months },
    headers: withAuth(),
  });

/**
 * How long a not-selected candidate's ID and bank details are kept.
 *
 * Days, not months — the decided period is 30 days, and expressing that in
 * months would mean rounding a deletion deadline. 0 switches deletion off.
 */
export const adminSetOnboardingRetention = (days) =>
  request('/recruit/admin/settings/onboarding-retention', {
    method: 'PUT',
    body: { days },
    headers: withAuth(),
  });

/** Turns one feature flag on or off. */
export const adminSetFlag = (name, enabled) =>
  request(`/recruit/admin/settings/flags/${name}`, {
    method: 'PUT',
    body: { enabled },
    headers: withAuth(),
  });

/**
 * What "Not attended" would do for this applicant -- allowed or not, which
 * path, and the exact email -- without doing it. 404 while switched off.
 */
export const adminNotAttendedPreview = (id) =>
  request(`/recruit/admin/applications/${id}/not-attended`, { headers: withAuth() });

/** Marks the interview missed and offers the final re-book, or ends the application. */
export const adminNotAttended = (id) =>
  request(`/recruit/admin/applications/${id}/not-attended`, {
    method: 'POST',
    headers: withAuth(),
  });

/**
 * The firm cancels the interview and invites them to pick another time. The
 * candidate gets an apology with a new booking link.
 */
export const adminCancelInterview = (id, { rebook = true } = {}) =>
  request(`/recruit/admin/applications/${id}/interview/cancel`, {
    method: 'POST',
    body: { rebook },
    headers: withAuth(),
  });

/** Records whether the candidate turned up. */
export const adminMarkAttendance = (id, status) =>
  request(`/recruit/admin/applications/${id}/interview`, {
    method: 'PATCH',
    body: { status },
    headers: withAuth(),
  });

/** The CV needs the auth header, so it is fetched and handed over as a blob. */
export async function adminDownloadCv(id, filename) {
  const response = await fetch(`/api/recruit/admin/applications/${id}/cv`, { headers: withAuth() });
  if (!response.ok) throw new ApiError('Could not download that CV.', { status: response.status });

  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename || 'cv';
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/**
 * A sales applicant's voice note, as a Blob.
 *
 * Like the CV it needs the auth header, so it cannot be a plain <audio src>:
 * the caller turns the Blob into an object URL. 404 means none was attached,
 * 410 that it was deleted under the retention policy -- the status is kept on
 * the error so the caller can say which.
 */
export async function adminVoiceNote(id) {
  let response;
  try {
    response = await fetch(`/api/recruit/admin/applications/${id}/voice`, { headers: withAuth() });
  } catch {
    throw new ApiError(FRIENDLY[0], { status: 0 });
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    const fallback =
      response.status === 404
        ? 'No voice note on file.'
        : response.status === 410
          ? 'This voice note was deleted under the retention policy.'
          : 'Could not load that voice note.';
    throw new ApiError(payload.error || fallback, { status: response.status, payload });
  }
  return response.blob();
}
export const apiHealth = () => request('/health');

/* ── Contracts ────────────────────────────────────────────────────────────
 * The manager's side of the Contract for Services. Built standalone: none of
 * this touches onboarding until the two are connected in a later phase.
 *
 * The candidate's link is returned once, by send and by resend, and is never
 * readable again -- the server keeps only its hash.
 */
const CONTRACTS = '/recruit/admin/contracts';

/** A PDF that needs the auth header, as a Blob. Errors keep their payload. */
async function contractBlob(path, { method = 'GET', body } = {}) {
  let response;
  try {
    response = await fetch(`/api${CONTRACTS}${path}`, {
      method,
      headers: withAuth(body ? { 'Content-Type': 'application/json' } : {}),
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(FRIENDLY[0], { status: 0 });
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new ApiError(payload.error || FRIENDLY[response.status] || 'Could not open that contract.', {
      status: response.status,
      payload,
    });
  }
  return response.blob();
}

/** Templates, saved defaults, field rules, and what is not ready yet. */
export const adminContractsSetup = () => request(`${CONTRACTS}/setup`, { headers: withAuth() });

export function adminContracts({ filter, q, page = 1, role } = {}) {
  const params = new URLSearchParams();
  if (filter) params.set('filter', filter);
  if (role) params.set('role', role);
  if (q) params.set('q', q);
  if (page > 1) params.set('page', String(page));
  const query = params.toString();
  return request(`${CONTRACTS}${query ? `?${query}` : ''}`, { headers: withAuth() });
}

export const adminContract = (id) =>
  request(`${CONTRACTS}/${encodeURIComponent(id)}`, { headers: withAuth() });

/** The rendered PDF for these fields. Nothing is stored. */
export const adminContractPreview = (templateKey, fields) =>
  contractBlob('/preview', { method: 'POST', body: { templateKey, fields } });

export const adminSendContract = (templateKey, fields) =>
  request(CONTRACTS, { method: 'POST', body: { templateKey, fields }, headers: withAuth() });

export const adminWithdrawContract = (id, reason) =>
  request(`${CONTRACTS}/${encodeURIComponent(id)}/withdraw`, {
    method: 'POST',
    body: { reason },
    headers: withAuth(),
  });

/** A fresh link (the old one stops working) and a new email. */
export const adminResendContract = (id) =>
  request(`${CONTRACTS}/${encodeURIComponent(id)}/resend`, { method: 'POST', headers: withAuth() });

/** Re-hash the contract's stored files against their recorded hashes. */
export const adminVerifyContract = (id) =>
  request(`${CONTRACTS}/${encodeURIComponent(id)}/verify`, { method: 'POST', headers: withAuth() });

/** The stored PDF, checked against its recorded hash by the server. */
export const adminContractPdf = (id, which = 'unsigned') =>
  contractBlob(`/${encodeURIComponent(id)}/pdf${which === 'signed' ? '?which=signed' : ''}`);

export const adminContractSettings = (template = 'sales_sa') =>
  request(`${CONTRACTS}/settings?template=${encodeURIComponent(template)}`, { headers: withAuth() });

/* ── A hire's contract, from their onboarding record ──────────────────── */
const HIRE_CONTRACTS = `${CONTRACTS}/onboarding`;

/** Each hire's latest contract, keyed by onboarding id: the onboarding list's columns. */
export const adminLatestOnboardingContracts = (onboardingIds) =>
  request(`${HIRE_CONTRACTS}?ids=${encodeURIComponent(onboardingIds.join(','))}`, { headers: withAuth() });

/** The hire, what can be done next, and their contracts so far. */
export const adminOnboardingContracts = (onboardingId) =>
  request(`${HIRE_CONTRACTS}/${encodeURIComponent(onboardingId)}`, { headers: withAuth() });

/** Send the hire's contract; with `approve`, approve their documents in the same step. */
export const adminSendOnboardingContract = (onboardingId, fields, { approve = false } = {}) =>
  request(`${HIRE_CONTRACTS}/${encodeURIComponent(onboardingId)}/send`, {
    method: 'POST',
    body: { fields, approve },
    headers: withAuth(),
  });

export const adminMarkHired = (onboardingId) =>
  request(`${HIRE_CONTRACTS}/${encodeURIComponent(onboardingId)}/hired`, { method: 'POST', headers: withAuth() });

/* ── The candidate's contract link ────────────────────────────────────────
 * Public: the token in the link is the only credential. Errors carry a code
 * in `payload.error` ('unavailable', 'signature_rejected', ...) and the
 * sentence to show in `payload.message`.
 */
const SIGNING = '/recruit/contract';

export const fetchContractForSigning = (token) => request(`${SIGNING}/${encodeURIComponent(token)}`);

/** The contract as sent, as bytes for the viewer. */
export async function fetchContractPdf(token) {
  let response;
  try {
    response = await fetch(`/api${SIGNING}/${encodeURIComponent(token)}/pdf`);
  } catch {
    throw new ApiError(FRIENDLY[0], { status: 0 });
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new ApiError(payload.message || 'The contract could not be loaded.', { status: response.status, payload });
  }
  return response.arrayBuffer();
}

/** Plain links, so the browser downloads them itself -- also the accessible way to read the PDF. */
export const contractPdfUrl = (token) => `/api${SIGNING}/${encodeURIComponent(token)}/pdf?download=1`;
export const signedCopyUrl = (downloadToken) => `/api${SIGNING}/copy/${encodeURIComponent(downloadToken)}`;

export const signContractByToken = (token, { signatureImage, consent }) =>
  request(`${SIGNING}/${encodeURIComponent(token)}/sign`, {
    method: 'POST',
    body: { signatureImage, consent: consent === true },
  });

/** One section: 'company', 'signatory' or 'terms'. Administrators only. */
export const adminSaveContractSettings = (section, values, templateKey) =>
  request(`${CONTRACTS}/settings/${encodeURIComponent(section)}`, {
    method: 'PUT',
    body: { values, templateKey },
    headers: withAuth(),
  });

export default request;
