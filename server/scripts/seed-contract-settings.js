import 'dotenv/config';
import { readFile } from 'node:fs/promises';

import { ContractFieldError, fieldsFrom, normaliseSection } from '../lib/contracts/fields.js';
import { getContractDefaults, setContractSettings } from '../lib/contracts/settings.js';
import { contractTemplate } from '../lib/contracts/templates.js';
import { pool } from '../lib/db.js';

/**
 * Load the contract settings -- company, signatory, default terms -- from the
 * contract kit's company.json, which lives OUTSIDE this repo (the repo is
 * public; the signatory and company details are not code).
 *
 *   node scripts/seed-contract-settings.js <path/to/company.json> --dry-run
 *   node scripts/seed-contract-settings.js <path/to/company.json> [--template sales_sa]
 *
 * --dry-run validates everything and prints what would be written, writing
 * nothing. Without it, each section is upserted. Once the Settings screen
 * exists, that is where these are changed; this is for the first load.
 *
 * The kit's file has one key the portal names differently: the default
 * contractor_country, which the kit does not have, is taken from
 * data_protection_country (the country its privacy wording is written for).
 */

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const templateAt = args.indexOf('--template');
const templateKey = templateAt !== -1 ? args[templateAt + 1] : 'sales_sa';
const file = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--template');

async function main() {
  if (!file) throw new Error('usage: node scripts/seed-contract-settings.js <company.json> [--template sales_sa] [--dry-run]');
  if (!contractTemplate(templateKey)) throw new Error(`unknown contract template: ${templateKey}`);

  const kit = JSON.parse(await readFile(file, 'utf8'));
  const source = { contractor_country: kit.data_protection_country, ...kit };
  const sectionInput = (section) =>
    Object.fromEntries(fieldsFrom(section).filter((n) => source[n] !== undefined && source[n] !== '').map((n) => [n, source[n]]));

  const plan = [
    ['company', sectionInput('company')],
    ['signatory', sectionInput('signatory')],
    ['terms', sectionInput('terms')],
  ];

  const { rows } = await pool.query('SELECT current_database() AS db');
  console.log(`Target: ${rows[0].db}${dryRun ? '  [dry run]' : ''}  template: ${templateKey}`);

  // Validate every section before writing any, so a bad file changes nothing.
  for (const [section, input] of plan) normaliseSection(section, input);

  for (const [section, input] of plan) {
    if (dryRun) {
      console.log(`  would set ${section}: ${Object.keys(input).join(', ')}`);
      continue;
    }
    const { key, before } = await setContractSettings(section, input, { templateKey });
    console.log(`  ${before ? 'updated' : 'created'} ${key}`);
  }

  if (!dryRun) {
    const { missing } = await getContractDefaults(templateKey);
    console.log(missing.length ? `  still missing: ${missing.join(', ')}` : '  contract settings complete');
  }
}

main()
  .catch((err) => {
    console.error(err instanceof ContractFieldError ? `Refused: ${err.message}` : err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
