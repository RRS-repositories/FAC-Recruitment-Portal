import { useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ROLES } from '@/data/roles';
import { cn } from '@/lib/cn';

/**
 * One chip per role, plus "All" (or "Default" on the settings screens).
 *
 * Built from ROLES, so a new role appears on every page that filters by role
 * with no edit here. Toggle buttons rather than tabs: they narrow what is
 * shown, they do not swap between panels. They wrap rather than scroll, so a
 * 320px screen never scrolls sideways.
 *
 * `value` is a role's apiKey (what the server stores), or null for all.
 */

const COUNTRY_SHORT = { IN: 'India', ZA: 'South Africa' };

/** "India · Intern", from the role registry. */
export const roleChipLabel = (role) =>
  `${COUNTRY_SHORT[role.countryCode] ?? role.country} · ${role.navName ?? role.title}`;

/** Every role, as { apiKey, label }, in the registry's order. */
export const ROLE_OPTIONS = Object.values(ROLES).map((r) => ({ apiKey: r.apiKey, label: roleChipLabel(r) }));

const isRole = (value) => ROLE_OPTIONS.some((r) => r.apiKey === value);

export function RoleChips({
  value,
  onChange,
  allLabel = 'All roles',
  only,
  label = 'Role',
  ariaLabel = 'Filter by role',
  className,
}) {
  const options = only ? ROLE_OPTIONS.filter((r) => only.includes(r.apiKey)) : ROLE_OPTIONS;
  const chip = (key, text) => {
    const on = (value ?? null) === key;
    return (
      <button
        key={key ?? 'all'}
        type="button"
        aria-pressed={on}
        onClick={() => onChange(key)}
        className={cn(
          'whitespace-nowrap rounded-full border-[1.5px] px-3.5 py-1.5 text-[0.8rem] font-semibold transition-colors',
          'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet',
          on ? 'border-violet bg-violet text-white' : 'border-line bg-white text-body hover:border-violet-soft',
        )}
      >
        {text}
      </button>
    );
  };

  return (
    <div className={cn('flex flex-wrap items-center gap-1.5', className)} role="group" aria-label={ariaLabel}>
      <span className="mr-1 text-[0.78rem] font-semibold uppercase tracking-[0.05em] text-muted">{label}</span>
      {chip(null, allLabel)}
      {options.map((r) => chip(r.apiKey, r.label))}
    </div>
  );
}

/**
 * The chosen role, kept in the URL as ?role=<apiKey> so a refresh or a shared
 * link keeps it. Other query parameters are left alone. An unknown value
 * reads as "all".
 */
export function useRoleParam() {
  const [params, setParams] = useSearchParams();
  const raw = params.get('role');
  const role = isRole(raw) ? raw : null;
  const setRole = useCallback(
    (next) =>
      setParams(
        (prev) => {
          const out = new URLSearchParams(prev);
          if (next) out.set('role', next);
          else out.delete('role');
          return out;
        },
        { replace: true },
      ),
    [setParams],
  );
  return [role, setRole];
}

export default RoleChips;
