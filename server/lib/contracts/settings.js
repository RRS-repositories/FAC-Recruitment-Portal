import { pool } from '../db.js';
import { ContractFieldError, FIELD_SPECS, fieldsFrom, normaliseSection } from './fields.js';
import { contractTemplate } from './templates.js';

/**
 * The parts of a contract that are the company's, not the candidate's, held
 * in recruit_settings so they can be changed without a deploy:
 *
 *   contract.signatory         who signs for the company (name, position,
 *                              initials) — changed from time to time
 *   contract.company           the company's identity and notices address
 *   contract.terms.<template>  the default engagement terms for a template;
 *                              a manager may change them for one contract
 *
 * None of this is in code or in the repo (decided 3 Dec 2026): the repo is
 * public, and a signatory changing must not need a release. Each contract
 * COPIES the values at send, so changing a setting never alters a contract
 * already sent.
 *
 * A missing value is not guessed. getContractDefaults() reports what is
 * missing and the send is refused until it is set -- degrade loudly.
 */

export const CONTRACT_SETTING_KEYS = Object.freeze({
  signatory: 'contract.signatory',
  company: 'contract.company',
  terms: (templateKey) => `contract.terms.${templateKey}`,
});

const SECTIONS = Object.freeze(['company', 'signatory', 'terms']);

function settingKey(section, templateKey) {
  if (!SECTIONS.includes(section)) throw new ContractFieldError(`unknown settings section: ${section}`);
  if (section !== 'terms') return CONTRACT_SETTING_KEYS[section];
  if (!contractTemplate(templateKey)) throw new ContractFieldError(`unknown contract template: ${templateKey}`);
  return CONTRACT_SETTING_KEYS.terms(templateKey);
}

/** Only the fields a section owns, ignoring anything else stored alongside. */
function pick(section, stored) {
  const out = {};
  if (!stored || typeof stored !== 'object') return out;
  for (const name of fieldsFrom(section)) {
    const v = stored[name];
    if (v !== undefined && v !== null && String(v).trim() !== '') out[name] = v;
  }
  return out;
}

/**
 * Everything a send form needs to prefill, plus what is missing. One query.
 *
 * @returns {Promise<{ values: Record<string, string|number>, missing: string[] }>}
 *          `missing`: required company/signatory/terms fields with no value.
 */
export async function getContractDefaults(templateKey, db = pool) {
  const termsKey = settingKey('terms', templateKey);
  const { rows } = await db.query('SELECT key, value FROM recruit_settings WHERE key = ANY($1::text[])', [
    [CONTRACT_SETTING_KEYS.company, CONTRACT_SETTING_KEYS.signatory, termsKey],
  ]);
  const stored = new Map(rows.map((r) => [r.key, r.value]));
  const values = {
    ...pick('company', stored.get(CONTRACT_SETTING_KEYS.company)),
    ...pick('signatory', stored.get(CONTRACT_SETTING_KEYS.signatory)),
    ...pick('terms', stored.get(termsKey)),
  };
  const missing = SECTIONS.flatMap((s) => fieldsFrom(s)).filter((n) => !FIELD_SPECS[n].optional && !(n in values));
  return { values, missing };
}

/**
 * Save one section, validated with the same rules the send uses. Unknown keys
 * are refused rather than dropped: a typo in Settings should be an error the
 * admin sees, not a value that silently never arrives.
 *
 * One statement does the read, the write and the log: the first CTE reads
 * the old value from the snapshot before the upsert, and the log row is
 * written in the same statement, so a change can never be saved without its
 * record of who made it. `adminId` null (the seed script) writes no log row.
 *
 * @returns {Promise<{ key: string, before: object|null, after: object }>}
 */
export async function setContractSettings(section, input, { templateKey, adminId = null, db = pool } = {}) {
  const key = settingKey(section, templateKey);
  const owned = new Set(fieldsFrom(section));
  const unknown = Object.keys(input ?? {}).filter((k) => !owned.has(k));
  if (unknown.length) throw new ContractFieldError(`not a ${section} setting: ${unknown.join(', ')}`, unknown);

  const after = normaliseSection(section, input);
  const { rows } = await db.query(
    `WITH previous AS (SELECT value FROM recruit_settings WHERE key = $1),
     saved AS (
       INSERT INTO recruit_settings (key, value, updated_at)
       VALUES ($1, $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
       RETURNING key
     ),
     logged AS (
       INSERT INTO recruit_contract_settings_log (key, before, after, admin_id)
       SELECT $1, (SELECT value FROM previous), $2::jsonb, $3::integer
        WHERE $3::integer IS NOT NULL
       RETURNING id
     )
     SELECT (SELECT value FROM previous) AS before, (SELECT count(*) FROM saved) AS saved`,
    [key, JSON.stringify(after), adminId],
  );
  return { key, before: rows[0]?.before ?? null, after };
}

/**
 * The three sections as stored, for the Settings screen, plus when each last
 * changed and by whom.
 */
export async function getContractSettings(templateKey, db = pool) {
  const termsKey = settingKey('terms', templateKey);
  const keys = [CONTRACT_SETTING_KEYS.company, CONTRACT_SETTING_KEYS.signatory, termsKey];
  const { rows } = await db.query(
    `SELECT s.key, s.value, s.updated_at, l.changed_at, a.email AS changed_by
       FROM recruit_settings s
       LEFT JOIN LATERAL (
         SELECT changed_at, admin_id FROM recruit_contract_settings_log
          WHERE key = s.key ORDER BY changed_at DESC LIMIT 1
       ) l ON true
       LEFT JOIN recruit_admins a ON a.id = l.admin_id
      WHERE s.key = ANY($1::text[])`,
    [keys],
  );
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const section = (name, key) => {
    const row = byKey.get(key);
    return {
      key,
      values: pick(name, row?.value),
      updatedAt: row?.updated_at ?? null,
      changedBy: row?.changed_by ?? null,
    };
  };
  return {
    company: section('company', CONTRACT_SETTING_KEYS.company),
    signatory: section('signatory', CONTRACT_SETTING_KEYS.signatory),
    terms: section('terms', termsKey),
  };
}
