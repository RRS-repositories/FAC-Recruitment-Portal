import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { pool } from '../lib/db.js';
import {
  ROLES,
  authenticate,
  hashPassword,
  issueToken,
  requireAdmin,
  requireRole,
  usingBootstrap,
} from '../lib/adminAuth.js';
import { resolveCv, cvExists } from '../lib/storage.js';
import { writtenQuestionsFor } from '../lib/roles.js';
import { publicQuestionsFor } from '../lib/questions.js';
import { parseRange, voiceContentType, voiceFilename } from '../lib/voiceDownload.js';
import { generateBookingToken, tokenExpiry } from '../lib/bookingToken.js';
import {
  notifyCancelledByUs,
  notifyDecision,
  notifyInterviewDecision,
  notifyMeetingLink,
  notifyOnboardResubmit,
  notifyNoShow,
} from '../lib/notify.js';
import { isDeclineReason, NO_REASON } from '../../shared/declineReasons.js';
import { collectsDocuments, onboardingRoleKeys } from '../lib/onboarding/roles.js';
import { bankForManager, detailColumns, tokenDaysFor } from '../lib/onboarding/record.js';
import { deleteIdDocument, idDocumentExists, resolveIdDocument } from '../lib/onboarding/documents.js';
import { onboardKeyProblem, onboardKeyReady } from '../lib/onboardCrypto.js';
import {
  isNotSelectedReason,
  noteForStorage,
  NO_REASON as NOT_SELECTED_NO_REASON,
  reasonForStorage,
} from '../../shared/notSelectedReasons.js';
import { cancelPendingFor, historyFor } from '../lib/outbox.js';
import { describeTemplates } from '../lib/templates.js';
import { mailMode } from '../lib/mailer.js';
import { managerRoute, sendManagerMail } from '../lib/managerMailer.js';
import multer from 'multer';
import { randomUUID } from 'node:crypto';
import {
  EmailInputError,
  LIMITS as EMAIL_LIMITS,
  MANAGER_TEMPLATE,
  checkAttachments,
  checkSubject,
  managerSender,
  parseRecipients,
  renderBody,
} from '../lib/managerEmail.js';
import { captchaMode } from '../lib/captcha.js';
import { llmMode } from '../lib/llm.js';
import { chatMode, chatMissing } from '../lib/chat.js';
import { FLAGS, allFlags, isEnabled, setFlag } from '../lib/flags.js';
import { EMAIL, FIELD_LIMITS } from '../lib/validate.js';
import { addBlackout, listBlackouts, removeBlackout } from '../lib/blackouts.js';
import { loadGuestLists, roleKeys, saveGuestLists } from '../lib/interviewGuests.js';
import { loadRoleInterviewers, saveRoleInterviewer } from '../lib/roleInterviewers.js';
import { loadRoleHours, saveDefaultUntil, saveRoleHours } from '../lib/roleHours.js';

/** A recruit_role from a query or body, or null for "every role". */
const roleParam = (value) => (roleKeys().includes(value) ? value : null);

/**
 * Attended, and not yet decided: interviews with no onboarding record, for an
 * applicant who has none on any interview. Shared by the count and the page so
 * the two can never disagree. Fixed text; the role is $1.
 */
const AWAITING_FROM = `FROM recruit_interviews i
           JOIN recruit_applicants a ON a.id = i.applicant_id
          WHERE i.status = 'attended'
            AND ($1::text IS NULL OR a.role::text = $1)
            AND NOT EXISTS (
                  SELECT 1 FROM recruit_onboarding o
                    JOIN recruit_interviews i2 ON i2.id = o.interview_id
                   WHERE i2.applicant_id = a.id)`;
const AWAITING_PAGE_SIZE = 20;

/** A 1-based page number from the query string; anything else is page 1. */
const pageParam = (value) => {
  const n = Number.parseInt(value, 10);
  return Number.isInteger(n) && n >= 1 && n <= 100000 ? n : 1;
};
import { dueForDeletion, retentionMonths, setRetentionMonths } from '../lib/retention.js';
import {
  dueForOnboardingDeletion,
  setOnboardingRetentionDays,
  uncoveredRecords,
} from '../lib/onboarding/retention.js';
import { buildCalendar } from '../lib/calendar.js';
import { markNotAttended, previewNotAttended } from '../lib/notAttended.js';
import { cancelMeetLink } from '../lib/meetLink.js';
import { REBOOK_WARN_HOURS, attendanceGuard, reissueGuard } from '../lib/rebookPolicy.js';

// The onboarding detail query's column list, fixed when this module loads:
// it is a frozen list of names written in record.js, and nothing a request
// sends can reach it. A named constant rather than a call inside the query,
// so the CRM's SQL gate (scripts/security/sql-scan.mjs) can see that too --
// it accepts a spliced ALL_CAPS constant as code-controlled, and flags a call.
const ONBOARDING_DETAIL_COLUMNS = detailColumns();

/**
 * The manager's view: read applications, accept or decline them.
 *
 * Every response carries personal data, so nothing here is cacheable and
 * nothing is indexable. Decisions are recorded against the person who made
 * them — the whole reason the admin login is per-manager rather than shared.
 */

const PAGE_SIZE = 25;
const STATUSES = new Set(['pending', 'accepted', 'declined']);

/**
 * The sorts the list will honour. Anything else is newest-first.
 *
 * Sorting happens HERE rather than in the browser because the list is
 * paginated: sorted on the client, "highest score first" would order the
 * twenty-five rows already on screen and quietly mean "the best of page one".
 */
const SORTS = new Set(['score_desc', 'score_asc', 'duration_desc', 'duration_asc']);

/** The AI-check bands a manager can narrow to. `all` is simply no filter. */
const AI_LEVELS = new Set(['clean', 'possible', 'ai_used']);

/*
 * The interview filter: the status of the applicant's latest interview, the
 * same one the list shows on each row (LIST's lateral join, with the same rule
 * about withdrawn re-book links). 'invited' is what the row calls "Link sent".
 * An allow-list like AI_LEVELS; anything else means no narrowing.
 */
const INTERVIEW_FILTERS = new Set(['invited', 'booked', 'no_show']);

/*
 * The hiring stages, in pipeline order. Mirrors recruit_hire_stage in
 * recruit_019 -- the enum is the source of truth, and this is the order the
 * stat cards are drawn in, which SQL has no opinion about.
 *
 * Only the first two are reachable today; the rest arrive with the onboarding
 * phases, and are listed now so the screen needs no change when they do.
 */
const HIRE_STAGES = new Set([
  'selected',
  'not_selected',
  'documents_submitted',
  'documents_approved',
  'contract_sent',
  'contract_signed',
  'hired',
]);

const LIST = `
  SELECT a.id, a.created_at, a.role, a.full_name, a.email, a.phone,
         a.rule_score, a.final_score, a.status, a.duration_sec,
         a.ai_use_level, a.ai_use_score, a.ai_use_reasons,
         a.decided_by_email, a.decided_at, a.cv_filename, a.cv_deleted_at,
         -- Through to_jsonb, not by name, so the applicant list -- the page
         -- managers live on -- cannot break if code lands before recruit_015.
         COALESCE((to_jsonb(a) ->> 'do_not_rehire')::boolean, false) AS do_not_rehire,
         to_jsonb(a) ->> 'do_not_rehire_reason' AS do_not_rehire_reason,
         i.id AS interview_id,
         i.status AS interview_status, i.starts_at AS interview_at,
         -- The post-interview decision, if one has been taken (recruit_019).
         -- Referenced plainly rather than through to_jsonb because this is a
         -- missing TABLE, not a missing column, and no trick hides that: the
         -- deploy applies migrations before restarting, which is the procedure
         -- in the runbook and the order this depends on.
         (SELECT o.stage::text FROM recruit_onboarding o
           WHERE o.interview_id = i.id) AS hire_stage,
         -- The no-show re-book's chips: whether the latest interview is a final
         -- chance, when its link runs out, and how many interviews were missed.
         -- Same to_jsonb rule as above.
         i.is_final_chance AS interview_final_chance,
         i.token_expires_at AS interview_expires_at,
         (SELECT count(*)::int FROM recruit_interviews n
           WHERE n.applicant_id = a.id AND n.status = 'no_show') AS no_show_count
    FROM recruit_applicants a
    LEFT JOIN LATERAL (
      SELECT li.id, li.status, li.starts_at, li.token_expires_at,
             COALESCE((to_jsonb(li) ->> 'is_final_chance')::boolean, false) AS is_final_chance
        FROM recruit_interviews li
       WHERE li.applicant_id = a.id
         -- A re-book link that was withdrawn ("they did attend") or ran out is
         -- not the interview to show: the one it was offered for is. Without
         -- this, correcting a mistaken "Not attended" would leave the row
         -- reading "Cancelled" instead of "Attended". No re-book rows, no
         -- change.
         AND NOT (li.status = 'cancelled' AND to_jsonb(li) ->> 'rebook_of_interview_id' IS NOT NULL)
       ORDER BY li.created_at DESC LIMIT 1
    ) i ON true
   WHERE ($1::recruit_status IS NULL OR a.status = $1)
     AND ($2::recruit_role  IS NULL OR a.role = $2)
     AND ($3::text IS NULL
          OR a.full_name ILIKE '%' || $3 || '%'
          OR a.email::text ILIKE '%' || $3 || '%')
     AND ($6::date IS NULL OR a.created_at >= $6::date)
     AND ($7::date IS NULL OR a.created_at < ($7::date + 1))
     AND ($8::text IS NULL OR a.ai_use_level = $8)
     AND ($10::text IS NULL OR i.status::text = $10)
   ORDER BY
     -- One ORDER BY with the choice as a parameter, rather than SQL built by
     -- string concatenation. $9 can only ever be one of the handful of values
     -- SORTS allows, so this cannot be turned into an injection even if the
     -- allow-list above it were ever removed.
     --
     -- NULLS LAST throughout, deliberately: an applicant whose score or
     -- duration was never recorded should sit at the bottom of either
     -- direction, not float to the top of "lowest first" and look like the
     -- worst candidate.
     CASE WHEN $9 = 'score_desc'    THEN a.final_score  END DESC NULLS LAST,
     CASE WHEN $9 = 'score_asc'     THEN a.final_score  END ASC  NULLS LAST,
     CASE WHEN $9 = 'duration_desc' THEN a.duration_sec END DESC NULLS LAST,
     CASE WHEN $9 = 'duration_asc'  THEN a.duration_sec END ASC  NULLS LAST,
     -- Always the last word, so a page of equal scores keeps a stable order
     -- rather than shuffling between requests and repeating or skipping rows
     -- across pagination.
     a.created_at DESC
   LIMIT $4 OFFSET $5
`;

const COUNT = `
  SELECT count(*)::int AS total
    FROM recruit_applicants a
   WHERE ($1::recruit_status IS NULL OR a.status = $1)
     AND ($2::recruit_role  IS NULL OR a.role = $2)
     AND ($3::text IS NULL
          OR a.full_name ILIKE '%' || $3 || '%'
          OR a.email::text ILIKE '%' || $3 || '%')
     AND ($4::date IS NULL OR a.created_at >= $4::date)
     AND ($5::date IS NULL OR a.created_at < ($5::date + 1))
     AND ($6::text IS NULL OR a.ai_use_level = $6)
     -- The interview filter, on the latest interview as LIST judges it.
     AND ($7::text IS NULL OR (SELECT li.status::text FROM recruit_interviews li
           WHERE li.applicant_id = a.id
             AND NOT (li.status = 'cancelled' AND to_jsonb(li) ->> 'rebook_of_interview_id' IS NOT NULL)
           ORDER BY li.created_at DESC LIMIT 1) = $7)
`;

/**
 * The counts beside the status filters.
 *
 * Scoped by role, search and dates but NOT by status -- the whole point of
 * "Accepted 4" is to tell you what you would get if you clicked it, which a
 * count that already had the status applied could never do.
 */
