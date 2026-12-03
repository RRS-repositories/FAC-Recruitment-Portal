import { useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';

/**
 * The candidate's signing link, shown the one time it exists in readable form.
 *
 * The server keeps only a hash, so once this panel is closed the link cannot
 * be shown again -- Resend makes a new one. Said plainly, because "where do I
 * find the link?" is the question a manager will otherwise ask later.
 */
export function LinkOnce({ link, emailNote }) {
  const input = useRef(null);
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      // Clipboard refused (insecure context, permissions). Select the text
      // so a manual copy is one keystroke away.
      input.current?.select();
    }
  };

  return (
    <div className="rounded-panel border border-line bg-lav-soft p-4">
      <label htmlFor="contract-link" className="block text-[0.78rem] font-bold uppercase tracking-[0.06em] text-violet-deep">
        Signing link
      </label>
      <div className="mt-2 flex flex-col gap-2 sm:flex-row">
        <input
          ref={input}
          id="contract-link"
          readOnly
          value={link}
          onFocus={(event) => event.target.select()}
          className="min-w-0 flex-1 rounded-control border-[1.5px] border-line bg-white px-3 py-2.5 font-mono text-[0.8rem] text-ink"
        />
        <Button variant="secondary" size="sm" onClick={copy} aria-live="polite">
          <Icon name={copied ? 'check' : 'file'} size={15} aria-hidden="true" />
          {copied ? 'Copied' : 'Copy link'}
        </Button>
      </div>
      <p className="mt-2 text-[0.8rem] leading-relaxed text-muted">
        {emailNote ? `${emailNote} ` : ''}This link is shown only now. If it is lost, use Resend to make a new one.
      </p>
    </div>
  );
}

export default LinkOnce;
