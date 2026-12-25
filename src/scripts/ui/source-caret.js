import { lastAtMost } from '../core/bisect.js';
import { codeGeometry } from './code-collapse.js';

/**
 * Where a cursor at some offset of a markdown source belongs in its rendered
 * text.
 *
 * Code is exact: a line and a column. Anywhere else the rendered text is
 * matched against the source, skipping what rendering removes (emphasis
 * marks, link targets, list markers). A formula counts as one character.
 *
 * A caret is `{ left, top, height, element, pre? }` in viewport coordinates.
 * `element` is what the text there is styled by, and `pre` the code block the
 * caret is in.
 */

/** Stands for a formula in the rendered text. */
const ATOM = '\uFFFC';
const FORMULA = /^(?:\$\$[\s\S]+?\$\$|\$(?:\\.|[^$\n\\])+?\$)/;
const ENTITY = /^&#?\w+;/;
const LIST_MARKER = /^\s*(?:[*+-]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/;
/** Characters that may be markup: skipped when the rendered text lacks them. */
const MARKUP = /[\s*_~`[\]!#>|\\+\-=<]/;
const SPACE = /\s/;

/** How much text is compared when looking for where the two line up again. */
const RESYNC_LENGTHS = [6, 4, 2, 1];
const RESYNC_WINDOW = 2000;

/** A caret's height where there is no text to take it from, in font sizes. */
const CARET_EM = 1.2;

function px(value) {
  return Number.parseFloat(value) || 0;
}

function fontSizeOf(element) {
  return px(getComputedStyle(element).fontSize) || 16;
}

/* ------------------------------------------------------------------ *
 * Rendered text
 * ------------------------------------------------------------------ */

function follows(node, other) {
  return Boolean(other.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING);
}

/**
 * The text under `root` as `{ text, nodes, starts }`: the nodes it comes from
 * and where each begins in it. Only what lies after `after` and before
 * `before` counts, when given.
 */
function renderedText(root, { after = null, before = null } = {}) {
  const nodes = [];
  const starts = [];
  let text = '';

  const add = (node, value) => {
    if (!value) return;
    if (after && !follows(node, after)) return;
    if (before && !follows(before, node)) return;
    nodes.push(node);
    starts.push(text.length);
    text += value;
  };

  const visit = (node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      add(node, node.data);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE || node === after || node === before) return;
    if (node.classList.contains('math-slot')) {
      add(node, ATOM);
      return;
    }
    for (const child of node.childNodes) visit(child);
  };

  visit(root);
  return { text, nodes, starts };
}

/** Where character `index` is: `{ rect, element }`, or null when it takes no space. */
function characterAt({ nodes, starts }, index) {
  const at = lastAtMost(starts, index);
  const node = nodes[at];
  if (!node) return null;
  if (node.nodeType === Node.ELEMENT_NODE) {
    return { rect: node.getBoundingClientRect(), element: node };
  }

  const offset = index - starts[at];
  if (offset >= node.data.length) return null;
  const range = document.createRange();
  range.setStart(node, offset);
  range.setEnd(node, offset + 1);
  const rects = range.getClientRects();
  const rect = rects[rects.length - 1];
  return rect?.height ? { rect, element: node.parentElement } : null;
}

/* ------------------------------------------------------------------ *
 * Lining the rendered text up with its source
 * ------------------------------------------------------------------ */

function sameCharacter(a, b) {
  return a === b || (SPACE.test(a) && SPACE.test(b));
}

/** The end of a link target opening at `at` (the `(`), or -1 if it never closes. */
function closingParen(source, at, end) {
  let depth = 0;
  for (let i = at; i < end; i++) {
    if (source[i] === '\\') i++;
    else if (source[i] === '(') depth++;
    else if (source[i] === ')' && --depth === 0) return i;
  }
  return -1;
}

/** Where rendered character `index` is in the source: `{ at, length }`, or null. */
function findCharacter(text, index, source, from, end) {
  const wanted = text[index];

  let at = from;
  while (at < end) {
    const char = source[at];
    if (sameCharacter(char, wanted)) {
      const length = char === '&' && source.startsWith('&amp;', at) ? 5 : 1;
      return { at, length };
    }
    if (char === '&') {
      const entity = ENTITY.exec(source.slice(at, at + 12));
      if (entity) return { at, length: entity[0].length };
    }
    if (char === ']' && source[at + 1] === '(') {
      const close = closingParen(source, at + 1, end);
      if (close !== -1) {
        at = close + 1;
        continue;
      }
    }
    if (!MARKUP.test(char)) break;
    at++;
  }

  // White space rendering put in, such as between two list items.
  if (SPACE.test(wanted)) return null;

  const [ahead] = text.slice(index, index + RESYNC_LENGTHS[0]).split(ATOM);
  const near = source.slice(from, Math.min(end, from + RESYNC_WINDOW));
  for (const length of RESYNC_LENGTHS) {
    if (length > ahead.length) continue;
    const found = near.indexOf(ahead.slice(0, length));
    if (found !== -1) return { at: from + found, length: 1 };
  }
  return null;
}

/**
 * The characters of `text` found in the source from `start` to `end`, as
 * parallel lists: their `indices`, their offsets (`at`) and their `lengths`.
 */
function align(text, source, start, end) {
  const indices = [];
  const at = [];
  const lengths = [];
  let from = start;

  for (let i = 0; i < text.length && from < end; i++) {
    let found;
    if (text[i] === ATOM) {
      const dollar = source.indexOf('$', from);
      if (dollar === -1 || dollar >= end) continue;
      const formula = FORMULA.exec(source.slice(dollar, end));
      found = { at: dollar, length: formula ? formula[0].length : 1 };
    } else {
      found = findCharacter(text, i, source, from, end);
    }
    if (!found) continue;
    indices.push(i);
    at.push(found.at);
    lengths.push(found.length);
    from = found.at + found.length;
  }
  return { indices, at, lengths };
}

/* ------------------------------------------------------------------ *
 * Carets
 * ------------------------------------------------------------------ */

/** A caret at the start of an element that has no text. */
function emptyCaret(element) {
  const inner = element.firstElementChild || element;
  const box = inner.getBoundingClientRect();
  return {
    left: box.left,
    top: box.top,
    height: fontSizeOf(inner) * CARET_EM,
    element: inner,
  };
}

function codeCaret(span, source, offset) {
  const { pre, count, lineStarts } = span;
  const at = lastAtMost(lineStarts, offset);
  const line = Math.min(count - 1, Math.max(0, at));
  const sourceLine = source.slice(lineStarts[line], lineStarts[line + 1]).replace(/\r?\n$/, '');

  const code = pre.querySelector('code') || pre;
  const rendered = renderedText(code);
  const lines = rendered.text.split('\n');
  const text = lines[line] ?? '';
  let start = 0;
  for (let i = 0; i < line; i++) start += (lines[i]?.length ?? 0) + 1;

  // Code inside a list item or a quote is indented in the source only.
  const indent = text ? Math.max(0, sourceLine.indexOf(text)) : sourceLine.length;
  const typed = at >= count ? Infinity : offset - lineStarts[line] - indent;
  const column = Math.min(text.length, Math.max(0, typed));

  const box = pre.getBoundingClientRect();
  const geometry = codeGeometry(pre, count);
  let element = code;
  let left =
    box.left +
    pre.clientLeft +
    px(getComputedStyle(pre).paddingLeft) -
    pre.scrollLeft +
    px(code.style.left);

  const beside = text ? characterAt(rendered, start + Math.max(0, column - 1)) : null;
  if (beside) {
    left = column > 0 ? beside.rect.right : beside.rect.left;
    element = beside.element;
  }

  const height = fontSizeOf(element) * CARET_EM;
  const top =
    geometry.top +
    geometry.insetTop +
    line * geometry.lineHeight -
    pre.scrollTop +
    (geometry.lineHeight - height) / 2;

  // Scrolled out of a collapsed preview.
  if (top + height <= box.top || top >= box.bottom) return null;
  return { left, top, height, element, pre };
}

/** The caret beside matched character `k`, or the nearest one that takes space. */
function besideCharacter(rendered, matched, k, share) {
  const here = characterAt(rendered, matched.indices[k]);
  if (here) {
    return { ...here, left: here.rect.left + (here.rect.right - here.rect.left) * share };
  }
  for (let i = k - 1; i >= 0; i--) {
    const earlier = characterAt(rendered, matched.indices[i]);
    if (earlier) return { ...earlier, left: earlier.rect.right };
  }
  for (let i = k + 1; i < matched.indices.length; i++) {
    const later = characterAt(rendered, matched.indices[i]);
    if (later) return { ...later, left: later.rect.left };
  }
  return null;
}

/** Null when the span shows no text of its own. */
function flowCaret(span, source, offset) {
  const rendered = renderedText(span.element, span);
  if (!rendered.text.trim()) return null;

  let start = span.start;
  if (span.element.tagName === 'LI' && !span.after) {
    start += LIST_MARKER.exec(source.slice(span.start, span.end))?.[0].length ?? 0;
  }
  const matched = align(rendered.text, source, start, span.end);
  if (!matched.at.length) return null;

  const at = Math.min(offset, span.end);
  const k = Math.max(0, lastAtMost(matched.at, at));
  const share = Math.min(1, Math.max(0, (at - matched.at[k]) / matched.lengths[k]));
  const beside = besideCharacter(rendered, matched, k, share);
  if (!beside) return null;

  // Spaces typed at the end of a line are not rendered: leave room for them.
  const beyond = source.slice(span.end, offset);
  const spaces = offset > span.end && !beyond.includes('\n') ? beyond.length : 0;
  const advance = fontSizeOf(beside.element) * 0.6;

  return {
    left: beside.left + spaces * advance,
    top: beside.rect.top,
    height: beside.rect.height,
    element: beside.element,
  };
}

/**
 * The caret for `offset` of `source`, laid out as `map` says
 * (`ui/source-spans.js`), or null when it cannot be seen. `fallback` is the
 * element to use when the source has no text at all.
 */
export function caretOnScreen(map, source, offset, fallback = null) {
  const { spans, starts } = map;
  if (!spans.length) return fallback ? emptyCaret(fallback) : null;

  const i = Math.max(0, lastAtMost(starts, offset));
  const span = spans[i];
  if (span.pre) return codeCaret(span, source, offset);

  const caret = flowCaret(span, source, Math.max(span.start, offset));
  if (caret) return caret;

  // The fence around a code block renders to nothing: use the code it is next to.
  const next = spans[i + 1];
  if (span.before && next?.pre === span.before) return codeCaret(next, source, next.start);
  const previous = spans[i - 1];
  if (span.after && previous?.pre === span.after) {
    return codeCaret(previous, source, previous.end);
  }
  return emptyCaret(span.element);
}