const TAB_COUNTS = `
  SELECT
    count(*)::int                                      AS total,
    count(*) FILTER (WHERE a.status = 'pending')::int  AS pending,
    count(*) FILTER (WHERE a.status = 'accepted')::int AS accepted,
    count(*) FILTER (WHERE a.status = 'declined')::int AS declined
  FROM recruit_applicants a
  WHERE ($1::recruit_role IS NULL OR a.role = $1)
    AND ($2::text IS NULL
         OR a.full_name ILIKE '%' || $2 || '%'
         OR a.email::text ILIKE '%' || $2 || '%')
    AND ($3::date IS NULL OR a.created_at >= $3::date)
    AND ($4::date IS NULL OR a.created_at < ($4::date + 1))
    -- The AI filter narrows these too, or a pill reading "Accepted 4" would
    -- open a list of two and the numbers on the screen would contradict
    -- each other.
    AND ($5::text IS NULL OR a.ai_use_level = $5)
    -- And the interview filter, for the same reason.
    AND ($6::text IS NULL OR (SELECT li.status::text FROM recruit_interviews li
           WHERE li.applicant_id = a.id
             AND NOT (li.status = 'cancelled' AND to_jsonb(li) ->> 'rebook_of_interview_id' IS NOT NULL)
           ORDER BY li.created_at DESC LIMIT 1) = $6)
`;

// The summary counts every application, not just the filtered page: it is the
// state of the pipeline, and a figure that moved when you typed in the search
// box would be worse than no figure at all. $1 is the page's scope: null on
// /admin (the whole pipeline, as it always was), one role on that role's own
// page, where the pipeline in question is that role's.
const SUMMARY = `
  SELECT
    count(*)::int                                              AS total,
    count(*) FILTER (WHERE a.status = 'pending')::int          AS pending,
    count(*) FILTER (WHERE a.status = 'accepted')::int         AS accepted,
    count(*) FILTER (WHERE a.status = 'declined')::int         AS declined,
    count(*) FILTER (WHERE a.ai_use_level <> 'clean')::int     AS ai_flagged,
    count(*) FILTER (WHERE i.status = 'booked')::int           AS booked,
    count(*) FILTER (WHERE i.status = 'no_show')::int          AS no_shows
  FROM recruit_applicants a
  LEFT JOIN LATERAL (
    SELECT status FROM recruit_interviews
     WHERE applicant_id = a.id ORDER BY created_at DESC LIMIT 1
  ) i ON true
  WHERE ($1::recruit_role IS NULL OR a.role = $1)
`;

/**
 * Final re-book links that are out and not yet used -- the "Re-books pending"
 * figure, and the banner for the ones about to run out.
 *
 * Whole pipeline, like SUMMARY, not the filtered page. Only an accepted
 * applicant whose LATEST interview is the unbooked final chance counts: once
 * they book, or the link expires and the sweep closes the application, it is
 * no longer pending. Through to_jsonb, like every new read. $1 is the page's
 * scope, as for SUMMARY.
 */
const REBOOKS = `
  SELECT a.id, a.full_name, a.email, i.token_expires_at
    FROM recruit_applicants a
    JOIN LATERAL (
      SELECT li.status, li.token_expires_at,
             COALESCE((to_jsonb(li) ->> 'is_final_chance')::boolean, false) AS is_final_chance
        FROM recruit_interviews li
       WHERE li.applicant_id = a.id ORDER BY li.created_at DESC LIMIT 1
    ) i ON true
   WHERE ($1::recruit_role IS NULL OR a.role = $1)
     AND a.status = 'accepted'
     AND i.status = 'invited'
     AND i.is_final_chance
     AND i.token_expires_at > now()
   ORDER BY i.token_expires_at
`;

