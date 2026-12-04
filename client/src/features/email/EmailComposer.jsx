import { useEffect, useId, useRef, useState } from 'react';
import { Icon } from '@/components/ui/Icon';
import { adminComposeConfig, adminSendEmail } from '@/lib/api';
import { cn } from '@/lib/cn';
import { isEmptyTree, toBodyTree } from './bodyTree';

/**
 * The compose window: a manager writing to one candidate.
 *
 * Docked bottom-right like a mail client's, so the page it was opened from
 * stays usable behind it; it can be minimised to its title bar or expanded to
 * a larger window. On a phone it is the whole screen, because a docked window
 * there would be a box too small to write in.
 *
 * It is not a modal, deliberately: a manager writing "as discussed on the
 * call…" wants to look things up on the page while writing. So no focus trap —
 * but Escape minimises rather than closes, because closing throws away what
 * was written, and that should only ever happen by asking for it.
 *
 * What is sent is the editor as a tree (bodyTree.js), never its HTML.
 */

const TOOLS = [
  { cmd: 'undo', icon: 'undo', label: 'Undo' },
  { cmd: 'redo', icon: 'redo', label: 'Redo' },
  null,
  { cmd: 'bold', text: 'B', className: 'font-bold', label: 'Bold' },
  { cmd: 'italic', text: 'I', className: 'italic font-serif', label: 'Italic' },
  { cmd: 'underline', text: 'U', className: 'underline', label: 'Underline' },
  null,
  { cmd: 'insertUnorderedList', icon: 'listBullet', label: 'Bulleted list' },
  { cmd: 'insertOrderedList', icon: 'listNumber', label: 'Numbered list' },
  null,
  { cmd: 'link', icon: 'link', label: 'Add a link' },
  { cmd: 'removeFormat', icon: 'clearFormat', label: 'Clear formatting' },
];

const MB = (bytes) => `${(bytes / 1024 / 1024).toFixed(bytes < 1024 * 1024 ? 2 : 1)} MB`;
const ACCEPT = '.pdf,.doc,.docx,.xls,.xlsx,.csv,.txt,.jpg,.jpeg,.png';

// The same rule the server applies; here it only saves a round trip.
const normaliseHref = (raw) => {
  const value = raw.trim();
  if (!value) return null;
  if (/^(https?:\/\/|mailto:)/i.test(value)) return value;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return `mailto:${value}`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return null; // javascript:, data: …
  return `https://${value}`;
};

