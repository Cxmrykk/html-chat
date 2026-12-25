import { lastAtMost } from '../core/bisect.js';

/**
 * Which part of a textarea's text is in view, as fractional character
 * offsets, and how far to scroll it to bring an offset to its top.
 *
 * A textarea does not say where its lines are, so its text is laid out again
 * in a hidden mirror with the same font and width: one element per line of
 * the source, however many rows it wraps onto. The mirror is only touched
 * when the text or its look changes, and then only for the lines that
 * changed, so scrolling reads nothing but cached positions.
 */

const COPIED_STYLES = [
  'fontFamily',
  'fontSize',
  'fontStyle',
  'fontWeight',
  'fontStretch',
  'fontVariantLigatures',
  'letterSpacing',
  'wordSpacing',
  'lineHeight',
  'textIndent',
  'textTransform',
  'tabSize',
  'whiteSpace',
  'wordBreak',
  'overflowWrap',
  'direction',
];

let mirror = null;
let look = '';
let text = null;
let lines = [];
let nodes = [];
/** Where each line starts in the text. */
let starts = [];
/** Where each line starts in pixels, and the end of the last one. */
let tops = [];

function px(value) {
  return Number.parseFloat(value) || 0;
}

function ensureMirror() {
  if (mirror?.isConnected) return;

  const box = document.createElement('div');
  box.setAttribute('aria-hidden', 'true');
  box.style.cssText =
    'position:fixed;top:0;left:0;width:0;height:0;overflow:hidden;visibility:hidden;pointer-events:none;contain:strict';
  mirror = document.createElement('div');
  mirror.style.cssText = 'position:absolute;top:0;left:0;margin:0;padding:0;border:0';
  box.appendChild(mirror);
  document.body.appendChild(box);

  look = '';
  text = null;
  lines = [];
  nodes = [];
}

/** Match the textarea's look. Returns whether anything changed. */
function syncLook(style, width) {
  const next = [...COPIED_STYLES.map((name) => style[name]), width].join('|');
  if (next === look) return false;
  look = next;
  for (const name of COPIED_STYLES) mirror.style[name] = style[name];
  mirror.style.width = `${width}px`;
  return true;
}

/** Match the textarea's text, replacing only the lines that differ. */
function syncText(value) {
  if (value === text) return false;
  text = value;

  const next = value.split('\n');
  const shortest = Math.min(lines.length, next.length);
  let head = 0;
  while (head < shortest && lines[head] === next[head]) head++;
  let tail = 0;
  while (
    tail < shortest - head &&
    lines[lines.length - 1 - tail] === next[next.length - 1 - tail]
  ) {
    tail++;
  }

  const following = nodes.slice(nodes.length - tail);
  for (const node of nodes.slice(head, nodes.length - tail)) node.remove();

  const fragment = document.createDocumentFragment();
  const fresh = next.slice(head, next.length - tail).map((line) => {
    const node = document.createElement('div');
    // The line break keeps an empty line one row tall, and adds no row itself.
    node.textContent = `${line}\n`;
    fragment.appendChild(node);
    return node;
  });
  mirror.insertBefore(fragment, following[0] || null);

  nodes = [...nodes.slice(0, head), ...fresh, ...following];
  lines = next;
  return true;
}

function measure() {
  const box = mirror.getBoundingClientRect();
  tops = nodes.map((node) => node.getBoundingClientRect().top - box.top);
  tops.push(box.height);

  starts = [];
  let at = 0;
  for (const line of lines) {
    starts.push(at);
    at += line.length + 1;
  }
}

/** Bring the mirror in line with `input`. Returns the input's top padding. */
function layOut(input) {
  ensureMirror();
  const style = getComputedStyle(input);
  const width = Math.max(
    0,
    input.clientWidth - px(style.paddingLeft) - px(style.paddingRight),
  );
  const relooked = syncLook(style, width);
  const retyped = syncText(input.value);
  if (relooked || retyped) measure();
  return px(style.paddingTop);
}

/** The characters of a line, its line break included. */
function lengthOf(line) {
  return lines[line].length + (line < lines.length - 1 ? 1 : 0);
}

/** The offset of the character at `y` pixels into the text. */
function offsetAt(y) {
  const last = lines.length - 1;
  if (y <= 0) return 0;
  if (y >= tops[last + 1]) return text.length;

  const line = Math.min(last, Math.max(0, lastAtMost(tops, y)));
  const height = tops[line + 1] - tops[line];
  return starts[line] + (height > 0 ? (lengthOf(line) * (y - tops[line])) / height : 0);
}

/** The reverse of `offsetAt`. */
function yOf(offset) {
  if (offset <= 0) return 0;
  if (offset >= text.length) return tops[lines.length];

  const line = Math.max(0, lastAtMost(starts, offset));
  const length = lengthOf(line);
  const height = tops[line + 1] - tops[line];
  return tops[line] + (length > 0 ? (height * (offset - starts[line])) / length : 0);
}

/**
 * The part of `input`'s text that is scrolled into view: `{ start, end,
 * lead }`. `lead` is how much padding shows above the text, as a negative
 * number of pixels.
 */
export function visibleOffsets(input) {
  const top = input.scrollTop - layOut(input);
  return {
    start: offsetAt(top),
    end: offsetAt(top + input.clientHeight),
    lead: Math.min(0, top),
  };
}

/** The scroll position at which `visibleOffsets` gives `start` and `lead`. */
export function scrollTopAt(input, start, lead = 0) {
  const padding = layOut(input);
  return Math.max(0, yOf(start) + lead + padding);
}