export function createAdminRouter() {
  const router = Router();

  // Sign-in is rate limited far harder than the read endpoints: it is the one
  // place a password can be guessed at.
  const loginLimiter = rateLimit({
    windowMs: Number(process.env.ADMIN_LOGIN_WINDOW_MS || 15 * 60 * 1000),
    limit: Number(process.env.ADMIN_LOGIN_MAX || 10),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { ok: false, error: 'Too many sign-in attempts. Please wait and try again.' },
  });

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store, max-age=0');
    res.set('X-Robots-Tag', 'noindex, nofollow');
    next();
  });

  /** Exchange a username and password for a short-lived token. */
  router.post('/session', loginLimiter, async (req, res) => {
    if (!process.env.ADMIN_TOKEN_SECRET) {
      return res.status(503).json({ ok: false, error: 'Admin access is not configured.' });
    }

    try {
      const admin = await authenticate(req.body?.username, req.body?.password);
      if (!admin) {
        // One message for both wrong-username and wrong-password: telling them
        // apart is a free hint about which half to keep guessing.
        console.warn(`[fac-recruit] failed admin sign-in for "${req.body?.username ?? ''}"`);
        return res.status(401).json({ ok: false, error: 'Those details were not recognised.' });
      }

      return res.json({
        ok: true,
        token: issueToken(admin),
        email: admin.email,
        role: admin.role,
      });
    } catch (error) {
      console.error('[fac-recruit] sign-in failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not check those details.' });
    }
  });

  // Everything past here needs a valid token.
  router.use(requireAdmin());

  router.get('/me', (req, res) => res.json({ ok: true, admin: req.admin }));

  /**
   * Changing your own password.
   *
   * Not an administrator's job — everyone should be able to change their own,
   * and until now nobody could change theirs at all. The current one is asked
   * for because a borrowed, still-signed-in browser should not be enough to
   * lock the real owner out.
   */
  router.put('/me/password', async (req, res) => {
    const { currentPassword, newPassword } = req.body ?? {};

    if (typeof newPassword !== 'string' || newPassword.length < 12) {
      return res.status(400).json({
        ok: false,
        error: 'Use at least 12 characters. This guards real candidates\' personal data.',
      });
    }
    if (req.admin.source !== 'database') {
      return res.status(409).json({
        ok: false,
        error: 'This sign-in comes from the server configuration. Create a proper account first.',
      });
    }

    try {
      const proven = await authenticate(req.admin.username, currentPassword);
      if (!proven) {
        return res.status(401).json({ ok: false, error: 'That current password is not right.' });
      }

      await pool.query(
        'UPDATE recruit_admins SET password_hash = $2, updated_at = now() WHERE id = $1',
        [req.admin.id, hashPassword(newPassword)],
      );
      console.log(`[fac-recruit] ${req.admin.email} changed their own password`);
      return res.json({ ok: true });
    } catch (error) {
      console.error('[fac-recruit] password change failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not change your password.' });
    }
  });

  /* ── The team. Administrators only. ─────────────────────────────────────
   *
   * Spec §8.1 asks for a permission around the recruitment feature. This is
   * the half of it that decides who gets one at all — and it is separated
   * from reviewing candidates on purpose: someone hired to screen CVs should
   * not also be able to hand out logins.
   */
  const admins = Router();
  admins.use(requireRole('administrator'));

  admins.get('/', async (_req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT id, username, email, full_name, role, active, created_by_email,
                created_at, last_seen_at
           FROM recruit_admins
          ORDER BY active DESC, username`,
      );
      return res.json({ ok: true, admins: rows, bootstrap: await usingBootstrap() });
    } catch (error) {
      console.error('[fac-recruit] team list failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not load the team.' });
    }
  });

  admins.post('/', async (req, res) => {
    const { username, email, fullName, password, role } = req.body ?? {};

    if (!/^[a-zA-Z0-9._-]{2,40}$/.test(username ?? '')) {
      return res.status(400).json({
        ok: false,
        error: 'A username is 2 to 40 letters, numbers, dots, dashes or underscores.',
      });
    }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email ?? '')) {
      return res.status(400).json({ ok: false, error: 'That does not look like an email address.' });
    }
    if (typeof password !== 'string' || password.length < 12) {
      return res.status(400).json({
        ok: false,
        error: 'Use at least 12 characters. This guards real candidates\' personal data.',
      });
    }
    if (!ROLES.includes(role)) {
      return res.status(400).json({ ok: false, error: 'Pick a reviewer or an administrator.' });
    }

    try {
      /*
       * The first account has to be an administrator.
       *
       * Creating a reviewer first closes the bootstrap — an account exists, so
       * ADMIN_USERS stops being accepted — while leaving nobody who can reach
       * this screen. The portal ends up with no way to administer it short of
       * editing the database by hand. The last-administrator guard below does
       * not catch this, because there was never an administrator to be the
       * last one.
       */
      if (await usingBootstrap()) {
        if (role !== 'administrator') {
          return res.status(400).json({
            ok: false,
            error:
              'The first account has to be an administrator, so somebody can add everybody else. ' +
              'You can add reviewers straight after.',
          });
        }
      }

      const { rows } = await pool.query(
        `INSERT INTO recruit_admins (username, email, full_name, password_hash, role, created_by_email)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, username, email, full_name, role, active, created_at`,
        [username, email, fullName?.trim() || null, hashPassword(password), role, req.admin.email],
      );

      console.log(`[fac-recruit] ${req.admin.email} added ${username} as ${role}`);
      return res.status(201).json({ ok: true, admin: rows[0] });
    } catch (error) {
      // 23505 = unique_violation, which here is the username or the email.
      if (error.code === '23505') {
        return res.status(409).json({
          ok: false,
          error: 'Somebody already has that username or email address.',
        });
      }
      console.error('[fac-recruit] adding a colleague failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not add them.' });
    }
  });

  /** Change a role, deactivate, reactivate, or set a new password for someone. */
  admins.patch('/:id', async (req, res) => {
    const { role, active, password } = req.body ?? {};
    const id = Number(req.params.id);

    if (role !== undefined && !ROLES.includes(role)) {
      return res.status(400).json({ ok: false, error: 'Pick a reviewer or an administrator.' });
    }
    if (password !== undefined && (typeof password !== 'string' || password.length < 12)) {
      return res.status(400).json({ ok: false, error: 'Use at least 12 characters.' });
    }

    /*
     * The two ways to lock everybody out, refused.
     *
     * Removing your own access, or demoting yourself, are both things that
     * would leave the portal with one fewer administrator — and if you are the
     * last one, with none at all and no way back in except editing the server.
     * Someone else can do either of these to you; you cannot do them to
     * yourself.
     */
    if (id === req.admin.id && (active === false || role === 'reviewer')) {
      return res.status(409).json({
        ok: false,
        error: 'You cannot remove your own administrator access. Ask a colleague to do it.',
      });
    }

    try {
      if (role === 'reviewer' || active === false) {
        const { rows: others } = await pool.query(
          `SELECT count(*)::int AS n FROM recruit_admins
            WHERE role = 'administrator' AND active AND id <> $1`,
          [id],
        );
        if (others[0].n === 0) {
          return res.status(409).json({
            ok: false,
            error: 'That is the last administrator. Make somebody else one first.',
          });
        }
      }

      const { rows } = await pool.query(
        `UPDATE recruit_admins
            SET role          = COALESCE($2, role),
                active        = COALESCE($3, active),
                password_hash = COALESCE($4, password_hash),
                updated_at    = now()
          WHERE id = $1
          RETURNING id, username, email, full_name, role, active`,
        [id, role ?? null, active ?? null, password ? hashPassword(password) : null],
      );
      if (!rows[0]) return res.status(404).json({ ok: false, error: 'No such person.' });

      console.log(
        `[fac-recruit] ${req.admin.email} updated ${rows[0].username}` +
          `${role ? ` role=${role}` : ''}${active !== undefined ? ` active=${active}` : ''}` +
          `${password ? ' (new password)' : ''}`,
      );
      return res.json({ ok: true, admin: rows[0] });
    } catch (error) {
      console.error('[fac-recruit] updating a colleague failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not save that.' });
    }
  });

  router.use('/team', admins);

  /**
   * Every email the portal can send, rendered from invented sample data.
   *
   * A manager should be able to read what a candidate will receive BEFORE
   * anybody receives it — a rejection letter is not something to discover the
   * wording of afterwards. Nothing here touches a real record: the samples are
   * fixed, so this page cannot leak an applicant.
   *
   * `mailMode` is on the response because the templates are only half the
   * question. The other half is whether any of it is actually being sent.
   */
  router.get('/templates', (_req, res) =>
    res.json({ ok: true, mode: mailMode(), templates: describeTemplates() }),
  );

  /**
   * Everything on the settings screen: who interviews, the rules that decide
   * which slots exist, the periods they are unavailable, and the flags.
   *
   * Spec §8.3. Until now these rules could only be changed by running SQL
   * against production, which is not a thing anyone should have to do to move
   * lunch by half an hour.
   */
  router.get('/settings', async (req, res) => {
    try {
      const { rows: interviewers } = await pool.query(
        `SELECT i.id, i.full_name, i.email, i.personal_timezone, i.active,
                r.timezone, r.weekdays, r.day_start, r.day_end, r.slot_minutes,
                r.buffer_minutes, r.min_notice_hours, r.max_days_ahead, r.blocks
           FROM recruit_interviewers i
           -- The default rule only: since recruit_018 an interviewer can also
           -- have a rule per role, and joining those would return the same
           -- interviewer several times over.
           LEFT JOIN recruit_availability_rules r
                  ON r.interviewer_id = i.id AND to_jsonb(r) ->> 'role' IS NULL
          WHERE i.active
          ORDER BY i.id`,
      );
      if (!interviewers[0]) {
        return res.status(503).json({ ok: false, error: 'No interviewer is configured.' });
      }

      // What is about to be deleted, so the policy is visible rather than
      // something that quietly happens overnight.
      const { months, due } = await dueForDeletion();

      /*
       * The same, for onboarding documents -- plus the number of documents no
       * rule covers.
       *
       * That second number is the important one. The portal holds government
       * ID and bank details for stages this sweep deliberately will not touch
       * (see lib/onboarding/retention.js), and a retention policy with a
       * silent gap is how a passport scan is still on a disk three years
       * later. Reported so it is a figure somebody can be asked about.
       */
      const onboardingRetention = await dueForOnboardingDeletion();
      const uncovered = await uncoveredRecords();

      return res.json({
        ok: true,
        you: req.admin,
        interviewer: interviewers[0],
        // The default's hours and each role's overrides over them
        // (recruit_023), and who else joins the interviews. `ready` is false
        // until the migration is applied, and the screen says so.
        hours: await loadRoleHours(interviewers[0].id),
        guests: await loadGuestLists(),
        // Each role's own interviewer, or null where it uses the default.
        roleInterviewers: await loadRoleInterviewers(),
        blackouts: await listBlackouts(interviewers[0].id),
        flags: await allFlags(),
        mailMode: mailMode(),
        // Whether the public form is actually protected. A widget on the page
        // is not the control; the server verifying the token is, and only this
        // knows whether it does.
        captchaMode: captchaMode(),
        // Same reason as captchaMode: the switch on the page is not the
        // control. Without a model key nothing reads the written answers, so
        // an empty "AI used" column means the check is not running rather
        // than that nobody is cheating -- and those look identical.
        aiReviewMode: llmMode(),
        // Same reason again: nothing on screen distinguishes "no interview was
        // posted to the channel" from "posting was never switched on".
        chatMode: chatMode(),
        chatMissing: chatMissing(),
        // Same reason a fourth time, and the sharpest case of it. Without a
        // usable key no document link is ever minted, so every selected
        // candidate silently gets the Selected email with no link in it --
        // which looks exactly like a feature nobody has used yet. Settings
        // says the key is missing, and the switch below refuses to turn
        // onboarding on until it is there.
        onboardingMode: onboardKeyReady() ? 'on' : 'off',
        onboardingMissing: onboardKeyProblem(),
        // Which roles collect documents at all, from the registry rather than
        // a list typed here, so switching a role on cannot leave this stale.
        onboardingRoles: onboardingRoleKeys(),
        retention: { months, dueCount: due.length },
        onboardingRetention: {
          days: onboardingRetention.days,
          dueCount: onboardingRetention.due.length,
          // Documents nothing will ever delete, by stage. Zero is the number
          // worth seeing here; anything else is a question.
          uncoveredCount: uncovered.total,
          uncoveredByStage: uncovered.byStage,
        },
      });
    } catch (error) {
      console.error('[fac-recruit] settings load failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not load the settings.' });
    }
  });

  /**
   * The address the interviewer is told about bookings at.
   *
   * Its own route rather than part of the availability form: it is the one
   * field here that decides whether a person hears about an interview at all,
   * and it should not be saveable as a side effect of moving working hours.
   */
  router.put('/settings/interviewer', requireRole('administrator'), async (req, res) => {
    const email = String(req.body?.email ?? '').trim();

    if (!email) return res.status(400).json({ ok: false, error: 'Enter an email address.' });
    if (email.length > FIELD_LIMITS.email) {
      return res.status(400).json({ ok: false, error: 'That email address is too long.' });
    }
    if (!EMAIL.test(email)) {
      return res.status(400).json({ ok: false, error: 'Enter a valid email address.' });
    }

    try {
      const { rows } = await pool.query(
        `UPDATE recruit_interviewers SET email = $1
          WHERE id = (SELECT id FROM recruit_interviewers WHERE active ORDER BY id LIMIT 1)
      RETURNING id, full_name, email`,
        [email],
      );
      if (!rows[0]) {
        return res.status(503).json({ ok: false, error: 'No interviewer is configured.' });
      }
      return res.json({ ok: true, interviewer: rows[0] });
    } catch (error) {
      console.error('[fac-recruit] interviewer email save failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not save that address.' });
    }
  });

  /** Changes the availability rules. */
  router.put('/settings/availability', requireRole('administrator'), async (req, res) => {
    const { interviewerId, dayStart, dayEnd, weekdays, slotMinutes, minNoticeHours, maxDaysAhead, blocks } =
      req.body ?? {};

    /*
     * One role's hours: only what differs from the default, each field its
     * value or null for "the default's" (lib/roleHours.js). The default row
     * is untouched by this branch.
     */
    if (req.body?.role !== undefined && req.body?.role !== null) {
      try {
        const hours = await saveRoleHours({ interviewerId: Number(interviewerId), role: req.body.role, fields: req.body.fields });
        console.log(`[fac-recruit] ${req.admin.email} changed the interview hours for ${req.body.role}`);
        return res.json({ ok: true, hours });
      } catch (error) {
        if ([400, 404, 409].includes(error.status)) return res.status(error.status).json({ ok: false, error: error.message });
        console.error('[fac-recruit] role hours update failed:', error.message);
        return res.status(503).json({ ok: false, error: 'Could not save those hours.' });
      }
    }

    // Checked here rather than trusted to the form: these values decide what a
    // candidate is offered, and a day that ends before it starts would empty
    // the calendar with no error anywhere.
    const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
    if (!clock.test(dayStart ?? '') || !clock.test(dayEnd ?? '')) {
      return res.status(400).json({ ok: false, error: 'Times must look like 09:00.' });
    }
    if (dayEnd <= dayStart) {
      return res.status(400).json({ ok: false, error: 'The day must end after it starts.' });
    }
    if (!Array.isArray(weekdays) || weekdays.length === 0) {
      return res.status(400).json({ ok: false, error: 'Pick at least one working day.' });
    }
    if (![15, 20, 30, 45, 60].includes(Number(slotMinutes))) {
      return res.status(400).json({ ok: false, error: 'That interview length is not one of the options.' });
    }

    try {
      const { rows } = await pool.query(
        `UPDATE recruit_availability_rules
            SET day_start = $2, day_end = $3, weekdays = $4, slot_minutes = $5,
                min_notice_hours = $6, max_days_ahead = $7, blocks = $8::jsonb
          -- The default rule only. A role with hours of its own (recruit_018)
          -- keeps them: this screen sets the hours every other role follows,
          -- and must not quietly overwrite the India ones.
          WHERE interviewer_id = $1 AND to_jsonb(recruit_availability_rules) ->> 'role' IS NULL
          RETURNING *`,
        [
          interviewerId,
          dayStart,
          dayEnd,
          // ISO weekdays: Monday 1 through Sunday 7. Zero is not a day.
          weekdays.map(Number).filter((d) => d >= 1 && d <= 7),
          Number(slotMinutes),
          Math.max(0, Number(minNoticeHours) || 0),
          Math.min(90, Math.max(1, Number(maxDaysAhead) || 14)),
          JSON.stringify(Array.isArray(blocks) ? blocks : []),
        ],
      );
      if (!rows[0]) return res.status(404).json({ ok: false, error: 'No rules for that interviewer.' });

      // The last bookable date, only when the screen sends one -- it does
      // once recruit_023 is applied. Its own statement, so the hours above
      // save exactly as they always did.
      if (Object.prototype.hasOwnProperty.call(req.body ?? {}, 'bookableUntil')) {
        await saveDefaultUntil({ interviewerId, bookableUntil: req.body.bookableUntil });
      }

      console.log(`[fac-recruit] ${req.admin.email} changed the availability rules`);
      return res.json({ ok: true, rule: rows[0], hours: await loadRoleHours(interviewerId) });
    } catch (error) {
      if ([400, 409].includes(error.status)) return res.status(error.status).json({ ok: false, error: error.message });
      console.error('[fac-recruit] availability update failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not save those rules.' });
    }
  });

  /**
   * Who else joins the interviews: one list for every interview, and one per
   * role added on top (lib/interviewGuests.js). Saving replaces both, so from
   * then on Settings -- not .env -- decides.
   */
  router.put('/settings/guests', requireRole('administrator'), async (req, res) => {
    try {
      const guests = await saveGuestLists(
        { common: req.body?.common, roles: req.body?.roles },
        { adminEmail: req.admin.email },
      );
      console.log(`[fac-recruit] ${req.admin.email} changed the interview guest lists`);
      return res.json({ ok: true, guests });
    } catch (error) {
      if (error.status === 400) return res.status(400).json({ ok: false, error: error.message });
      console.error('[fac-recruit] guest lists save failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not save the guest lists.' });
    }
  });

  /*
   * One role's own interviewer -- who its interviews are with -- or, with
   * `interviewer: null`, back to the default. Never the diary: slots still
   * come from the one interviewer's hours (lib/roleInterviewers.js).
   */
  router.put('/settings/interviewer/role', requireRole('administrator'), async (req, res) => {
    try {
      const role = roleParam(req.body?.role);
      if (!role) return res.status(400).json({ ok: false, error: 'Choose a role.' });
      const interviewers = await saveRoleInterviewer(
        { role, interviewer: req.body?.interviewer ?? null },
        { adminEmail: req.admin.email },
      );
      console.log(`[fac-recruit] ${req.admin.email} changed the interviewer for ${role}`);
      return res.json({ ok: true, roleInterviewers: interviewers });
    } catch (error) {
      if (error.status === 400) return res.status(400).json({ ok: false, error: error.message });
      console.error('[fac-recruit] role interviewer save failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not save the interviewer.' });
    }
  });

  /** Marks a period unavailable. */
  router.post('/settings/blackouts', requireRole('administrator'), async (req, res) => {
    try {
      const { blackout, clashes } = await addBlackout({
        interviewerId: req.body?.interviewerId,
        startsAt: req.body?.startsAt,
        endsAt: req.body?.endsAt,
        reason: req.body?.reason,
        createdByEmail: req.admin.email,
      });
      // Booked interviews inside the period are reported, never cancelled.
      // Marking yourself away is not the same as calling off three interviews.
      return res.status(201).json({ ok: true, blackout, clashes });
    } catch (error) {
      if (error.status === 400) return res.status(400).json({ ok: false, error: error.message });
      console.error('[fac-recruit] blackout failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not save that.' });
    }
  });

  router.delete('/settings/blackouts/:id', requireRole('administrator'), async (req, res) => {
    try {
      const removed = await removeBlackout(req.params.id, Number(req.query.interviewerId));
      if (!removed) return res.status(404).json({ ok: false, error: 'No such entry.' });
      return res.json({ ok: true });
    } catch (error) {
      console.error('[fac-recruit] blackout delete failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not remove that.' });
    }
  });

  /**
   * The manager's calendar for a date range.
   *
   * A view, not a decision: everything it reports was already decided by the
   * availability rules, the bookings and the blocked periods. Blocking time
   * from it goes through the same endpoint the settings screen uses.
   */

  /**
   * The onboarding pipeline: everyone who got past the interview.
   *
   * One query for the rows and one for the counts, rather than counting in
   * JavaScript over a page of rows — the stat cards are about every candidate
   * in the pipeline, not the twenty-five being shown, and those are different
   * numbers the moment there are more than twenty-five.
   *
   * Only `selected` and `not_selected` are reachable today. The later stages
   * are selected for and counted anyway, so the screen needs no change when
   * Phase 2 starts writing them.
   */
  router.get('/onboarding', async (req, res) => {
    // An allow-list, like the applicants list's filters: anything else means
    // no narrowing rather than an error, so a stale bookmark still works.
    const stage = HIRE_STAGES.has(req.query.stage) ? req.query.stage : null;
    // Same rule for the role chips: an unknown role is every role.
    const role = roleParam(req.query.role);

    try {
      const { rows } = await pool.query(
        `SELECT o.id, o.stage::text AS stage, o.decided_at, o.stage_changed_at,
                adm.email AS decided_by_email,
                i.id AS interview_id, i.starts_at AS interview_at,
                i.not_selected_reason, i.not_selected_note,
                a.id AS applicant_id, a.full_name, a.email, a.role
           FROM recruit_onboarding o
           JOIN recruit_interviews i ON i.id = o.interview_id
           JOIN recruit_applicants a ON a.id = i.applicant_id
           LEFT JOIN recruit_admins adm ON adm.id = o.decided_by
          WHERE ($1::text IS NULL OR o.stage::text = $1)
            AND ($2::text IS NULL OR a.role::text = $2)
          ORDER BY o.stage_changed_at DESC
          LIMIT 200`,
        [stage, role],
      );

      // Every stage, including the ones at zero: a card that disappears when
      // its count is nil makes the row jump about and hides the fact that
      // nobody is at that step.
      // For the chosen role, so the stage cards and the list agree.
      const { rows: counts } = await pool.query(
        `SELECT o.stage::text AS stage, count(*)::int AS n
           FROM recruit_onboarding o
           JOIN recruit_interviews i ON i.id = o.interview_id
           JOIN recruit_applicants a ON a.id = i.applicant_id
          WHERE ($1::text IS NULL OR a.role::text = $1)
          GROUP BY o.stage`,
        [role],
      );
      const byStage = Object.fromEntries([...HIRE_STAGES].map((s) => [s, 0]));
      for (const row of counts) byStage[row.stage] = row.n;

      /*
       * Attended, and not yet decided: the Selected / Not selected decision is
       * taken on this page (decided 3 Dec 2026), so these are listed here
       * too, ahead of the pipeline. Nothing about them is stored until the
       * decision is -- they are attended interviews with no onboarding record,
       * for an applicant who has none either. One per applicant, their latest.
       */
      const { rows: totals } = await pool.query(
        `SELECT count(DISTINCT a.id)::int AS n ${AWAITING_FROM}`,
        [role],
      );
      const awaitingTotal = totals[0]?.n ?? 0;
      // A page past the end -- the last one emptied by a decision -- shows the
      // last page there is rather than an empty table.
      const awaitingPages = Math.max(1, Math.ceil(awaitingTotal / AWAITING_PAGE_SIZE));
      const awaitingPage = Math.min(pageParam(req.query.awaitingPage), awaitingPages);

      // Newest interview first, paged in the database so the list and its
      // count stay right however many there are.
      const { rows: awaiting } = await pool.query(
        `SELECT * FROM (
           SELECT DISTINCT ON (a.id)
                  i.id AS interview_id, i.starts_at AS interview_at,
                  a.id AS applicant_id, a.full_name, a.email, a.role, a.final_score
             ${AWAITING_FROM}
            ORDER BY a.id, i.starts_at DESC
         ) latest
         ORDER BY latest.interview_at DESC, latest.interview_id
         LIMIT $2 OFFSET $3`,
        [role, AWAITING_PAGE_SIZE, (awaitingPage - 1) * AWAITING_PAGE_SIZE],
      );

      return res.json({
        ok: true,
        stage,
        role,
        counts: byStage,
        candidates: rows,
        awaiting,
        awaitingTotal,
        awaitingPage,
        awaitingPageSize: AWAITING_PAGE_SIZE,
      });
    } catch (error) {
      console.error('[fac-recruit] onboarding list failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not load the onboarding pipeline.' });
    }
  });


  /**
   * One candidate's onboarding record, in full.
   *
   * The only place the bank details are decrypted, and the only request that
   * returns them. Decided 2 Dec: the manager portal shows them in full,
   * unmasked — a manager setting up a salary payment needs the whole number,
   * and half of one invites a transcription error. What protects the data is
   * that this is one record at a time: the pipeline list does not carry the
   * columns at all.
   */
  router.get('/onboarding/:id', async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT ${ONBOARDING_DETAIL_COLUMNS},
                i.id AS interview_id, i.starts_at AS interview_at,
                a.id AS applicant_id, a.full_name, a.email, a.role
           FROM recruit_onboarding o
           JOIN recruit_interviews i ON i.id = o.interview_id
           JOIN recruit_applicants a ON a.id = i.applicant_id
          WHERE o.id = $1`,
        [req.params.id],
      );
      const row = rows[0];
      if (!row) return res.status(404).json({ ok: false, error: 'No such onboarding record.' });

      console.log(`[fac-recruit] ${req.admin.email} opened onboarding ${req.params.id}`);

      return res.json({
        ok: true,
        record: {
          id: row.id,
          stage: row.stage,
          fullName: row.full_name,
          email: row.email,
          // For the compose window, which writes to the applicant, not to
          // this onboarding record.
          applicantId: row.applicant_id,
          role: row.role,
          interviewAt: row.interview_at,
          decidedAt: row.decided_at,
          documentsSubmittedAt: row.documents_submitted_at,
          documentsApprovedAt: row.documents_approved_at,
          resubmitRequestedAt: row.resubmit_requested_at,
          resubmitReason: row.resubmit_reason,
          // So the panel distinguishes "destroyed under the retention policy"
          // from "never submitted". Those look identical in the columns and
          // must not look identical on screen.
          documentsDeletedAt: row.documents_deleted_at ?? null,
          docLinkExpiresAt: row.doc_token_expires_at,
          idDocument: row.id_document_key
            ? { mime: row.id_document_mime, bytes: row.id_document_size_bytes }
            : null,
          // Labelled and ordered by the role, so the panel renders "Branch
          // code" for Sales and would render "IFSC code" for an Indian role
          // without the panel knowing either exists.
          bank: bankForManager(row.role, row),
        },
      });
    } catch (error) {
      console.error('[fac-recruit] onboarding detail failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not load that record.' });
    }
  });

  /** The ID document itself. */
  router.get('/onboarding/:id/document', async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT id_document_key, id_document_mime, documents_deleted_at
           FROM recruit_onboarding WHERE id = $1`,
        [req.params.id],
      );
      const row = rows[0];
      // 410, not 404, and it says why. "Gone because we promised to destroy
      // it" and "never arrived" are different facts, and a manager chasing a
      // missing document deserves the one that is true -- the same
      // distinction the CV and voice-note downloads already make.
      if (row?.documents_deleted_at) {
        return res.status(410).json({
          ok: false,
          error: 'That document was deleted under our retention policy.',
        });
      }
      if (!row?.id_document_key) return res.status(404).json({ ok: false, error: 'No document on file.' });
      if (!(await idDocumentExists(row.id_document_key))) {
        return res.status(404).json({ ok: false, error: 'That file is missing from storage.' });
      }

      // Every download of somebody's passport is worth a line in the log.
      console.log(`[fac-recruit] ${req.admin.email} downloaded ID document for onboarding ${req.params.id}`);

      // `attachment` so a PDF cannot render in-page and run anything, and
      // octet-stream for the same reason — the manager's browser is not asked
      // to interpret a candidate's file.
      res.set('Content-Disposition', 'attachment; filename="id-document"');
      res.set('Content-Type', 'application/octet-stream');
      // Somebody's identity document must not sit in a proxy cache.
      res.set('Cache-Control', 'no-store, max-age=0');
      createReadStream(resolveIdDocument(row.id_document_key)).pipe(res);
      return undefined;
    } catch (error) {
      console.error('[fac-recruit] document download failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not fetch that document.' });
    }
  });

  /** The documents are good: unlock whatever comes next. */
  router.post('/onboarding/:id/approve-docs', async (req, res) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const { rows } = await client.query(
        `UPDATE recruit_onboarding o
            SET stage = 'documents_approved',
                stage_changed_at = now(),
                documents_approved_at = now(),
                documents_approved_by = $2,
                updated_at = now()
           FROM recruit_interviews i, recruit_applicants a
          WHERE o.id = $1 AND i.id = o.interview_id AND a.id = i.applicant_id
            AND o.stage = 'documents_submitted'
         RETURNING o.id, a.id AS applicant_id`,
        [req.params.id, req.admin.id ?? null],
      );

      if (!rows[0]) {
        await client.query('ROLLBACK');
        // Not at documents_submitted: either nothing has arrived, or somebody
        // has already decided. Both mean "your view is stale".
        return res.status(409).json({
          ok: false,
          error: 'Those documents are not waiting for approval, or have already been approved.',
        });
      }

      await client.query(
        `INSERT INTO recruit_audit (applicant_id, actor_email, action, payload)
         VALUES ($1, $2, $3, $4)`,
        [
          rows[0].applicant_id,
          req.admin.email,
          'onboarding_documents_approved',
          JSON.stringify({ onboardingId: req.params.id, approvedBy: req.admin.email }),
        ],
      );

      await client.query('COMMIT');
      return res.json({ ok: true, stage: 'documents_approved' });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[fac-recruit] approve documents failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not approve those documents.' });
    } finally {
      client.release();
    }
  });

  /**
   * Ask for them again, with a reason the candidate reads.
   *
   * A NEW token is minted, which is what kills the old one — decided 2 Dec,
   * the same rule as reissuing a booking link: if the reason for asking again
   * is that the first went somewhere wrong, the wrong link must stop working.
   *
   * The existing document is deleted. A manager asking for a resubmission has
   * judged the file unusable, and keeping an unreadable passport scan serves
   * nobody — it would also leave two files on disk when the replacement has a
   * different extension.
   */
  router.post('/onboarding/:id/resubmit-docs', async (req, res) => {
    const reason = String(req.body?.reason ?? '').trim().slice(0, 500);
    if (!reason) {
      // The candidate is about to be asked to do this again. Not saying why
      // would be the one version of this that is worse than silence.
      return res.status(400).json({ ok: false, error: 'Please say what needs correcting.' });
    }

    const client = await pool.connect();
    let oldKey = null;
    try {
      await client.query('BEGIN');

      const { rows: found } = await client.query(
        `SELECT o.id, o.id_document_key, a.id AS applicant_id, a.full_name, a.email, a.role
           FROM recruit_onboarding o
           JOIN recruit_interviews i ON i.id = o.interview_id
           JOIN recruit_applicants a ON a.id = i.applicant_id
          WHERE o.id = $1
            AND o.stage IN ('documents_submitted', 'selected')`,
        [req.params.id],
      );
      const row = found[0];
      if (!row) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          ok: false,
          error: 'That candidate is not at a stage where documents can be requested again.',
        });
      }
      oldKey = row.id_document_key;

      if (!onboardKeyReady()) {
        await client.query('ROLLBACK');
        // The new link would lead to a form whose details cannot be
        // encrypted, so it is not sent at all.
        return res.status(503).json({
          ok: false,
          error: 'Document collection is not configured (no encryption key), so a new link cannot be sent.',
        });
      }

      const minted = generateBookingToken();
      await client.query(
        `UPDATE recruit_onboarding
            SET stage = 'selected',
                stage_changed_at = now(),
                doc_token_hash = $2,
                doc_token_expires_at = $3,
                documents_submitted_at = NULL,
                id_document_key = NULL,
                id_document_mime = NULL,
                id_document_size_bytes = NULL,
                resubmit_reason = $4,
                resubmit_requested_at = now(),
                -- Cleared with the new token, or the new link is never
                -- chased: the reminder sweep only claims rows where this is
                -- null, so a candidate reminded about their FIRST link would
                -- have their second one expire in silence. A new token is a
                -- new deadline and gets its own nudge.
                reminder_sent_at = NULL,
                updated_at = now()
          WHERE id = $1`,
        [row.id, minted.hash, tokenExpiry(tokenDaysFor(row.role)), reason],
      );

      await client.query(
        `INSERT INTO recruit_audit (applicant_id, actor_email, action, payload)
         VALUES ($1, $2, $3, $4)`,
        [
          row.applicant_id,
          req.admin.email,
          'onboarding_resubmit_requested',
          JSON.stringify({ onboardingId: row.id, reason, requestedBy: req.admin.email }),
        ],
      );

      await notifyOnboardResubmit(client, {
        applicant: { id: row.applicant_id, full_name: row.full_name, email: row.email, role: row.role },
        onboardingId: row.id,
        token: minted.token,
        reason,
        expiryDays: tokenDaysFor(row.role),
      });

      await client.query('COMMIT');

      // The old file goes only once the row no longer points at it, so a
      // rollback cannot leave a row referencing a deleted document.
      if (oldKey) await deleteIdDocument(oldKey).catch(() => {});

      return res.json({ ok: true, stage: 'selected', onboardToken: minted.token });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[fac-recruit] resubmit request failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not request those documents again.' });
    } finally {
      client.release();
    }
  });

  router.get('/calendar', async (req, res) => {
    try {
      const { rows } = await pool.query(
        'SELECT id FROM recruit_interviewers WHERE active ORDER BY id LIMIT 1',
      );
      if (!rows[0]) return res.status(503).json({ ok: false, error: 'No interviewer is configured.' });

      const calendar = await buildCalendar({
        interviewerId: rows[0].id,
        from: req.query.from,
        to: req.query.to,
        // One role's interviews and hours; anything else is every role.
        role: roleParam(req.query.role),
      });
      if (!calendar) {
        return res.status(503).json({ ok: false, error: 'No availability is configured.' });
      }

      return res.json({
        ok: true,
        interviewerId: rows[0].id,
        // The popup offers "Mark attended" / "Not attended" only when it is on.
        noShowRebook: await isEnabled('recruitment_noshow_rebook'),
        ...calendar,
      });
    } catch (error) {
      if (error.status === 400) return res.status(400).json({ ok: false, error: error.message });
      console.error('[fac-recruit] calendar failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not load the calendar.' });
    }
  });

  /**
   * Changes how long a declined applicant's CV is kept. Spec §12.
   *
   * Zero switches deletion off, which is a legitimate thing to want while
   * someone works out what the period should be — and far better than the
   * alternative of a wrong number quietly deleting things.
   */
  router.put('/settings/retention', requireRole('administrator'), async (req, res) => {
    const months = Number(req.body?.months);
    if (!Number.isFinite(months) || months < 0 || months > 120) {
      return res.status(400).json({ ok: false, error: 'That has to be a number of months, 0 to 120.' });
    }

    try {
      const saved = await setRetentionMonths(months);
      const { due } = await dueForDeletion();
      console.log(
        `[fac-recruit] ${req.admin.email} set CV retention to ${saved} month(s); ${due.length} due`,
      );
      return res.json({ ok: true, months: saved, dueCount: due.length });
    } catch (error) {
      console.error('[fac-recruit] retention update failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not save that.' });
    }
  });

  /**
   * How long a not-selected candidate's documents are kept.
   *
   * Its own route rather than part of the CV retention form: they are
   * different periods over different data, measured in different units, and
   * one should never be saveable as a side effect of changing the other.
   *
   * 0 switches deletion off, and is accepted deliberately — an operator who
   * has to keep documents for a dispute needs a way to say so that is not
   * "comment out the sweep". Settings says plainly what 0 means.
   */
  router.put('/settings/onboarding-retention', requireRole('administrator'), async (req, res) => {
    const days = Number(req.body?.days);
    if (!Number.isFinite(days) || days < 0 || days > 3650) {
      return res.status(400).json({ ok: false, error: 'That has to be a number of days, 0 to 3650.' });
    }

    try {
      const saved = await setOnboardingRetentionDays(days);
      const { due } = await dueForOnboardingDeletion();
      // Worth a log line of its own: this is the setting that decides whether
      // somebody's passport scan is ever deleted.
      console.log(
        `[fac-recruit] ${req.admin.email} set onboarding document retention to ` +
          `${saved} day(s)${saved === 0 ? ' (deletion OFF)' : ''}; ${due.length} due`,
      );
      return res.json({ ok: true, days: saved, dueCount: due.length });
    } catch (error) {
      console.error('[fac-recruit] onboarding retention update failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not save that.' });
    }
  });

  /** Flips a feature flag. Spec §2. */
  router.put('/settings/flags/:name', requireRole('administrator'), async (req, res) => {
    if (!FLAGS.includes(req.params.name)) {
      return res.status(404).json({ ok: false, error: 'No such setting.' });
    }
    /*
     * Onboarding cannot be switched on without a key.
     *
     * Not a style preference: with the flag on and no key, a manager pressing
     * Selected sends the candidate a Selected email with no document link in
     * it, and nothing anywhere says why. The switch is the last moment this
     * can be refused where somebody is present to read the reason -- so it is
     * refused here, in words naming the variable to set.
     *
     * Switching it OFF is always allowed. A degraded feature must never be
     * impossible to stop.
     */
    if (req.params.name === 'recruitment_onboarding' && req.body?.enabled === true) {
      const problem = onboardKeyProblem();
      if (problem) {
        return res.status(409).json({ ok: false, error: problem });
      }
    }

    try {
      const enabled = await setFlag(req.params.name, req.body?.enabled === true);
      console.log(
        `[fac-recruit] ${req.admin.email} turned ${req.params.name} ${enabled ? 'ON' : 'OFF'}`,
      );
      return res.json({ ok: true, name: req.params.name, enabled });
    } catch (error) {
      console.error('[fac-recruit] flag update failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not change that.' });
    }
  });

  // Teams and Meet links are long, but not arbitrarily so.
  const MEETING_LINK_MAX = 1000;

  router.get('/applications', async (req, res) => {
    const status = STATUSES.has(req.query.status) ? req.query.status : null;
    const ROLE_KEYS = ['india_intern', 'sa_paralegal', 'sa_sales', 'india_aidev'];
    const role = ROLE_KEYS.includes(req.query.role) ? req.query.role : null;
    // The page's scope, separate from the role filter: a role's own page sends
    // it so the tiles and re-book figures are that role's. /admin never sends
    // it, and its tiles stay the whole pipeline whichever role button is on.
    const scope = ROLE_KEYS.includes(req.query.scope) ? req.query.scope : null;
    const search =
      typeof req.query.q === 'string' && req.query.q.trim() ? req.query.q.trim().slice(0, 100) : null;
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);

    // Dates arrive as yyyy-mm-dd from a native date input. Anything else is
    // ignored rather than argued with: a half-typed date should narrow
    // nothing, not empty the screen.
    const asDate = (value) =>
      typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
    const from = asDate(req.query.from);
    const to = asDate(req.query.to);

    // An allow-list, not a passthrough. The sort reaches SQL as a bound
    // parameter either way, but naming the permitted values here means an
    // unexpected one falls back to newest-first rather than becoming an
    // argument with the database.
    const sort = SORTS.has(req.query.sort) ? req.query.sort : null;

    // 'all' and absent mean the same thing: do not narrow. Anything
    // unrecognised is ignored rather than returning nothing, so a stale
    // bookmark shows the list instead of an empty screen.
    const aiLevel = AI_LEVELS.has(req.query.ai) ? req.query.ai : null;
    const interviewStatus = INTERVIEW_FILTERS.has(req.query.interview) ? req.query.interview : null;

    try {
      const noShowRebook = await isEnabled('recruitment_noshow_rebook');
      const [list, count, summary, tabs, rebooks] = await Promise.all([
        pool.query(LIST, [status, role, search, PAGE_SIZE, (page - 1) * PAGE_SIZE, from, to, aiLevel, sort, interviewStatus]),
        pool.query(COUNT, [status, role, search, from, to, aiLevel, interviewStatus]),
        pool.query(SUMMARY, [scope]),
        pool.query(TAB_COUNTS, [role, search, from, to, aiLevel, interviewStatus]),
        // Not asked at all while the feature is off: there is nothing to show.
        noShowRebook ? pool.query(REBOOKS, [scope]) : Promise.resolve({ rows: [] }),
      ]);
      const warnBefore = Date.now() + REBOOK_WARN_HOURS * 3_600_000;

      return res.json({
        ok: true,
        applications: list.rows,
        page,
        pageSize: PAGE_SIZE,
        total: count.rows[0].total,
        summary: summary.rows[0],
        // Beside the status filters. Separate from `summary`, which stays the
        // whole pipeline (or the page's role) however the screen is filtered.
        tabs: tabs.rows[0],
        // Whether the no-show re-book is switched on. The dashboard shows its
        // button, chips, tile and banner only when it is -- off, the screen is
        // exactly as it was.
        noShowRebook,
        rebooks: noShowRebook
          ? {
              pending: rebooks.rows.length,
              expiringSoon: rebooks.rows
                .filter((r) => new Date(r.token_expires_at).getTime() <= warnBefore)
                .map((r) => ({ id: r.id, fullName: r.full_name, email: r.email, expiresAt: r.token_expires_at })),
            }
          : null,
        // Whether a decision actually reaches the candidate. The confirmation
        // dialog says so in as many words, and it must not claim an email that
        // is only being written to a file — or none at all.
        emailLive: (await isEnabled('recruitment_alerts')) && mailMode() === 'smtp',
      });
    } catch (error) {
      console.error('[fac-recruit] admin list failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not load applications.' });
    }
  });

  /** The full record, including the written answers. */
  router.get('/applications/:id', async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT a.*, i.status AS interview_status, i.starts_at AS interview_at,
                i.meet_link AS meet_link
           FROM recruit_applicants a
           LEFT JOIN LATERAL (
             SELECT status, starts_at, meet_link FROM recruit_interviews
              WHERE applicant_id = a.id ORDER BY created_at DESC LIMIT 1
           ) i ON true
          WHERE a.id = $1`,
        [req.params.id],
      );
      if (!rows[0]) return res.status(404).json({ ok: false, error: 'No such application.' });

      const { rows: audit } = await pool.query(
        `SELECT action, actor_email, payload, created_at FROM recruit_audit
          WHERE applicant_id = $1 ORDER BY created_at`,
        [req.params.id],
      );

      // What has actually been sent to this person, so a manager can answer
      // "did they get the link?" without guessing.
      const emails = await historyFor(req.params.id);

      // The model's review, if there is one. `raw` is deliberately left behind:
      // it is kept for a dispute, not for a screen, and it is large.
      const { rows: review } = await pool.query(
        `SELECT status, model, prompt_version, fitment_score, fitment_summary,
                fitment_reasons, ai_opinion, ai_rationale, cv_chars, last_error,
                completed_at
           FROM recruit_llm_reviews WHERE applicant_id = $1`,
        [req.params.id],
      );

      return res.json({
        ok: true,
        application: rows[0],
        audit,
        emails,
        mailMode: mailMode(),
        review: review[0] ?? null,
        // Shown beside the model's number so a manager can see the two
        // disagree, which is the only reason to keep both.
        ruleScore: rows[0].rule_score,
        // The questions this applicant was actually asked, so the dashboard
        // can label their answers without holding its own copy per role.
        // Weights stripped, as on the public form.
        writtenQuestions: writtenQuestionsFor(rows[0].role),
        assessment: publicQuestionsFor(rows[0].role),
      });
    } catch (error) {
      console.error('[fac-recruit] admin detail failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not load that application.' });
    }
  });

  /**
   * Accept or decline.
   *
   * Accepting mints the booking token here, so the decision and the candidate's
   * booking link are created in one transaction — an accepted applicant can
   * never end up without a way to book.
   */
  router.patch('/applications/:id', async (req, res) => {
    const { status } = req.body ?? {};
    if (status !== 'accepted' && status !== 'declined') {
      return res.status(400).json({ ok: false, error: 'Status must be accepted or declined.' });
    }

    /**
     * Why, when declining. Only ever recorded on a decline — an accepted
     * application has no reason to carry one, and storing it would leave a
     * field that means nothing half the time.
     *
     * An unrecognised code is refused rather than quietly stored: a code the
     * dropdown no longer offers is a record nobody can read back.
     */
    let reasonCode = null;
    let reasonNote = null;
    if (status === 'declined') {
      const asked = typeof req.body?.reason === 'string' ? req.body.reason : NO_REASON;
      if (!isDeclineReason(asked)) {
        return res.status(400).json({ ok: false, error: 'That is not a reason we recognise.' });
      }
      reasonCode = asked === NO_REASON ? null : asked;
      if (reasonCode === 'other') {
        reasonNote = String(req.body?.reasonNote ?? '').trim().slice(0, 500) || null;
        if (!reasonNote) {
          return res.status(400).json({ ok: false, error: 'Please write the reason, or choose No reason.' });
        }
      }
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const { rows } = await client.query(
        `UPDATE recruit_applicants
            SET status = $2, decided_by_email = $3, decided_at = now(),
                decline_reason = $4, decline_reason_note = $5
          WHERE id = $1 AND status = 'pending'
          RETURNING id, full_name, email, role, decline_reason, decline_reason_note`,
        [req.params.id, status, req.admin.email, reasonCode, reasonNote],
      );

      if (!rows[0]) {
        await client.query('ROLLBACK');
        // Either it does not exist or someone else already decided it. Both
        // mean "your view is stale", which is what the message should say.
        return res.status(409).json({
          ok: false,
          error: 'That application has already been decided, or no longer exists.',
        });
      }

      let bookingToken = null;
      if (status === 'accepted') {
        const { rows: interviewer } = await client.query(
          'SELECT id FROM recruit_interviewers WHERE active ORDER BY id LIMIT 1',
        );
        if (!interviewer[0]) throw new Error('no active interviewer configured');

        const { token, hash } = generateBookingToken();
        await client.query(
          `INSERT INTO recruit_interviews (applicant_id, interviewer_id, booking_token_hash, token_expires_at, status)
           VALUES ($1, $2, $3, $4, 'invited')`,
          [rows[0].id, interviewer[0].id, hash, tokenExpiry()],
        );
        // Returned once, to be put in the email. Never stored, never
        // retrievable again.
        bookingToken = token;
      }

      await client.query(
        `INSERT INTO recruit_audit (applicant_id, actor_email, action, payload)
         VALUES ($1, $2, $3, $4)`,
        [
          rows[0].id,
          req.admin.email,
          status,
          // The reason goes in the trail as well as on the row. The row holds
          // the current state; the trail holds what was decided and why at the
          // moment it was decided, which is the question anyone asks later.
          JSON.stringify({ decidedBy: req.admin.email, reason: reasonCode, note: reasonNote }),
        ],
      );

      // Queued in the same transaction as the decision. Either both happen or
      // neither does — nobody is accepted without their invitation queued, and
      // no invitation goes out for a decision that rolled back.
      await notifyDecision(client, { applicant: rows[0], status, bookingToken });

      await client.query('COMMIT');
      // The token is still returned, so a manager can send it by hand if they
      // would rather not wait — or if no mailbox is configured yet.
      return res.json({ ok: true, status, bookingToken });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[fac-recruit] decision failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not record that decision.' });
    } finally {
      client.release();
    }
  });


  /**
   * The post-interview decision: selected, or not.
   *
   * Separate from PATCH /applications/:id, which decides the APPLICATION
   * (invite to interview, or not). This decides the INTERVIEW, after it
   * happened. Different question, different consequences, so a different
   * endpoint and a different table rather than a third value on the
   * application's status.
   *
   * Both answers:
   *   · require the interview to be `attended`. A decision about an interview
   *     nobody recorded as attended is a decision about something that may not
   *     have happened.
   *   · write one row to recruit_onboarding. The unique index on interview_id
   *     is what stops a double click, or two managers at once, producing two
   *     decisions — we insert and let the database refuse, rather than
   *     checking first and racing anyway.
   *   · record who decided in recruit_audit as well as on the row.
   *   · queue the candidate's email in the same transaction, so a decision
   *     that rolls back leaves no email behind, and nobody is decided about in
   *     silence.
   *
   * Selecting mints the document-collection link, but only when all three of
   * these hold:
   *
   *   · the `recruitment_onboarding` flag is on;
   *   · this ROLE collects documents (lib/onboarding/roles.js — Sales today);
   *   · ONBOARD_ENCRYPTION_KEY is usable.
   *
   * Any one missing and no link is minted, the candidate is still told they
   * were selected, and the email renders its no-link shape rather than
   * showing a link that goes nowhere. That is the Phase 0 decision: the gate
   * is here, where the link is sent, not at the moment somebody presses
   * Submit with their account number already typed in.
   *
   * The key check is belt and braces — Settings refuses to switch the flag on
   * without one — but this is the code path that would actually write the
   * data, so it is the one that must not rely on a screen having behaved.
   */
  const decideInterview = (selected) => async (req, res) => {
    /*
     * Why, when not selecting. Recorded for the team and the audit trail, and
     * never sent to the candidate — see shared/notSelectedReasons.js.
     *
     * An unrecognised code is refused rather than quietly stored: a code the
     * dropdown no longer offers is a record nobody can read back.
     */
    let reasonCode = null;
    let reasonNote = null;
    if (!selected) {
      const asked = typeof req.body?.reason === 'string' ? req.body.reason : NOT_SELECTED_NO_REASON;
      if (!isNotSelectedReason(asked)) {
        return res.status(400).json({ ok: false, error: 'That is not a reason we recognise.' });
      }
      reasonCode = reasonForStorage(asked);
      if (asked === 'other') {
        reasonNote = noteForStorage('other', req.body?.reasonNote);
        if (!reasonNote) {
          return res.status(400).json({ ok: false, error: 'Please write the reason, or choose No reason.' });
        }
      }
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // The interview, its applicant, and the attendance gate, in one query.
      const { rows } = await client.query(
        `UPDATE recruit_interviews i
            SET not_selected_reason = $2, not_selected_note = $3
           FROM recruit_applicants a
          WHERE i.id = $1 AND a.id = i.applicant_id AND i.status = 'attended'
         RETURNING i.id AS interview_id, a.id AS applicant_id,
                   a.full_name, a.email, a.role`,
        [req.params.id, reasonCode, reasonNote],
      );

      if (!rows[0]) {
        await client.query('ROLLBACK');
        // No such interview, or it is not marked attended. Both mean "your
        // view is stale", which is what the message should say.
        return res.status(409).json({
          ok: false,
          error: 'That interview is not marked as attended, or no longer exists.',
        });
      }
      const row = rows[0];

      /*
       * The document link, when this role collects documents and the feature
       * is on. `tokenDays` is the role's own, so a role with a different
       * deadline needs no change here.
       */
      let onboardToken = null;
      let onboardHash = null;
      let onboardDays = null;
      if (
        selected &&
        collectsDocuments(row.role) &&
        onboardKeyReady() &&
        (await isEnabled('recruitment_onboarding'))
      ) {
        const minted = generateBookingToken();
        onboardToken = minted.token;
        onboardHash = minted.hash;
        onboardDays = tokenDaysFor(row.role);
      }

      try {
        await client.query(
          onboardToken
            ? `INSERT INTO recruit_onboarding
                 (interview_id, stage, decided_by, doc_token_hash, doc_token_expires_at)
               VALUES ($1, $2, $3, $4, $5)`
            : `INSERT INTO recruit_onboarding (interview_id, stage, decided_by)
               VALUES ($1, $2, $3)`,
          // decided_by is null for a bootstrap (env) admin, which carries no
          // id. The audit row below always has the email either way.
          onboardToken
            ? [
                row.interview_id,
                'selected',
                req.admin.id ?? null,
                onboardHash,
                tokenExpiry(onboardDays),
              ]
            : [row.interview_id, selected ? 'selected' : 'not_selected', req.admin.id ?? null],
        );
      } catch (error) {
        // 23505 is unique_violation: idx_recruit_onboarding_one_per_interview.
        if (error?.code !== '23505') throw error;
        await client.query('ROLLBACK');
        return res.status(409).json({
          ok: false,
          error: 'That interview has already been decided.',
        });
      }

      await client.query(
        `INSERT INTO recruit_audit (applicant_id, actor_email, action, payload)
         VALUES ($1, $2, $3, $4)`,
        [
          row.applicant_id,
          req.admin.email,
          selected ? 'interview_selected' : 'interview_not_selected',
          // The row holds the current state; the trail holds what was decided
          // and why at the moment it was decided, which is the question
          // anybody actually asks later.
          JSON.stringify({
            decidedBy: req.admin.email,
            interviewId: row.interview_id,
            reason: reasonCode,
            note: reasonNote,
            documentLinkSent: Boolean(onboardToken),
          }),
        ],
      );

      await notifyInterviewDecision(client, {
        applicant: {
          id: row.applicant_id,
          full_name: row.full_name,
          email: row.email,
          role: row.role,
        },
        interviewId: row.interview_id,
        selected,
        onboardToken,
        onboardExpiryDays: onboardDays,
      });

      await client.query('COMMIT');
      // Returned once, like a booking token, so a manager can send it by hand
      // rather than waiting for the queue. Never retrievable again.
      return res.json({
        ok: true,
        stage: selected ? 'selected' : 'not_selected',
        onboardToken,
      });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[fac-recruit] interview decision failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not record that decision.' });
    } finally {
      client.release();
    }
  };

  router.post('/interviews/:id/select', decideInterview(true));
  router.post('/interviews/:id/not-select', decideInterview(false));

  /**
   * Reissues a booking link.
   *
   * The token is returned exactly once, at the moment of acceptance, and
   * stored only as a hash — so a manager who closes that dialog without
   * copying it, or emails it to a typo, has stranded the candidate with no
   * way back. There has to be a second chance, and this is it.
   *
   * Reissuing invalidates the previous link by replacing the hash. That is
   * the point: if the reason for reissuing is that the first one went to the
   * wrong address, the wrong address must stop working.
   */
  router.post('/applications/:id/booking-link', async (req, res) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const { rows: applicant } = await client.query(
        'SELECT id, status, full_name, email, role FROM recruit_applicants WHERE id = $1',
        [req.params.id],
      );
      if (!applicant[0]) {
        await client.query('ROLLBACK');
        return res.status(404).json({ ok: false, error: 'No such application.' });
      }
      if (applicant[0].status !== 'accepted') {
        await client.query('ROLLBACK');
        return res.status(409).json({
          ok: false,
          error: 'Only an accepted applicant has a booking link. Accept them first.',
        });
      }

      const { rows: existing } = await client.query(
        `SELECT i.id, i.status,
                COALESCE((to_jsonb(i) ->> 'is_final_chance')::boolean, false) AS is_final_chance
           FROM recruit_interviews i
          WHERE i.applicant_id = $1 ORDER BY i.created_at DESC LIMIT 1`,
        [req.params.id],
      );
      const latest = existing[0];

      if (latest?.status === 'attended') {
        await client.query('ROLLBACK');
        // They came. A link to book the interview they have already had would
        // only confuse; whatever happens next is a new decision, not a link.
        return res.status(409).json({
          ok: false,
          error: 'That interview has already taken place.',
        });
      }

      // While the no-show re-book is switched on, a final chance cannot be
      // reissued or extended, and a missed interview is re-offered only through
      // "Not attended". Off-switch: everything below runs exactly as before.
      const linkGuard = reissueGuard({
        flagOn: await isEnabled('recruitment_noshow_rebook'),
        latest,
      });
      if (linkGuard) {
        await client.query('ROLLBACK');
        return res.status(409).json({ ok: false, code: linkGuard.code, error: linkGuard.message });
      }

      // A no-show is the one case where a fresh link IS the point — the spec
      // allows a single rebook, and this is how it is offered.
      const rebookingAfterNoShow = latest?.status === 'no_show';

      const { token, hash } = generateBookingToken();

      // A cancelled interview keeps its row — "they cancelled, and when" is
      // worth being able to answer. So a reissue after a cancellation starts
      // a new one rather than reviving the old.
      if (!latest || latest.status === 'cancelled' || rebookingAfterNoShow) {
        const { rows: interviewer } = await client.query(
          'SELECT id FROM recruit_interviewers WHERE active ORDER BY id LIMIT 1',
        );
        if (!interviewer[0]) throw new Error('no active interviewer configured');

        await client.query(
          `INSERT INTO recruit_interviews (applicant_id, interviewer_id, booking_token_hash, token_expires_at, status)
           VALUES ($1, $2, $3, $4, 'invited')`,
          [req.params.id, interviewer[0].id, hash, tokenExpiry()],
        );
      } else {
        // Invited or already booked: rotate the token and extend the clock,
        // leaving any chosen slot alone. A candidate who has booked keeps
        // their time and gets a working link to manage it.
        await client.query(
          `UPDATE recruit_interviews
              SET booking_token_hash = $2, token_expires_at = $3, updated_at = now()
            WHERE id = $1`,
          [latest.id, hash, tokenExpiry()],
        );
      }

      await client.query(
        `INSERT INTO recruit_audit (applicant_id, actor_email, action, payload)
         VALUES ($1, $2, 'link_reissued', $3)`,
        [
          req.params.id,
          req.admin.email,
          JSON.stringify({ reissuedBy: req.admin.email, rebookingAfterNoShow }),
        ],
      );

      const { rows: freshInterview } = await client.query(
        'SELECT id FROM recruit_interviews WHERE applicant_id = $1 ORDER BY created_at DESC LIMIT 1',
        [req.params.id],
      );

      // After a no-show the candidate needs the "we missed you" email, not a
      // second copy of the one congratulating them on being shortlisted.
      if (rebookingAfterNoShow) {
        await notifyNoShow(client, {
          applicant: applicant[0],
          interviewId: freshInterview[0]?.id ?? null,
          bookingToken: token,
        });
      } else {
        await notifyDecision(client, {
          applicant: applicant[0],
          status: 'accepted',
          bookingToken: token,
        });
      }

      await client.query('COMMIT');
      console.log(`[fac-recruit] ${req.admin.email} reissued a booking link for ${req.params.id}`);

      return res.json({ ok: true, bookingToken: token, email: applicant[0].email, fullName: applicant[0].full_name });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[fac-recruit] link reissue failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not reissue that link.' });
    } finally {
      client.release();
    }
  });

  /**
   * Records what actually happened at the interview.
   *
   * Without this the no-show figure is decorative — the column exists, the
   * dashboard has a tile for it, and nothing could ever set it. It is also
   * the only signal that distinguishes a candidate who did not turn up from
   * one who is still waiting for their interview.
   */
  /**
   * Sends the candidate their video link.
   *
   * A stand-in for the calendar integration, and deliberately not a throwaway
   * one: the link is SAVED on the interview as well as emailed. That is what
   * makes it worth more than a copy-and-paste into Outlook -- every template
   * resolves its merge fields when it sends, so from this moment both
   * reminders carry the link too, and so does the booking page.
   */
  router.post('/applications/:id/meeting-link', async (req, res) => {
    const link = String(req.body?.link ?? '').trim();

    if (!link) return res.status(400).json({ ok: false, error: 'Paste the meeting link first.' });
    if (link.length > MEETING_LINK_MAX) {
      return res.status(400).json({ ok: false, error: 'That link is too long to be a meeting link.' });
    }

    // Parsed rather than pattern-matched: this ends up in an email as
    // something a candidate is told to click, so it has to be a real URL.
    let parsed;
    try {
      parsed = new URL(link);
    } catch {
      return res.status(400).json({ ok: false, error: 'That does not look like a link. It should start with https://' });
    }
    // https only. A plain-http link in an email is a downgrade we would be
    // asking somebody to accept on our word.
    if (parsed.protocol !== 'https:') {
      return res.status(400).json({ ok: false, error: 'The link must start with https://' });
    }

    try {
      const { rows } = await pool.query(
        `SELECT id, status, starts_at FROM recruit_interviews
          WHERE applicant_id = $1 AND starts_at IS NOT NULL
          ORDER BY created_at DESC LIMIT 1`,
        [req.params.id],
      );
      const interview = rows[0];

      if (!interview) {
        return res.status(409).json({ ok: false, error: 'That candidate has not booked an interview yet.' });
      }
      if (interview.status === 'cancelled') {
        return res.status(409).json({ ok: false, error: 'That interview was cancelled.' });
      }

      const { rows: who } = await pool.query(
        'SELECT id, full_name, email FROM recruit_applicants WHERE id = $1',
        [req.params.id],
      );
      if (!who[0]) return res.status(404).json({ ok: false, error: 'No such applicant.' });

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          'UPDATE recruit_interviews SET meet_link = $2, updated_at = now() WHERE id = $1',
          [interview.id, link],
        );
        await client.query(
          `INSERT INTO recruit_audit (applicant_id, actor_email, action, payload)
           VALUES ($1, $2, $3, $4)`,
          [req.params.id, req.admin.email, 'meeting_link_sent', JSON.stringify({ link })],
        );
        // Queued in the same transaction as the saved link, so the email can
        // never promise a link the interview does not have.
        await notifyMeetingLink(client, { applicant: who[0], interviewId: interview.id });
        await client.query('COMMIT');
      } catch (failure) {
        await client.query('ROLLBACK').catch(() => {});
        throw failure;
      } finally {
        client.release();
      }

      return res.json({
        ok: true,
        link,
        // Said plainly rather than assumed by the screen: in file mode this
        // email is written to disk and the candidate is told nothing.
        delivered: (await isEnabled('recruitment_alerts')) && mailMode() === 'smtp',
      });
    } catch (error) {
      console.error('[fac-recruit] meeting link send failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not send that link.' });
    }
  });

  router.patch('/applications/:id/interview', async (req, res) => {
    const { status } = req.body ?? {};
    if (status !== 'attended' && status !== 'no_show') {
      return res.status(400).json({ ok: false, error: 'Status must be attended or no_show.' });
    }

    try {
      // The most recent interview that actually HAS a time, not simply the
      // most recent row. Offering a rebook creates a new, unbooked interview,
      // and a mis-clicked no-show still has to be correctable afterwards.
      //
      // is_final_chance is read through to_jsonb, not by name: this button is
      // used every day, and naming a column recruit_015 adds would break it
      // outright if the code ever reached production before that migration.
      const { rows } = await pool.query(
        `SELECT i.id, i.status, i.starts_at,
                COALESCE((to_jsonb(i) ->> 'is_final_chance')::boolean, false) AS is_final_chance
           FROM recruit_interviews i
          WHERE i.applicant_id = $1 AND i.starts_at IS NOT NULL
          ORDER BY i.created_at DESC LIMIT 1`,
        [req.params.id],
      );
      const interview = rows[0];

      if (!interview || !interview.starts_at) {
        return res.status(409).json({ ok: false, error: 'That candidate has not booked an interview.' });
      }
      if (interview.status === 'cancelled') {
        return res.status(409).json({ ok: false, error: 'That interview was cancelled.' });
      }
      // Marking an interview that has not started yet is not a record of
      // anything — it is a guess, and one that would quietly become wrong.
      if (new Date(interview.starts_at) > new Date()) {
        return res.status(409).json({ ok: false, error: 'That interview has not happened yet.' });
      }

      // A missed FINAL chance must go through "Not attended — final", the only
      // path that also closes the application. Off-switch: unchanged behaviour.
      const finalGuard = attendanceGuard({
        flagOn: await isEnabled('recruitment_noshow_rebook'),
        interview,
        status,
      });
      if (finalGuard) {
        return res.status(409).json({ ok: false, code: finalGuard.code, error: finalGuard.message });
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          'UPDATE recruit_interviews SET status = $2, updated_at = now() WHERE id = $1',
          [interview.id, status],
        );
        await client.query(
          `INSERT INTO recruit_audit (applicant_id, actor_email, action, payload)
           VALUES ($1, $2, $3, $4)`,
          [req.params.id, req.admin.email, status, JSON.stringify({ markedBy: req.admin.email })],
        );

        // Correcting a mis-clicked no-show must call off the "we missed you"
        // email too, or an apology reaches someone who was there all along.
        if (status === 'attended') {
          await cancelPendingFor(client, interview.id, 'they attended after all');

          /*
           * ...and a final re-book offered for it must go too (plan section 8c).
           * Cancelling the queued email above is not enough: the re-book
           * interview and its 7-day link would stay live, so the candidate
           * could book a "final" interview they never needed -- or, if the
           * email had already gone, be left holding a working link while
           * recorded as having attended. Only an UNBOOKED re-book: once they
           * have booked it, that booking is the interview this button marks.
           *
           * Matched through to_jsonb so this, on a button used every day,
           * cannot break on a database without recruit_015. With no re-book
           * rows (the switch never used) it changes nothing.
           */
          const { rows: withdrawn } = await client.query(
            `UPDATE recruit_interviews r
                SET status = 'cancelled', updated_at = now()
              WHERE to_jsonb(r) ->> 'rebook_of_interview_id' = $1::text
                AND r.status = 'invited'
            RETURNING r.id`,
            [interview.id],
          );
          for (const rebook of withdrawn) {
            await cancelPendingFor(client, rebook.id, 'they attended after all');
            await client.query(
              `INSERT INTO recruit_audit (applicant_id, actor_email, action, payload)
               VALUES ($1, $2, 'rebook_withdrawn', $3)`,
              [
                req.params.id,
                req.admin.email,
                JSON.stringify({
                  withdrawnBy: req.admin.email,
                  rebookInterviewId: rebook.id,
                  missedInterviewId: interview.id,
                }),
              ],
            );
          }
        }

        await client.query('COMMIT');
      } catch (failure) {
        await client.query('ROLLBACK').catch(() => {});
        throw failure;
      } finally {
        client.release();
      }

      return res.json({ ok: true, status });
    } catch (error) {
      console.error('[fac-recruit] attendance update failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not record that.' });
    }
  });

  /**
   * "Not attended" -- mark a missed interview and offer ONE final re-book, or,
   * if the missed interview was already that final chance, end the application.
   *
   * Beside the attendance endpoint above, not instead of it: that one still
   * records attended or no-show and sends nothing, exactly as before. This one
   * does the whole job in one press.
   *
   * Behind `recruitment_noshow_rebook`. Off, it answers 404 -- as though it did
   * not exist -- so nothing about the dashboard changes until it is switched on
   * deliberately, after the email wording has been approved.
   *
   * The rules and the work live in lib/rebookPolicy.js and lib/notAttended.js;
   * this only translates their result into a response.
   */
  /**
   * What "Not attended" would do for this applicant, without doing it: whether
   * it is allowed, which path, and the exact email -- for the confirm dialog on
   * the dashboard and the calendar. Read-only. 404 while switched off.
   */
  router.get('/applications/:id/not-attended', async (req, res) => {
    if (!(await isEnabled('recruitment_noshow_rebook'))) {
      return res.status(404).json({ ok: false, error: 'Not found.' });
    }
    try {
      const preview = await previewNotAttended({ applicantId: req.params.id });
      if (!preview.ok) {
        return res.status(preview.status).json({ ok: false, code: preview.code, error: preview.message });
      }
      return res.json({
        ...preview,
        // Asked now, not when the list loaded: the dialog must not promise an
        // email that is only going to a file, or hide one that really goes.
        emailLive: (await isEnabled('recruitment_alerts')) && mailMode() === 'smtp',
      });
    } catch (error) {
      console.error('[fac-recruit] not attended preview failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not check that just now.' });
    }
  });

  /**
   * The firm cancels an interview, and offers another time.
   *
   * Not the candidate's own cancellation (booking.js), which says "as
   * requested" and offers nothing: this is us calling it off, so it
   * apologises and carries a NEW booking link. What it does, in one
   * transaction:
   *
   *   the interview  -> cancelled, and its row kept (when and who, later)
   *   its reminders  -> cancelled, so nothing still says "tomorrow"
   *   a new invite   -> a fresh row and token, exactly as a reissued link
   *   the email      -> recruit.cancelled.byus, carrying that token
   *
   * The calendar event is removed afterwards, outside the transaction, the
   * same way booking.js does it: Google being slow must not roll back a
   * cancellation the database has already agreed to.
   */
  router.post('/applications/:id/interview/cancel', async (req, res) => {
    // Two ways to cancel: with a new booking link, or without one. Default
    // true, so a caller that says nothing gets the kinder of the two.
    const rebook = req.body?.rebook !== false;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const { rows: applicant } = await client.query(
        'SELECT id, email, full_name, role, status FROM recruit_applicants WHERE id = $1 FOR UPDATE',
        [req.params.id],
      );
      if (!applicant[0]) {
        await client.query('ROLLBACK');
        return res.status(404).json({ ok: false, error: 'No such applicant.' });
      }

      // The interview to call off: their latest one that is still standing.
      const { rows: latest } = await client.query(
        `SELECT id, status, starts_at, interviewer_id FROM recruit_interviews
          WHERE applicant_id = $1 AND status IN ('invited', 'booked')
          ORDER BY created_at DESC LIMIT 1`,
        [req.params.id],
      );
      if (!latest[0]) {
        await client.query('ROLLBACK');
        return res.status(409).json({ ok: false, error: 'There is no interview to cancel.' });
      }

      await client.query(
        `UPDATE recruit_interviews SET status = 'cancelled', updated_at = now() WHERE id = $1`,
        [latest[0].id],
      );

      // The replacement belongs to the SAME interviewer as the interview we
      // just called off -- with two of them, issuing it against whoever
      // happens to be first would quietly move the candidate to someone
      // else's diary. Their own is the fallback if that one has since gone.
      const { rows: interviewer } = await client.query(
        `SELECT id FROM recruit_interviewers
          WHERE active
          ORDER BY (id = $1) DESC, id LIMIT 1`,
        [latest[0].interviewer_id],
      );
      if (!interviewer[0]) throw new Error('no active interviewer configured');

      // Only when a new time is being offered. Cancelling without one leaves
      // the applicant with no open invitation, which is the point of it.
      let token = null;
      let freshId = null;
      if (rebook) {
        const issued = generateBookingToken();
        token = issued.token;
        const { rows: fresh } = await client.query(
          `INSERT INTO recruit_interviews (applicant_id, interviewer_id, booking_token_hash, token_expires_at, status)
           VALUES ($1, $2, $3, $4, 'invited') RETURNING id`,
          [req.params.id, interviewer[0].id, issued.hash, tokenExpiry()],
        );
        freshId = fresh[0].id;
      }

      await client.query(
        `INSERT INTO recruit_audit (applicant_id, actor_email, action, payload)
         VALUES ($1, $2, 'interview_cancelled_by_us', $3)`,
        [
          req.params.id,
          req.admin.email,
          JSON.stringify({
            cancelledInterviewId: latest[0].id,
            wasStartingAt: latest[0].starts_at,
            rebookOffered: rebook,
            newInterviewId: freshId,
          }),
        ],
      );

      await notifyCancelledByUs(client, {
        applicant: applicant[0],
        cancelledInterviewId: latest[0].id,
        // Without a new interview the email belongs to the cancelled one, so
        // it still has a place in that applicant's email history.
        interviewId: freshId ?? latest[0].id,
        bookingToken: token,
      });

      await client.query('COMMIT');

      cancelMeetLink(latest[0].id).catch((error) =>
        console.error(`[fac-recruit] could not cancel the event for ${latest[0].id}:`, error.message),
      );

      return res.json({
        ok: true,
        rebook,
        bookingUrl: token
          ? `${(process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '')}/book/${token}`
          : null,
        emailLive: (await isEnabled('recruitment_alerts')) && mailMode() === 'smtp',
      });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[fac-recruit] cancel interview failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not cancel that interview just now.' });
    } finally {
      client.release();
    }
  });

  router.post('/applications/:id/not-attended', async (req, res) => {
    if (!(await isEnabled('recruitment_noshow_rebook'))) {
      return res.status(404).json({ ok: false, error: 'Not found.' });
    }

    try {
      const result = await markNotAttended({ applicantId: req.params.id, actorEmail: req.admin.email });

      if (!result.ok) {
        return res.status(result.status).json({ ok: false, code: result.code, error: result.message });
      }

      console.log(
        `[fac-recruit] ${req.admin.email} marked ${req.params.id} not attended (${result.path})`,
      );
      return res.json({ ...result, emailQueued: true });
    } catch (error) {
      console.error('[fac-recruit] not attended failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not record that. Nothing was changed.' });
    }
  });

  /** Streams the CV. Not a public URL — it goes through this auth check. */
  router.get('/applications/:id/cv', async (req, res) => {
    try {
      const { rows } = await pool.query(
        'SELECT cv_object_key, cv_filename, cv_deleted_at FROM recruit_applicants WHERE id = $1',
        [req.params.id],
      );
      const row = rows[0];
      if (row?.cv_deleted_at) {
        // Deleted on purpose, and saying so is the honest answer. "Not found"
        // would look like a bug and invite somebody to go hunting for it.
        return res.status(410).json({
          ok: false,
          error: 'That CV was deleted under our retention policy.',
        });
      }
      if (!row?.cv_object_key) return res.status(404).json({ ok: false, error: 'No CV on file.' });
      if (!(await cvExists(row.cv_object_key))) {
        return res.status(404).json({ ok: false, error: 'That file is missing from storage.' });
      }

      console.log(`[fac-recruit] ${req.admin.email} downloaded CV for ${req.params.id}`);

      // `attachment` so a PDF cannot render in-page and run anything.
      res.set('Content-Disposition', `attachment; filename="${(row.cv_filename || 'cv').replace(/"/g, '')}"`);
      res.set('Content-Type', 'application/octet-stream');
      createReadStream(resolveCv(row.cv_object_key)).pipe(res);
      return undefined;
    } catch (error) {
      console.error('[fac-recruit] cv download failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not fetch that file.' });
    }
  });

  /**
   * Streams the voice note (Sales applicants). Modelled on the CV route above,
   * and for the same reasons: not a public URL, every fetch logged against the
   * manager who made it.
   *
   * The columns are read through to_jsonb, not by name. The route is
   * registered on every deploy, and a database without recruit_016 must
   * answer "no voice note" rather than 500 -- through to_jsonb a missing
   * column simply reads as NULL.
   */
  router.get('/applications/:id/voice', async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT to_jsonb(a) ->> 'voice_object_key' AS voice_object_key,
                to_jsonb(a) ->> 'voice_filename'   AS voice_filename,
                to_jsonb(a) ->> 'voice_mime'       AS voice_mime,
                to_jsonb(a) ->> 'voice_deleted_at' AS voice_deleted_at
           FROM recruit_applicants a WHERE a.id = $1`,
        [req.params.id],
      );
      const row = rows[0];
      if (row?.voice_deleted_at) {
        // Deleted on purpose, and saying so is the honest answer -- as for CVs.
        return res.status(410).json({
          ok: false,
          error: 'That voice note was deleted under our retention policy.',
        });
      }
      if (!row?.voice_object_key) {
        return res.status(404).json({ ok: false, error: 'No voice note on file.' });
      }
      if (!(await cvExists(row.voice_object_key))) {
        return res.status(404).json({ ok: false, error: 'That file is missing from storage.' });
      }

      const file = resolveCv(row.voice_object_key);
      const { size } = await stat(file);

      console.log(`[fac-recruit] ${req.admin.email} fetched voice note for ${req.params.id}`);

      // `attachment`, and the stored type echoed back only when it is audio.
      // Anything else -- or nothing -- goes out as opaque bytes, never as
      // something a browser might decide to render.
      res.set('Content-Disposition', `attachment; filename="${voiceFilename(row.voice_filename)}"`);
      res.set('Content-Type', voiceContentType(row.voice_mime));
      res.set('X-Content-Type-Options', 'nosniff');
      res.set('Accept-Ranges', 'bytes');

      // One byte range, so an <audio> element pointed straight here can seek.
      // A range we cannot satisfy is 416; no range, several ranges or anything
      // we do not parse gets the whole file, which is always a correct answer.
      const range = parseRange(req.headers.range, size);
      if (range === 'unsatisfiable') {
        res.set('Content-Range', `bytes */${size}`);
        return res.status(416).end();
      }
      if (range) {
        res.status(206);
        res.set('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
        res.set('Content-Length', String(range.end - range.start + 1));
        createReadStream(file, range).pipe(res);
        return undefined;
      }
      res.set('Content-Length', String(size));
      createReadStream(file).pipe(res);
      return undefined;
    } catch (error) {
      console.error('[fac-recruit] voice download failed:', error.message);
      return res.status(503).json({ ok: false, error: 'Could not fetch that file.' });
    }
  });

  // ── Writing to a candidate by hand ──────────────────────────────────────

  /** What the compose box shows before anything is typed: who it sends as. */
  router.get('/compose', (_req, res) => {
    const from = managerSender();
    return res.json({
      ok: true,
      from: { address: from.address, name: from.name, configured: from.configured },
      mailMode: mailMode(),
      // Which connection it travels on (lib/managerMailer.js), and a warning
      // when that is set up in a way that will not work. Never the password.
      sendsVia: managerRoute(),
      limits: {
        subject: EMAIL_LIMITS.subject,
        recipients: EMAIL_LIMITS.recipients,
        files: EMAIL_LIMITS.files,
        fileBytes: EMAIL_LIMITS.fileBytes,
        totalBytes: EMAIL_LIMITS.totalBytes,
      },
    });
  });

  // Generous for a person typing letters, tight for anything scripted.
  const composeLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: Number(process.env.ADMIN_COMPOSE_MAX || 40),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { ok: false, error: 'That is a lot of emails in a short time. Please wait a few minutes.' },
  });

  const composeUpload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: EMAIL_LIMITS.fileBytes,
      files: EMAIL_LIMITS.files,
      // The body tree travels as a form field; this bounds it.
      fieldSize: 2 * 1024 * 1024,
    },
  }).array('attachments', EMAIL_LIMITS.files);

  /**
   * Sends one email a manager wrote, to one candidate, now.
   *
   * Sent while the manager waits rather than queued: they are looking at the
   * compose box, and "sent" or the real reason it was not is the answer they
   * need — a queued letter that fails at 3am is a failure nobody sees. Nothing
   * is retried behind their back; the box keeps what they wrote, so they can
   * send again.
   *
   * Recorded afterwards as an outbox row that is already sent (so the drain
   * never touches it) plus an audit entry naming the manager, which is what
   * puts it in the candidate's email history. The body text is kept with it:
   * "what did we tell them?" is the question a record of correspondence
   * exists to answer. Attachments are listed by name and size, not kept.
   */
  router.post('/applications/:id/email', composeLimiter, (req, res) => {
    composeUpload(req, res, async (uploadError) => {
      if (uploadError) {
        const message =
          uploadError.code === 'LIMIT_FILE_SIZE'
            ? 'Each attachment must be under 10 MB.'
            : uploadError.code === 'LIMIT_FILE_COUNT' || uploadError.code === 'LIMIT_UNEXPECTED_FILE'
              ? `At most ${EMAIL_LIMITS.files} attachments.`
              : 'The attachments could not be read.';
        return res.status(422).json({ ok: false, error: message, field: 'attachments' });
      }

      if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) {
        return res.status(404).json({ ok: false, error: 'No such application.' });
      }

      let message;
      try {
        let tree;
        try {
          tree = JSON.parse(req.body?.body ?? 'null');
        } catch {
          throw new EmailInputError('The message could not be read.', 'body');
        }
        const subject = checkSubject(req.body?.subject);
        const body = renderBody(tree);
        const cc = parseRecipients(req.body?.cc, 'cc');
        const bcc = parseRecipients(req.body?.bcc, 'bcc');
        const attachments = checkAttachments(req.files ?? []);
        message = { subject, ...body, cc, bcc, attachments };
      } catch (error) {
        if (error instanceof EmailInputError) {
          return res.status(422).json({ ok: false, error: error.message, field: error.field });
        }
        throw error;
      }

      let applicant;
      try {
        const { rows } = await pool.query(
          'SELECT id, full_name, email FROM recruit_applicants WHERE id = $1',
          [req.params.id],
        );
        applicant = rows[0];
      } catch (error) {
        console.error('[fac-recruit] compose lookup failed:', error.message);
        return res.status(503).json({ ok: false, error: 'Could not find that candidate just now.' });
      }
      if (!applicant) return res.status(404).json({ ok: false, error: 'No such application.' });

      const from = managerSender();
      let result;
      try {
        result = await sendManagerMail({
          template: MANAGER_TEMPLATE,
          to: applicant.email,
          toName: applicant.full_name,
          from: from.formatted,
          replyTo: from.address,
          ...message,
        });
      } catch (error) {
        console.error(`[fac-recruit] manager email to applicant ${applicant.id} failed:`, error.message);
        // The server's own words: "Send As denied" and "mailbox full" call for
        // different fixes, and the manager is the one who has to ask for one.
        return res.status(502).json({
          ok: false,
          error: `The email was not sent. The mail server said: ${String(error.message).slice(0, 300)}`,
        });
      }

      const record = {
        subject: message.subject,
        text: message.text,
        sentBy: req.admin.email,
        from: from.address,
        cc: message.cc,
        bcc: message.bcc,
        attachments: message.attachments.map((a) => ({ name: a.filename, bytes: a.content.length })),
        mode: result.mode,
      };

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO recruit_outbox
             (template, to_email, to_name, applicant_id, vars, dedupe_key, sent_at, attempts)
           VALUES ($1, $2, $3, $4, $5, $6, now(), 1)`,
          [
            MANAGER_TEMPLATE,
            applicant.email,
            applicant.full_name,
            applicant.id,
            JSON.stringify(record),
            `manager:${randomUUID()}`,
          ],
        );
        await client.query(
          `INSERT INTO recruit_audit (applicant_id, actor_email, action, payload)
           VALUES ($1, $2, 'email_sent', $3)`,
          [applicant.id, req.admin.email, JSON.stringify({ subject: message.subject, mode: result.mode })],
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        // It went. Saying otherwise would invite sending it twice — so say
        // what is true: delivered, not filed.
        console.error(`[fac-recruit] manager email to applicant ${applicant.id} sent but not recorded:`, error.message);
        return res.json({ ok: true, mode: result.mode, recorded: false });
      } finally {
        client.release();
      }

      return res.json({ ok: true, mode: result.mode, recorded: true });
    });
  });

  return router;
}

export default createAdminRouter;