export function EmailComposer({ to, onClose, onSent }) {
  const titleId = useId();
  const editor = useRef(null);
  const fileInput = useRef(null);
  const savedRange = useRef(null);

  const [config, setConfig] = useState(null);
  const [configError, setConfigError] = useState('');
  const [size, setSize] = useState('docked'); // docked | min | max
  const [showCc, setShowCc] = useState(false);
  const [showBcc, setShowBcc] = useState(false);
  const [cc, setCc] = useState('');
  const [bcc, setBcc] = useState('');
  const [subject, setSubject] = useState('');
  const [files, setFiles] = useState([]);
  const [linking, setLinking] = useState(false);
  const [linkValue, setLinkValue] = useState('');
  const [state, setState] = useState({ busy: false, error: '', field: '', sent: null });

  useEffect(() => {
    let live = true;
    adminComposeConfig()
      .then((c) => live && setConfig(c))
      .catch((e) => live && setConfigError(e.message));
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    if (size !== 'min') editor.current?.focus();
  }, [size]);

  const hasContent = () =>
    Boolean(subject.trim() || cc.trim() || bcc.trim() || files.length) ||
    !isEmptyTree(toBodyTree(editor.current ?? { childNodes: [] }));

  const close = () => {
    if (state.sent || !hasContent() || window.confirm('Discard this email? What you wrote will be lost.')) {
      onClose();
    }
  };

  // ── The editor ──
  const run = (cmd) => {
    editor.current?.focus();
    if (cmd === 'link') {
      const selection = window.getSelection();
      savedRange.current = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
      setLinkValue('');
      setLinking(true);
      return;
    }
    document.execCommand(cmd, false);
  };

  const applyLink = () => {
    const href = normaliseHref(linkValue);
    setLinking(false);
    editor.current?.focus();
    if (!href) return;
    const selection = window.getSelection();
    if (savedRange.current) {
      selection.removeAllRanges();
      selection.addRange(savedRange.current);
    }
    if (selection && !selection.isCollapsed) {
      document.execCommand('createLink', false, href);
    } else {
      // Nothing selected: the address itself becomes the link's words. Built
      // as nodes, not an HTML string, so nothing typed here is parsed.
      const a = document.createElement('a');
      a.href = href;
      a.textContent = href.replace(/^mailto:/, '');
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
      if (range && editor.current.contains(range.startContainer)) {
        range.insertNode(a);
        range.setStartAfter(a);
        range.collapse(true);
        selection.removeAllRanges();
        selection.addRange(range);
      } else {
        editor.current.appendChild(a);
      }
    }
  };

  // Paste as plain text: a pasted web page brings fonts, colours and tables
  // that would be thrown away on sending anyway — better not to show them.
  const onPaste = (event) => {
    event.preventDefault();
    const text = event.clipboardData?.getData('text/plain') ?? '';
    document.execCommand('insertText', false, text);
  };

  const onKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      if (linking) setLinking(false);
      else setSize('min');
    }
  };

  // ── Attachments ──
  const addFiles = (list) => {
    const limit = config?.limits;
    const next = [...files];
    const problems = [];
    for (const file of list) {
      if (limit && next.length >= limit.files) {
        problems.push(`At most ${limit.files} attachments.`);
        break;
      }
      if (limit && file.size > limit.fileBytes) {
        problems.push(`"${file.name}" is over ${MB(limit.fileBytes)}.`);
        continue;
      }
      next.push(file);
    }
    setFiles(next);
    setState((s) => ({ ...s, error: problems.join(' '), field: problems.length ? 'attachments' : '' }));
  };

  // ── Sending ──
  const send = async () => {
    const body = toBodyTree(editor.current);
    if (!subject.trim()) return setState((s) => ({ ...s, error: 'Add a subject.', field: 'subject' }));
    if (isEmptyTree(body)) return setState((s) => ({ ...s, error: 'Write a message before sending.', field: 'body' }));

    setState({ busy: true, error: '', field: '', sent: null });
    try {
      const result = await adminSendEmail(to.applicantId, {
        subject: subject.trim(),
        body,
        cc: showCc ? cc : '',
        bcc: showBcc ? bcc : '',
        files,
      });
      setState({ busy: false, error: '', field: '', sent: result });
      onSent?.(result);
    } catch (error) {
      setState({ busy: false, error: error.message, field: error.payload?.field ?? '', sent: null });
    }
  };

  const from = config?.from;
  const total = files.reduce((n, f) => n + f.size, 0);
  const fieldRow = 'flex items-center gap-3 border-b border-line px-5 py-2.5';
  const fieldLabel = 'w-16 shrink-0 text-[0.86rem] text-muted';
  const plainInput =
    'min-w-0 flex-1 bg-transparent py-1 text-[0.9rem] text-ink outline-none placeholder:text-muted/70';

  return (
    <section
      role="dialog"
      aria-labelledby={titleId}
      onKeyDown={onKeyDown}
      className={cn(
        'fixed z-40 flex flex-col overflow-hidden border border-line bg-white shadow-[0_12px_48px_rgba(18,16,43,0.28)]',
        // A phone: the whole screen, unless minimised to a bar along the bottom.
        size === 'min'
          ? 'bottom-0 right-0 w-full sm:right-6 sm:w-80 sm:rounded-t-panel'
          : size === 'max'
            ? 'inset-0 sm:inset-auto sm:left-1/2 sm:top-1/2 sm:h-[86vh] sm:w-[min(64rem,94vw)] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-panel'
            : 'inset-0 sm:inset-auto sm:bottom-0 sm:right-6 sm:h-[min(40rem,88vh)] sm:w-[36rem] sm:rounded-t-panel',
      )}
    >
      {/* Title bar */}
      <header className="flex h-12 shrink-0 items-center gap-1 bg-ink pl-5 pr-2 text-white">
        <button
          type="button"
          onClick={() => setSize(size === 'min' ? 'docked' : 'min')}
          className="min-w-0 flex-1 truncate text-left text-[0.95rem] font-bold focus-visible:outline-none"
        >
          <span id={titleId}>{subject.trim() || 'New email'}</span>
        </button>
        {[
          size === 'min'
            ? { icon: 'expand', label: 'Restore', onClick: () => setSize('docked') }
            : { icon: 'minus', label: 'Minimise', onClick: () => setSize('min') },
          size === 'max'
            ? { icon: 'shrink', label: 'Exit full size', onClick: () => setSize('docked') }
            : { icon: 'expand', label: 'Full size', onClick: () => setSize('max'), hideOnMin: true },
          { icon: 'close', label: 'Close', onClick: close },
        ]
          .filter((b) => !(b.hideOnMin && size === 'min'))
          .map((b) => (
            <button
              key={b.label}
              type="button"
              onClick={b.onClick}
              aria-label={b.label}
              title={b.label}
              className="grid h-9 w-9 place-items-center rounded-control text-white/85 hover:bg-white/10 hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-white/70"
            >
              <Icon name={b.icon} size={17} />
            </button>
          ))}
      </header>

      {state.sent ? (
        <div className={cn('flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center', size === 'min' && 'hidden')}>
          <span className="grid h-12 w-12 place-items-center rounded-full bg-emerald-50 text-ok">
            <Icon name="check" size={24} />
          </span>
          <p className="text-[1rem] font-bold text-ink">
            {state.sent.mode === 'file' ? 'Written to a file — not delivered' : `Sent to ${to.name}`}
          </p>
          <p className="max-w-sm text-[0.86rem] text-muted">
            {state.sent.mode === 'file'
              ? 'No mailbox is configured on this server, so the email was saved to disk instead of being sent.'
              : state.sent.recorded === false
                ? 'It went, but could not be added to their email history. Nothing needs sending again.'
                : 'It is in their email history.'}
          </p>
          <button
            type="button"
            onClick={onClose}
            className="mt-2 rounded-control bg-ink px-5 py-2 text-[0.9rem] font-semibold text-white hover:brightness-125"
          >
            Close
          </button>
        </div>
      ) : (
        <div className={cn('flex min-h-0 flex-1 flex-col', size === 'min' && 'hidden')}>
          {/* From — shown, because the address it goes from is a setting */}
          <div className={cn(fieldRow, 'bg-canvas/60')}>
            <span className={fieldLabel}>From</span>
            <span className="min-w-0 flex-1 truncate text-[0.88rem] text-body">
              {from ? `${from.name} <${from.address}>` : configError || 'Loading…'}
            </span>
          </div>
          {from && !from.configured ? (
            <p className="border-b border-line bg-amber-50 px-5 py-2 text-[0.8rem] text-warn">
              MANAGER_MAIL_FROM is not set on the server, so this goes from the portal’s own address.
            </p>
          ) : null}
          {/* Set up in a way that will not work (lib/managerMailer.js):
              said before sending, not after it fails. */}
          {config?.sendsVia?.warning ? (
            <p className="border-b border-line bg-amber-50 px-5 py-2 text-[0.8rem] text-warn">
              {config.sendsVia.warning}
            </p>
          ) : null}
          {config?.mailMode === 'file' ? (
            <p className="border-b border-line bg-amber-50 px-5 py-2 text-[0.8rem] text-warn">
              No mailbox is configured on this server — this will be written to a file, not delivered.
            </p>
          ) : null}

          <div className={fieldRow}>
            <span className={fieldLabel}>To</span>
            <span className="min-w-0 flex-1 truncate text-[0.9rem] text-ink" title={to.email}>
              <b className="font-semibold">{to.name}</b>{' '}
              <span className="text-muted">&lt;{to.email}&gt;</span>
            </span>
            <span className="flex shrink-0 gap-2 text-[0.86rem]">
              {!showCc ? (
                <button type="button" onClick={() => setShowCc(true)} className="font-medium text-violet-deep hover:underline">
                  Cc
                </button>
              ) : null}
              {!showBcc ? (
                <button type="button" onClick={() => setShowBcc(true)} className="font-medium text-violet-deep hover:underline">
                  Bcc
                </button>
              ) : null}
            </span>
          </div>
          {showCc ? (
            <label className={cn(fieldRow, state.field === 'cc' && 'bg-red-50')}>
              <span className={fieldLabel}>Cc</span>
              <input
                className={plainInput}
                value={cc}
                onChange={(e) => setCc(e.target.value)}
                placeholder="Addresses, separated by commas"
                autoFocus
              />
            </label>
          ) : null}
          {showBcc ? (
            <label className={cn(fieldRow, state.field === 'bcc' && 'bg-red-50')}>
              <span className={fieldLabel}>Bcc</span>
              <input
                className={plainInput}
                value={bcc}
                onChange={(e) => setBcc(e.target.value)}
                placeholder="Addresses, separated by commas"
                autoFocus
              />
            </label>
          ) : null}
          <label className={cn(fieldRow, state.field === 'subject' && 'bg-red-50')}>
            <span className={fieldLabel}>Subject</span>
            <input
              className={plainInput}
              value={subject}
              maxLength={config?.limits?.subject ?? 200}
              onChange={(e) => setSubject(e.target.value)}
            />
          </label>

          {/* Toolbar */}
          <div className="flex shrink-0 flex-wrap items-center gap-0.5 border-b border-line bg-canvas/60 px-3 py-1.5" role="toolbar" aria-label="Formatting">
            {TOOLS.map((tool, i) =>
              tool ? (
                <button
                  key={tool.cmd}
                  type="button"
                  // mousedown, not click: a click moves focus out of the
                  // editor first and loses the selection being formatted.
                  onMouseDown={(e) => {
                    e.preventDefault();
                    run(tool.cmd);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      run(tool.cmd);
                    }
                  }}
                  aria-label={tool.label}
                  title={tool.label}
                  className="grid h-8 w-8 place-items-center rounded-control text-body hover:bg-lav hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet"
                >
                  {tool.icon ? (
                    <Icon name={tool.icon} size={17} />
                  ) : (
                    <span className={cn('text-[0.95rem] leading-none', tool.className)}>{tool.text}</span>
                  )}
                </button>
              ) : (
                <span key={`sep-${i}`} className="mx-1.5 h-5 w-px bg-line" aria-hidden="true" />
              ),
            )}
          </div>
          {linking ? (
            <form
              className="flex shrink-0 items-center gap-2 border-b border-line bg-lav-soft px-5 py-2"
              onSubmit={(e) => {
                e.preventDefault();
                applyLink();
              }}
            >
              <input
                className={cn(plainInput, 'rounded-control border border-line bg-white px-2.5')}
                value={linkValue}
                onChange={(e) => setLinkValue(e.target.value)}
                placeholder="https://… or an email address"
                aria-label="Link address"
                autoFocus
              />
              <button type="submit" className="rounded-control bg-ink px-3 py-1.5 text-[0.84rem] font-semibold text-white">
                Add link
              </button>
              <button type="button" onClick={() => setLinking(false)} className="px-2 text-[0.84rem] text-muted hover:text-ink">
                Cancel
              </button>
            </form>
          ) : null}

          {/* The message */}
          <div
            ref={editor}
            contentEditable={!state.busy}
            suppressContentEditableWarning
            role="textbox"
            aria-multiline="true"
            aria-label="Message"
            onPaste={onPaste}
            className={cn(
              'min-h-[10rem] flex-1 overflow-y-auto px-5 py-4 text-[0.92rem] leading-relaxed text-ink outline-none',
              '[&_a]:text-violet-deep [&_a]:underline [&_ol]:list-decimal [&_ol]:pl-6 [&_ul]:list-disc [&_ul]:pl-6',
              state.field === 'body' && 'bg-red-50/40',
            )}
          />

          {files.length ? (
            <ul className="flex shrink-0 flex-wrap gap-2 border-t border-line px-5 py-2.5">
              {files.map((file, i) => (
                <li
                  key={`${file.name}-${i}`}
                  className="flex max-w-full items-center gap-2 rounded-control border border-line bg-canvas px-2.5 py-1 text-[0.8rem]"
                >
                  <Icon name="file" size={14} className="shrink-0 text-muted" />
                  <span className="truncate text-ink">{file.name}</span>
                  <span className="shrink-0 text-muted tabular">{MB(file.size)}</span>
                  <button
                    type="button"
                    onClick={() => setFiles(files.filter((_, j) => j !== i))}
                    aria-label={`Remove ${file.name}`}
                    className="text-muted hover:text-danger"
                  >
                    <Icon name="close" size={14} />
                  </button>
                </li>
              ))}
              <li className="self-center text-[0.76rem] text-muted tabular">{MB(total)} in all</li>
            </ul>
          ) : null}

          {state.error ? (
            <p role="alert" className="shrink-0 border-t border-red-200 bg-red-50 px-5 py-2.5 text-[0.84rem] font-medium text-danger">
              {state.error}
            </p>
          ) : null}

          {/* Footer */}
          <footer className="flex shrink-0 items-center gap-1 border-t border-line bg-canvas/60 px-4 py-3">
            <button
              type="button"
              onClick={send}
              disabled={state.busy || !config}
              className="mr-2 inline-flex items-center gap-2 rounded-control bg-violet px-5 py-2.5 text-[0.92rem] font-semibold text-white transition hover:bg-violet-deep disabled:cursor-not-allowed disabled:opacity-60"
            >
              <Icon name="send" size={16} />
              {state.busy ? 'Sending…' : 'Send'}
            </button>
            <button
              type="button"
              onClick={() => fileInput.current?.click()}
              disabled={state.busy}
              aria-label="Attach files"
              title="Attach files (PDF, Word, Excel, CSV, text, JPG, PNG)"
              className="grid h-10 w-10 place-items-center rounded-control text-body hover:bg-lav hover:text-ink"
            >
              <Icon name="paperclip" size={19} />
            </button>
            <input
              ref={fileInput}
              type="file"
              multiple
              accept={ACCEPT}
              className="hidden"
              onChange={(e) => {
                addFiles([...e.target.files]);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              onClick={close}
              disabled={state.busy}
              aria-label="Discard"
              title="Discard"
              className="ml-auto grid h-10 w-10 place-items-center rounded-control text-muted hover:bg-red-50 hover:text-danger"
            >
              <Icon name="trash" size={18} />
            </button>
          </footer>
        </div>
      )}
    </section>
  );
}
