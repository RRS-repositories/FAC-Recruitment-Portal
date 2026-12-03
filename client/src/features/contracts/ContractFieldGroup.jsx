import { Field, TextInput } from '@/components/ui/Field';
import { FIELD_COPY } from './contractFields';

const INPUT_TYPE = { email: 'email', date: 'date', int: 'text' };

/**
 * A set of contract fields as labelled inputs, in a responsive grid.
 *
 * Rules come from the server's field specs, so "required" and the limits
 * shown here are the ones the send will enforce. Long text fields span the
 * full width; everything else pairs up from 640px.
 */
export function ContractFieldGroup({ names, specs, values, errors = {}, onChange, disabled, readOnly, locked = [] }) {
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      {names.map((name) => {
        const spec = specs?.[name] ?? {};
        const copy = FIELD_COPY[name] ?? { label: name };
        const wide = spec.type === 'text' && spec.max >= 200;
        const range = spec.type === 'int' ? `${spec.min ?? 0}–${spec.max}` : null;
        return (
          <Field
            key={name}
            label={copy.label}
            hint={[copy.hint, range ? `Between ${range}.` : null].filter(Boolean).join(' ') || undefined}
            error={errors[name]}
            required={!spec.optional}
            className={wide ? 'sm:col-span-2' : undefined}
          >
            {(aria) => (
              <TextInput
                {...aria}
                name={name}
                type={INPUT_TYPE[spec.type] ?? 'text'}
                inputMode={spec.type === 'int' ? 'numeric' : undefined}
                maxLength={spec.max && spec.type !== 'int' ? spec.max : undefined}
                autoComplete="off"
                value={values[name] ?? ''}
                onChange={(event) => onChange?.(name, event.target.value)}
                disabled={disabled}
                readOnly={readOnly || locked.includes(name)}
                error={errors[name]}
              />
            )}
          </Field>
        );
      })}
    </div>
  );
}

export default ContractFieldGroup;
