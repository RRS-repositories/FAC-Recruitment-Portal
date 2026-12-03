import test from 'node:test';
import assert from 'node:assert/strict';
import { isEmptyTree, toBodyTree } from './bodyTree.js';

/**
 * What the compose box sends for what a browser's editor holds. Built from
 * stand-in nodes, so it runs without a browser — the shapes are the ones
 * Chrome's contenteditable actually produces.
 */

const txt = (textContent) => ({ nodeType: 3, nodeName: '#text', textContent });
const el = (nodeName, children = [], attrs = {}) => ({
  nodeType: 1,
  nodeName,
  childNodes: children.map((c) => (typeof c === 'string' ? txt(c) : c)),
  getAttribute: (k) => attrs[k] ?? null,
});
const root = (...children) => el('DIV', children);

test('Chrome’s lines — a bare first line, then a <div> each — become paragraphs', () => {
  const tree = toBodyTree(root('Hi Thandi,', el('DIV', [el('BR')]), el('DIV', ['Welcome aboard.'])));
  assert.deepEqual(tree, [
    { t: 'p', c: ['Hi Thandi,'] },
    { t: 'p', c: [] },
    { t: 'p', c: ['Welcome aboard.'] },
  ]);
});

test('bold, italic and underline survive, under the names the server knows', () => {
  const tree = toBodyTree(root(el('DIV', [el('STRONG', ['a']), el('EM', ['b']), el('U', ['c']), el('B', ['d'])])));
  assert.deepEqual(tree, [{ t: 'p', c: [{ t: 'b', c: ['a'] }, { t: 'i', c: ['b'] }, { t: 'u', c: ['c'] }, { t: 'b', c: ['d'] }] }]);
});

test('lists, including one indented inside another', () => {
  const tree = toBodyTree(
    root(el('UL', [el('LI', ['one']), el('LI', ['two', el('OL', [el('LI', ['two-a'])])]), el('LI', [el('BR')])])),
  );
  assert.deepEqual(tree, [
    {
      t: 'ul',
      c: [
        { t: 'li', c: ['one'] },
        { t: 'li', c: ['two', { t: 'ol', c: [{ t: 'li', c: ['two-a'] }] }] },
      ],
    },
  ]);
});

test('a web link is kept; a script link keeps only its words', () => {
  const tree = toBodyTree(
    root(el('DIV', [
      el('A', ['form'], { href: 'https://example.com/f' }),
      ' and ',
      el('A', ['this'], { href: 'javascript:alert(1)' }),
    ])),
  );
  assert.deepEqual(tree, [{ t: 'p', c: [{ t: 'a', href: 'https://example.com/f', c: ['form'] }, ' and ', 'this'] }]);
});

test('styling and things nobody typed are dropped; the words stay', () => {
  const tree = toBodyTree(
    root(el('DIV', [el('SPAN', [el('FONT', ['styled'])]), el('IMG'), el('SCRIPT', ['alert(1)']), ' end'])),
  );
  assert.deepEqual(tree, [{ t: 'p', c: ['styled', ' end'] }]);
});

test('blank lines at the start and end are not sent; empty means empty', () => {
  assert.deepEqual(toBodyTree(root(el('DIV', [el('BR')]), el('DIV', ['x']), el('DIV', [el('BR')]))), [{ t: 'p', c: ['x'] }]);
  assert.equal(isEmptyTree(toBodyTree(root(el('DIV', [el('BR')]), '   '))), true);
  assert.equal(isEmptyTree(toBodyTree(root('x'))), false);
});
