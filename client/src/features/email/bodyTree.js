/**
 * The compose box's editor, as the small tree the server accepts.
 *
 * The server never receives HTML (see server/lib/managerEmail.js). This walks
 * the editor and keeps only what the toolbar can make: paragraphs, line
 * breaks, bold, italic, underline, the two lists, and links. Everything else
 * a browser's editor produces — the <div> Chrome makes for each new line, a
 * <span> carrying a font, a <strong> where <b> was asked for — is mapped to
 * one of those or reduced to its text. Nothing is sent that the server would
 * refuse, so a manager never sees "the message could not be read" for
 * something they typed.
 *
 * Takes any object shaped like a DOM node (nodeType, nodeName, childNodes,
 * textContent, getAttribute), which is what lets it be tested without a
 * browser.
 */

const TEXT = 3;
const ELEMENT = 1;

// Tags that start a new paragraph.
const BLOCK = new Set([
  'P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'SECTION', 'ARTICLE',
  'HEADER', 'FOOTER', 'PRE', 'TABLE', 'TR', 'TD', 'TH', 'FIGURE',
]);
const MARK = { B: 'b', STRONG: 'b', I: 'i', EM: 'i', U: 'u' };
// Dropped with everything inside them: never a part of what was written.
const SKIP = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'IMG', 'svg', 'SVG', 'IFRAME', 'OBJECT', 'VIDEO', 'AUDIO', 'HEAD', 'META']);

const isHref = (href) => /^(https?:\/\/|mailto:)/i.test(String(href ?? '').trim());

/** The inline content of a node, as a list of strings and inline nodes. */
function inline(node) {
  const out = [];
  for (const child of node.childNodes ?? []) {
    if (child.nodeType === TEXT) {
      // Non-breaking spaces become spaces; the editor makes them for runs of
      // spaces, and in an email they only hurt wrapping.
      const text = (child.textContent ?? '').replace(/ /g, ' ');
      if (text) out.push(text);
      continue;
    }
    if (child.nodeType !== ELEMENT || SKIP.has(child.nodeName)) continue;

    const tag = child.nodeName;
    if (tag === 'BR') out.push({ t: 'br' });
    else if (MARK[tag]) pushNode(out, MARK[tag], inline(child));
    else if (tag === 'A') {
      const href = child.getAttribute?.('href');
      if (isHref(href)) pushNode(out, 'a', inline(child), { href: href.trim() });
      else out.push(...inline(child));
    } else if (BLOCK.has(tag) || tag === 'LI') {
      // A block inside inline content — a pasted heading in a list item, say —
      // keeps its line, as a break, rather than running into its neighbour.
      if (out.length) out.push({ t: 'br' });
      out.push(...inline(child));
    } else if (tag === 'UL' || tag === 'OL') {
      out.push(...inline(child));
    } else {
      // SPAN, FONT and anything else: the text stays, the styling goes.
      out.push(...inline(child));
    }
  }
  return out;
}

function pushNode(out, t, c, extra = {}) {
  if (c.length) out.push({ t, ...extra, c });
}

function list(node) {
  const t = node.nodeName === 'OL' ? 'ol' : 'ul';
  const items = [];
  for (const child of node.childNodes ?? []) {
    if (child.nodeType !== ELEMENT) continue;
    if (child.nodeName === 'LI') {
      const c = [];
      let run = [];
      for (const part of child.childNodes ?? []) {
        if (part.nodeType === ELEMENT && (part.nodeName === 'UL' || part.nodeName === 'OL')) {
          c.push(...run.splice(0), list(part));
        } else {
          run.push(...inline({ childNodes: [part] }));
        }
      }
      c.push(...run);
      if (hasText(c)) items.push({ t: 'li', c });
    } else if (child.nodeName === 'UL' || child.nodeName === 'OL') {
      // Chrome nests a list directly in a list when indenting; keep it as
      // the last item's sub-list.
      const sub = list(child);
      if (items.length) items.at(-1).c.push(sub);
      else items.push({ t: 'li', c: [sub] });
    }
  }
  return { t, c: items };
}

function hasText(nodes) {
  return nodes.some((n) => (typeof n === 'string' ? n.trim() : n.t !== 'br' && hasText(n.c ?? [])));
}

/** The editor's root, as the tree. */
export function toBodyTree(root) {
  const blocks = [];
  let run = [];

  const flush = () => {
    // Trailing breaks are how an editor pads the end of a line; drop them.
    while (run.length && run.at(-1)?.t === 'br') run.pop();
    blocks.push({ t: 'p', c: run });
    run = [];
  };

  for (const child of root.childNodes ?? []) {
    if (child.nodeType === ELEMENT && (child.nodeName === 'UL' || child.nodeName === 'OL')) {
      if (run.length) flush();
      const l = list(child);
      if (l.c.length) blocks.push(l);
    } else if (child.nodeType === ELEMENT && BLOCK.has(child.nodeName)) {
      if (run.length) flush();
      // A block that holds a list (a pasted <div><ul>…) is opened up.
      const hasList = [...(child.childNodes ?? [])].some(
        (n) => n.nodeType === ELEMENT && (n.nodeName === 'UL' || n.nodeName === 'OL'),
      );
      if (hasList) {
        for (const b of toBodyTree(child)) blocks.push(b);
      } else {
        run = inline(child);
        flush();
      }
    } else {
      run.push(...inline({ childNodes: [child] }));
    }
  }
  if (run.length) flush();

  // Empty paragraphs are kept between text — that is a blank line somebody
  // typed — but not at the start or end.
  while (blocks.length && blocks[0].t === 'p' && !hasText(blocks[0].c)) blocks.shift();
  while (blocks.length && blocks.at(-1).t === 'p' && !hasText(blocks.at(-1).c)) blocks.pop();
  return blocks;
}

/** Whether the editor holds anything worth sending. */
export const isEmptyTree = (tree) => !hasText(tree);
