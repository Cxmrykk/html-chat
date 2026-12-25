import { lastAtMost } from '../core/bisect.js';
import { codeGeometry } from './code-collapse.js';

/**
 * Where a markdown source sits on screen, for any fractional offset.
 *
 * Its rendered blocks are cut into spans, each a run of the source and the
 * stretch of the page it was rendered to:
 *
 *   - code: `{ start, end, pre, count, lineStarts }`, exact to the line;
 *   - flow: `{ start, end, from, to, element, after, before }`, spread evenly
 *     between two edges (`{ element, side }`). `element` holds its text: all
 *     of it, or what lies after and before the code blocks named.
 *
 * List items and table rows get spans of their own, so a long list or table
 * stays accurate throughout. Offsets between two spans fall between them on
 * screen. The spans hold elements rather than positions: everything is
 * measured when asked for, so a change of layout never makes them stale.
 */

const FENCE = /```|~~~/;

/** A line without the indentation and quote marks that rendering removes. */
function cleanLine(line) {
  return line.replace(/^[\s>]+/, '').trimEnd();
}

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

function indexLines(source) {
  const lines = source.split('\n');
  const starts = [];
  let at = 0;
  for (const line of lines) {
    starts.push(at);
    at += line.length + 1;
  }
  return { lines, starts };
}

function trimmedEnd(source, start, end) {
  let at = Math.min(end, source.length);
  while (at > start && /\s/.test(source[at - 1])) at--;
  return at;
}

/* ------------------------------------------------------------------ *
 * Building
 * ------------------------------------------------------------------ */

/**
 * The source lines a code block was rendered from, looked for between lines
 * `first` and `last`: `{ line, count }`, or null. A match right after a fence
 * is preferred to one anywhere else.
 */
function findCode(pre, lines, first, last) {
  const text = (pre.textContent || '').replace(/\n$/, '');
  if (!text.trim()) return null;
  const wanted = text.split('\n').map(cleanLine);

  for (const fenced of [true, false]) {
    for (let line = first; line + wanted.length - 1 <= last; line++) {
      if (fenced && !(line > 0 && FENCE.test(lines[line - 1]))) continue;
      if (wanted.every((value, i) => cleanLine(lines[line + i]) === value)) {
        return { line, count: wanted.length };
      }
    }
  }
  return null;
}

function createBuilder(source) {
  const { lines, starts } = indexLines(source);
  const spans = [];
  /** The first line no code block has claimed yet. */
  let unclaimed = 0;

  /** Text of `element`, after one code block in it and before another, if named. */
  const addFlow = (start, end, element, after = null, before = null) => {
    if (end <= start) return;
    spans.push({
      start,
      end,
      element,
      after,
      before,
      from: after ? { element: after, side: 'bottom' } : { element, side: 'top' },
      to: before ? { element: before, side: 'top' } : { element, side: 'bottom' },
    });
  };

  const addCode = (pre, { line, count }, limit) => {
    const lineStarts = starts.slice(line, line + count);
    const lastStart = lineStarts[count - 1];
    const next = starts[line + count] ?? source.length;
    const end = Math.max(lastStart, Math.min(next, limit));
    lineStarts.push(end);
    spans.push({ start: lineStarts[0], end, pre, count, lineStarts });
    unclaimed = line + count;
    return end;
  };

  /** One element and the source it shows, split around the code inside it. */
  const addElement = (element, start, end) => {
    if (end <= start) return;
    let at = start;
    let after = null;

    for (const pre of element.querySelectorAll('pre')) {
      const first = Math.max(unclaimed, lastAtMost(starts, at));
      const found = findCode(pre, lines, first, lastAtMost(starts, end - 1));
      if (!found) continue;
      addFlow(at, starts[found.line], element, after, pre);
      at = addCode(pre, found, end);
      after = pre;
    }

    addFlow(at, end, element, after);
  };

  const addList = (element, part, end) => {
    const list = element.firstElementChild;
    const items = [...(list?.children || [])].filter((child) => child.tagName === 'LI');
    const tokens = part.token.items || [];
    if (!items.length || items.length !== tokens.length) return false;

    let at = part.start;
    tokens.forEach((item, i) => {
      const stop = i === tokens.length - 1 ? end : Math.min(end, at + item.raw.length);
      addElement(items[i], at, trimmedEnd(source, at, stop));
      at = stop;
    });
    return true;
  };

  const addTable = (element, part, end) => {
    const rows = [...element.querySelectorAll('tr')];
    const first = lastAtMost(starts, part.start);
    const last = lastAtMost(starts, Math.max(part.start, end - 1));
    // The header, the line of dashes under it, then one line per row.
    if (!rows.length || last - first !== rows.length) return false;

    rows.forEach((row, i) => {
      const line = i === 0 ? first : first + i + 1;
      addFlow(starts[line], starts[line] + lines[line].length, row);
    });
    return true;
  };

  return {
    addPart(part) {
      const { element } = part;
      const end = trimmedEnd(source, part.start, part.end);
      const type = part.token?.type;
      if (type === 'list' && addList(element, part, end)) return;
      if (type === 'table' && addTable(element, part, end)) return;
      addElement(element, part.start, end);
    },
    finish() {
      return { spans, starts: spans.map((span) => span.start) };
    },
  };
}

/**
 * The spans of `source`, rendered as `parts`: one per top-level block, in
 * order, each `{ element, start, end, token }`.
 */
export function buildSourceMap(parts, source) {
  const builder = createBuilder(source);
  for (const part of parts) builder.addPart(part);
  return builder.finish();
}

/* ------------------------------------------------------------------ *
 * Reading
 * ------------------------------------------------------------------ */

/** The line of a code span at `offset`, as a float from 0 to its line count. */
export function lineIn(span, offset) {
  const at = clamp(offset, span.start, span.end);
  const line = lastAtMost(span.lineStarts, at);
  if (line >= span.count) return span.count;
  const length = span.lineStarts[line + 1] - span.lineStarts[line];
  return line + (length > 0 ? (at - span.lineStarts[line]) / length : 0);
}

function edgeY({ element, side }) {
  return element.getBoundingClientRect()[side];
}

function topOf(span) {
  return span.pre ? span.pre.getBoundingClientRect().top : edgeY(span.from);
}

function bottomOf(span) {
  return span.pre ? span.pre.getBoundingClientRect().bottom : edgeY(span.to);
}

function between(a, b, share) {
  return a + (b - a) * share;
}

/**
 * Where a line of a code block is. The block's padding belongs to its first
 * and last lines, so nothing jumps on the way in or out. In a collapsed block
 * the visible part also takes in the padding around it, the more so the
 * closer it comes to filling the preview: once it does, it covers it all.
 */
function codeY(span, offset, side, view) {
  const { pre, count } = span;
  const geometry = codeGeometry(pre, count);
  const line = lineIn(span, offset);

  let y =
    line * geometry.lineHeight +
    geometry.insetTop * Math.min(1, line) +
    geometry.insetBottom * Math.max(0, line - (count - 1)) -
    pre.scrollTop;

  if (geometry.collapsed) {
    const shown = (lineIn(span, view.to) - lineIn(span, view.from)) * geometry.lineHeight;
    const share = geometry.restInner > 0 ? Math.min(1, shown / geometry.restInner) : 1;
    y += side < 0 ? -share * geometry.insetTop : share * geometry.insetBottom;
  }

  return geometry.top + clamp(y, 0, geometry.height);
}

function yAt({ spans, starts }, offset, side, view) {
  const i = lastAtMost(starts, offset);
  if (i < 0) return topOf(spans[0]);

  const span = spans[i];
  if (offset <= span.end) {
    if (span.pre) return codeY(span, offset, side, view);
    const share = (offset - span.start) / (span.end - span.start);
    return between(edgeY(span.from), edgeY(span.to), share);
  }

  const bottom = bottomOf(span);
  const next = spans[i + 1];
  if (!next) return bottom;
  return between(bottom, topOf(next), (offset - span.end) / (next.start - span.end));
}

/** Where the source from `from` to `to` is on screen: `{ top, bottom }`, or null. */
export function rangeOnScreen(map, from, to) {
  if (!map.spans.length) return null;
  const view = { from, to };
  const top = yAt(map, from, -1, view);
  const bottom = yAt(map, to, 1, view);
  return { top, bottom: Math.max(top, bottom) };
}

