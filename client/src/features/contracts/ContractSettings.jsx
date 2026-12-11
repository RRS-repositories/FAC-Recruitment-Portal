import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { adminContractSettings, adminSaveContractSettings } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { ContractFieldGroup } from './ContractFieldGroup';
import { FIELD_COPY, fieldsOf, filled, formValues } from './contractFields';

const SECTIONS = [
  {
    key: 'signatory',
    title: 'Signing for the firm',
    body: 'Printed in the firm’s signature block of every new contract. Changing it never alters a contract already sent.',
  },
  { key: 'terms', title: 'Default terms', body: 'Prefilled on each new contract, where they can be changed for that contract only.' },
  { key: 'company', title: 'Company details', body: 'The firm as named in the contract.' },
];

function Section({ section, specs, saved, templateKey, canEdit, onSaved }) {
  const names = fieldsOf(section.key, specs);
  const [editing, setEditing] = useState(false);
  const [values, setValues] = useState(() => formValues(names, saved.values));
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const empty = names.filter((n) => !specs[n]?.optional && !String(saved.values?.[n] ?? '').trim());

  const start = () => {
    setValues(formValues(names, saved.values));
    setErrors({});
    setError('');
    setEditing(true);
  };

  const save = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const out = await adminSaveContractSettings(section.key, filled(values), section.key === 'terms' ? templateKey : undefined);
      setEditing(false);
      onSaved?.(out.settings);
    } catch (failure) {
      if (failure.status === 400 && failure.payload?.fields) setErrors(failure.payload.fields);
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="rounded-panel bg-white p-5 shadow-card sm:p-6" aria-labelledby={`contract-settings-${section.key}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 max-w-prose">
          <h3 id={`contract-settings-${section.key}`} className="text-[1rem] font-bold text-ink">{section.title}</h3>
          <p className="mt-0.5 text-[0.84rem] text-muted">{section.body}</p>
        </div>
        {canEdit && !editing ? (
          <Button variant="secondary" size="sm" onClick={start}>
            {empty.length === names.length ? 'Set up' : 'Edit'}
          </Button>
        ) : null}
      </div>

      {editing ? (
        <form className="mt-4" onSubmit={save} noValidate>
          {error ? (
            <p role="alert" className="mb-4 rounded-panel bg-red-50 px-4 py-3 text-[0.86rem] font-semibold text-danger">{error}</p>
          ) : null}
          <ContractFieldGroup
            names={names}
            specs={specs}
            values={values}
            errors={errors}
            disabled={busy}
            onChange={(name, value) => setValues((v) => ({ ...v, [name]: value }))}
          />
          <div className="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="secondary" size="sm" onClick={() => setEditing(false)} disabled={busy}>Cancel</Button>
            <Button type="submit" size="sm" disabled={busy}>{busy ? 'Saving…' : 'Save'}</Button>
          </div>
        </form>
      ) : (
        <>
          {empty.length ? (
            <p className="mt-3 flex items-start gap-1.5 text-[0.84rem] font-medium text-amber-700">
              <Icon name="alert" size={15} className="mt-0.5 shrink-0" aria-hidden="true" />
              {empty.length === names.length
                ? 'Not set yet. Each new contract will need these typed in by hand.'
                : `Missing: ${empty.map((n) => FIELD_COPY[n]?.label ?? n).join(', ')}.`}
            </p>
          ) : null}
          <dl className="mt-3 grid gap-x-6 gap-y-2 sm:grid-cols-2">
            {names
              .filter((n) => String(saved.values?.[n] ?? '').trim())
              .map((n) => (
                <div key={n} className="min-w-0">
                  <dt className="text-[0.74rem] font-semibold uppercase tracking-[0.06em] text-muted">{FIELD_COPY[n]?.label ?? n}</dt>
                  <dd className="break-words text-[0.88rem] text-body">{String(saved.values[n])}</dd>
                </div>
              ))}
          </dl>
          {saved.updatedAt ? (
            <p className="mt-3 text-[0.78rem] text-muted">
              Last changed {formatDateTime(saved.updatedAt)}
              {saved.changedBy ? ` by ${saved.changedBy}` : ''}.
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}

/**
 * The contract settings: signatory, default terms, company. Everyone signed in
 * can read them -- they are printed on every contract -- and administrators
 * can change them. Every change is logged with who made it.
 */
export function ContractSettings({ specs, templateKey, canEdit, onChanged, sections, termsTitle }) {
  const [settings, setSettings] = useState(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setError('');
    try {
      setSettings((await adminContractSettings(templateKey)).settings);
    } catch (failure) {
      setError(failure.message);
    }
  }, [templateKey]);

  useEffect(() => {
    load();
  }, [load]);

  if (error) {
    return (
      <p role="alert" className="rounded-panel bg-red-50 px-4 py-3 text-[0.88rem] font-semibold text-danger">
        {error}{' '}
        <Button variant="secondary" size="sm" onClick={load} className="ml-2">Try again</Button>
      </p>
    );
  }
  if (!settings) return <p className="px-1 py-6 text-[0.88rem] text-muted">Loading…</p>;

  return (
    <div className="grid gap-4">
      {!canEdit ? (
        <p className="text-[0.84rem] text-muted">Only an administrator can change these.</p>
      ) : null}
      {/* `sections` narrows the screen to some of them: Default shows what
          every role shares, a role shows its own terms (ContractsPage). */}
      {SECTIONS.filter((s) => !sections || sections.includes(s.key)).map((section) => (
        <Section
          // Re-mounted when the saved values change, so an edit always starts
          // from what is stored.
          key={`${section.key}:${settings[section.key]?.updatedAt ?? 'unset'}`}
          section={section.key === 'terms' && termsTitle ? { ...section, title: termsTitle } : section}
          specs={specs}
          saved={settings[section.key] ?? { values: {} }}
          templateKey={templateKey}
          canEdit={canEdit}
          onSaved={(next) => {
            setSettings(next);
            onChanged?.();
          }}
        />
      ))}
    </div>
  );
}

export default ContractSettings;
