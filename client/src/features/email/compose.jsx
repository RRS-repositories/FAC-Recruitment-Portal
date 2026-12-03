import { createContext, useCallback, useContext, useState } from 'react';
import { cn } from '@/lib/cn';
import { EmailComposer } from './EmailComposer';

/**
 * One compose window for the whole admin area.
 *
 * Provided by AdminShell, so any page can open it with the candidate it is
 * for, and opening a second replaces nothing silently: while one is being
 * written, another candidate's link asks first.
 */

const ComposeContext = createContext(null);

export function ComposeProvider({ children }) {
  const [current, setCurrent] = useState(null);

  const open = useCallback((to) => {
    setCurrent((existing) => {
      if (!existing) return { ...to, key: Date.now() };
      if (existing.applicantId === to.applicantId) return existing;
      return window.confirm(`You are writing to ${existing.name}. Discard that email and start one to ${to.name}?`)
        ? { ...to, key: Date.now() }
        : existing;
    });
  }, []);

  return (
    <ComposeContext.Provider value={open}>
      {children}
      {current ? (
        <EmailComposer
          key={current.key}
          to={current}
          onClose={() => setCurrent(null)}
          onSent={(result) => current.onSent?.(result)}
        />
      ) : null}
    </ComposeContext.Provider>
  );
}

/** Opens the compose window: `open({ applicantId, name, email, onSent? })`. */
export const useCompose = () => useContext(ComposeContext);

/**
 * A candidate's email address that opens the compose window rather than the
 * computer's mail app — so the email goes from the hiring mailbox and lands
 * in their history.
 *
 * `before` runs first: a panel that traps focus must close before a window
 * that needs the keyboard opens beside it.
 */
export function EmailLink({ applicantId, name, email, onSent, before, className }) {
  const open = useCompose();
  if (!open || !applicantId) {
    return <span className={className}>{email}</span>;
  }
  return (
    <button
      type="button"
      title={`Email ${name}`}
      onClick={(event) => {
        // Rows that open on click must not also open.
        event.stopPropagation();
        before?.();
        open({ applicantId, name, email, onSent });
      }}
      className={cn(
        'max-w-full text-left underline-offset-2 hover:text-violet-deep hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet',
        className,
      )}
    >
      {email}
    </button>
  );
}
