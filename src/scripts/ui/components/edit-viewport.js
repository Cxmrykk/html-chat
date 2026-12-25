import { $ } from '../dom.js';
import { state, currentChat } from '../../store/state.js';
import { GLOBAL_SETTINGS } from '../../core/settings-schema.js';
import { pickBoolean } from '../../core/values.js';
import { draftToLoaded } from '../../core/draft-offsets.js';
import { rowAt } from '../rows.js';
import { sourceBlocks } from '../markdown.js';
import { visibleOffsets, scrollTopAt } from '../text-layout.js';
import { buildSourceMap, rangeOnScreen, lineIn } from '../source-spans.js';
import { caretOnScreen } from '../source-caret.js';
import {
  fitPreview,
  releasePreview,
  isPreviewFitted,
  holdScrollAnchoring,
} from '../code-collapse.js';
import {
  openRegion,
  closeRegion,
  showDraft,
  shownDraft,
  draftTypeset,
} from './edit-draft.js';
import { syncEditSelection } from './edit-selection.js';

/**
 * Keeps the message being edited in step with the composer: what is typed is
 * rendered in place (`components/edit-draft.js`), an orange band marks the
 * part the composer has in view, and a cursor stands where the composer's is.
 *
 * The band follows the composer continuously: its edges are fractional
 * positions in the text, not whole blocks or lines. A collapsed code block
 * the composer shows is resized to the lines in view, never below its usual
 * collapsed height (`fitPreview`).
 *
 * How the transcript moves:
 *
 *   - typing: the band stays exactly where it is on screen, however much the
 *     message grows or shrinks around it;
 *   - changing the selection: the composer keeps showing the same text, if it
 *     is still selected, and the band stays where it is;
 *   - scrolling or resizing the composer: with Edit Scroll Sync on, the
 *     transcript glides to keep the band centred.
 *
 * It never works the other way: scrolling the transcript leaves the composer
 * alone, and stops a glide.
 *
 * The composer's own events are listened to here, since nothing in them is an
 * action. Every render that touches the edited row calls `syncEditViewport`,
 * which is idempotent.
 */

/** How quickly a glide closes in on its goal: most of the way in twice this. */
const GLIDE_MS = 60;
const SETTLED_PX = 0.5;
/** A scroll position further than this from the glide's own was set by someone else. */
const MOVED_PX = 2;
/** How close to the side of a code block the cursor may come before the code moves. */
const CARET_MARGIN_PX = 16;

/** Runs a change with an element held still on screen; see `connectEditViewport`. */
let still = (_find, change) => change();

let wired = false;
let band = null;
let caretMark = null;
let caretPlace = '';
let rowObserver = null;

/**
 * What is being shown:
 *
 *   { row, content, source, range, loaded, base, map, mapper, typed,
 *     shift, shifted }
 *
 * `typed` is what the composer held when last drawn (`{ text, visible,
 * caret }`). `shifted` is the code moved `shift` pixels aside to show the
 * cursor in a collapsed block.
 */
let model = null;

let frame = 0;
let queued = { follow: false, hold: false };
let lastScrollTop = 0;
let lastHeight = null;

/** `{ frame, at, time }` while the transcript is gliding. */
let glide = null;

/**
 * `keepStill(find, change)` runs `change` and scrolls so that the element
 * `find()` returns ends up where it was. The transcript's view provides it.
 */
export function connectEditViewport({ keepStill }) {
  still = keepStill;
}

function scrollSyncOn() {
  return pickBoolean(
    true,
    state.data.config.editScrollSync,
    GLOBAL_SETTINGS.editScrollSync.default,
  );
}

function px(value) {
  return Number.parseFloat(value) || 0;
}

/* ------------------------------------------------------------------ *
 * What is being edited
 * ------------------------------------------------------------------ */

/** The row and the selected range, or null when there is nothing to show. */
function findTarget(container) {
  const {
    view,
    editingMessageIndex: index,
    editingRange: range,
    editingSource: source,
    editingLoaded: loaded,
  } = state.session;
  if (view !== 'chat' || index === null || !range || loaded === null) return null;

  const message = currentChat()?.messages[index];
  if (!message || (message.content || '') !== source) return null;

  const row = rowAt(index, container);
  const content = row?.querySelector(':scope > .msg-content');
  return content ? { row, content, range, source, loaded } : null;
}

function isShowing(target) {
  return (
    Boolean(model) &&
    model.content === target.content &&
    model.range === target.range &&
    model.source === target.source
  );
}

/** The first element showing block `index` of the message. */
function blockElement(content, index) {
  return content.querySelector(`:scope > .md-block[data-block="${index}"]`);
}

function watchRow(row) {
  rowObserver?.disconnect();
  if (!row || typeof ResizeObserver === 'undefined') return;
  if (!rowObserver) rowObserver = new ResizeObserver(() => schedule());
  rowObserver.observe(row);
}

function remap() {
  const { text, parts } = shownDraft();
  model.map = buildSourceMap(parts, text);
  model.mapper = null;
}

function openModel(target) {
  const blocks = sourceBlocks(target.source);
  const base = blocks[target.range.start]?.start ?? 0;
  openRegion({
    content: target.content,
    range: target.range,
    blocks,
    text: target.loaded,
    base,
  });
  model = { ...target, base, map: null, mapper: null, typed: null, shift: 0, shifted: null };
  remap();
  watchRow(target.row);
}

/** Leave the message as it is saved: its own blocks, at their usual size. */
function dropModel() {
  if (!model) return;
  unshiftCode();
  for (const span of model.map.spans) {
    if (span.pre) releasePreview(span.pre);
  }
  closeRegion();
  watchRow(null);
  model = null;
}

function removeMarks() {
  band?.remove();
  band = null;
  caretMark?.remove();
  caretMark = null;
  caretPlace = '';
}

function clear() {
  stopGlide();
  if (model) {
    const { content, range } = model;
    if (content.isConnected) still(() => blockElement(content, range.start), dropModel);
    else dropModel();
  }
  removeMarks();
}

/** What the composer showed and where its cursor was, as offsets into the message. */
function remembered() {
  if (!model?.typed) return null;
  const { text, visible, caret } = model.typed;
  const toLoaded = draftToLoaded(model.loaded, text);
  return {
    from: model.base + toLoaded(visible.start),
    lead: visible.lead,
    caret: model.base + toLoaded(caret),
  };
}

/**
 * Show another selection, or the same one in a row that was rebuilt. The
 * composer was reloaded from its top for a new selection; if what it showed
 * before is still selected, it is scrolled back to it.
 */
function switchTo(target, input) {
  stopGlide();

  const reloaded = model?.range !== target.range;
  const memory = reloaded && model?.source === target.source ? remembered() : null;
  const base = sourceBlocks(target.source)[target.range.start]?.start ?? 0;
  const limit = base + target.loaded.length;
  const kept = Boolean(memory) && memory.from >= base && memory.from <= limit;

  const anchor =
    kept && band?.isConnected
      ? () => band
      : () => blockElement(target.content, target.range.start);

  still(anchor, () => {
    dropModel();
    openModel(target);

    if (reloaded) {
      const caret = kept ? Math.round(memory.caret - base) : 0;
      const at = Math.min(input.value.length, Math.max(0, caret));
      input.setSelectionRange(at, at);
      input.scrollTop = kept ? scrollTopAt(input, memory.from - base, memory.lead) : 0;
    }
    // Loading the text may scroll the composer: that is not the user scrolling.
    lastScrollTop = input.scrollTop;
    draw(input);
  });
}

/* ------------------------------------------------------------------ *
 * Drawing
 * ------------------------------------------------------------------ */

/** From an offset in the composer to one in the text shown, which may lag behind it. */
function toShown(draft, offset) {
  const { text } = shownDraft();
  if (model.mapper?.draft !== draft || model.mapper.text !== text) {
    model.mapper = { draft, text, map: draftToLoaded(text, draft) };
  }
  return model.mapper.map(offset);
}

/** Size every collapsed code block in view, and settle those that left it. */
function fitPreviews(from, to) {
  for (const span of model.map.spans) {
    if (!span.pre?.classList.contains('collapsed')) continue;
    const first = lineIn(span, from);
    const last = lineIn(span, to);
    if (last > first || isPreviewFitted(span.pre)) {
      fitPreview(span.pre, first, last, span.count);
    }
  }
}

function markIn(row, existing, className) {
  if (existing?.parentElement === row) return existing;
  existing?.remove();
  const mark = document.createElement('div');
  mark.className = className;
  mark.setAttribute('aria-hidden', 'true');
  row.appendChild(mark);
  return mark;
}

/** The whole region, for a draft with no text to be partly in view. */
function wholeRegion() {
  const { parts } = shownDraft();
  if (!parts.length) return null;
  return {
    top: parts[0].element.getBoundingClientRect().top,
    bottom: parts[parts.length - 1].element.getBoundingClientRect().bottom,
  };
}

function placeBand(edges) {
  if (!edges) {
    band?.remove();
    band = null;
    return;
  }
  const { row } = model;
  const origin = row.getBoundingClientRect().top + row.clientTop;
  band = markIn(row, band, 'edit-viewport');
  band.style.top = `${edges.top - origin}px`;
  band.style.height = `${edges.bottom - edges.top}px`;
}

function draw(input) {
  const draft = input.value;
  if (showDraft(draft)) {
    remap();
    syncEditSelection();
  }

  const visible = visibleOffsets(input);
  const caret =
    input.selectionDirection === 'backward' ? input.selectionStart : input.selectionEnd;
  model.typed = { text: draft, visible, caret };

  const from = toShown(draft, visible.start);
  const to = toShown(draft, visible.end);
  fitPreviews(from, to);
  placeBand(rangeOnScreen(model.map, from, to) || wholeRegion());
  placeCaret(input, toShown(draft, caret));
}

/* ------------------------------------------------------------------ *
 * The cursor
 * ------------------------------------------------------------------ */

function unshiftCode() {
  if (model?.shifted) {
    model.shifted.style.position = '';
    model.shifted.style.left = '';
    model.shifted = null;
  }
  if (model) model.shift = 0;
}

/** How far to the side something at `left` must move to be inside `pre`. */
function overshoot(pre, left) {
  const edge = pre.getBoundingClientRect().left + pre.clientLeft;
  const low = edge + px(getComputedStyle(pre).paddingLeft);
  const high = edge + pre.clientWidth - CARET_MARGIN_PX;
  if (left < low) return left - low;
  return left > high ? left - high : 0;
}

/**
 * Bring a cursor beyond the side of its code block into view, and return it
 * where it ends up. An expanded block scrolls. A collapsed one may not be
 * scrolled, so its code is moved aside, for as long as the cursor is in it.
 */
function revealCaret(caret) {
  const { pre } = caret;
  const code = pre.querySelector('code');

  if (!pre.classList.contains('collapsed') || !code) {
    unshiftCode();
    const before = pre.scrollLeft;
    const delta = overshoot(pre, caret.left);
    if (delta) pre.scrollLeft = before + delta;
    return { ...caret, left: caret.left - (pre.scrollLeft - before) };
  }

  const unmoved = caret.left - px(code.style.left);
  if (model.shifted !== code) {
    // The same block, rendered again, stays where it was.
    const carried = model.shifted && !model.shifted.isConnected ? model.shift : 0;
    unshiftCode();
    model.shifted = code;
    model.shift = carried;
  }
  model.shift = Math.max(0, model.shift + overshoot(pre, unmoved - model.shift));
  code.style.position = model.shift ? 'relative' : '';
  code.style.left = model.shift ? `${-model.shift}px` : '';
  return { ...caret, left: unmoved - model.shift };
}

function hideCaret() {
  caretMark?.remove();
  caretMark = null;
  caretPlace = '';
}

/** Draw the cursor as tall, thick, slanted and coloured as the text it is in. */
function placeCaret(input, offset) {
  if (document.activeElement !== input) {
    hideCaret();
    return;
  }

  const { text, parts } = shownDraft();
  let caret = caretOnScreen(model.map, text, offset, parts[0]?.element);
  if (caret?.pre) caret = revealCaret(caret);
  else unshiftCode();
  if (!caret) {
    hideCaret();
    return;
  }

  const { row } = model;
  const box = row.getBoundingClientRect();
  const style = getComputedStyle(caret.element);
  const width = Math.max(2, Math.round(px(style.fontSize) / 9));
  const left = caret.left - box.left - row.clientLeft - width / 2;
  const top = caret.top - box.top - row.clientTop;

  caretMark = markIn(row, caretMark, 'edit-caret');
  caretMark.style.left = `${left}px`;
  caretMark.style.top = `${top}px`;
  caretMark.style.width = `${width}px`;
  caretMark.style.height = `${caret.height}px`;
  caretMark.style.background = style.color;
  caretMark.style.transform = style.fontStyle === 'italic' ? 'skewX(-10deg)' : '';

  // Like any cursor, it stays lit while it moves.
  const place = `${Math.round(left)}:${Math.round(top)}:${offset}`;
  if (place !== caretPlace) {
    caretPlace = place;
    for (const animation of caretMark.getAnimations?.() || []) animation.currentTime = 0;
  }
}

/* ------------------------------------------------------------------ *
 * Updating
 * ------------------------------------------------------------------ */

function isBandAway(container) {
  if (!band) return false;
  const view = container.getBoundingClientRect();
  const box = band.getBoundingClientRect();
  return box.bottom <= view.top || box.top >= view.bottom;
}

function update({ follow = false, hold = false } = {}) {
  const container = $('#chat-container');
  const input = $('#chat-input');
  const target = container && input ? findTarget(container) : null;
  if (!target) {
    clear();
    return;
  }

  wire(container, input);
  if (!isShowing(target)) {
    switchTo(target, input);
    return;
  }

  // Text about to be rendered changes the message's height: hold the band too.
  if (hold || input.value !== shownDraft().text) {
    stopGlide();
    still(
      () => band,
      () => draw(input),
    );
    if (scrollSyncOn() && isBandAway(container)) startGlide(container, input);
    return;
  }

  const following = follow && scrollSyncOn();
  if (following) holdScrollAnchoring(container);
  draw(input);
  if (following) startGlide(container, input);
}

/** Update once in the next frame, however many events ask for it. */
function schedule({ follow = false, hold = false } = {}) {
  if (!model) return;
  queued = { follow: queued.follow || follow, hold: queued.hold || hold };
  if (frame) return;
  frame = requestAnimationFrame(() => {
    const options = queued;
    frame = 0;
    queued = { follow: false, hold: false };
    update(options);
  });
}

/* ------------------------------------------------------------------ *
 * Scrolling the transcript
 * ------------------------------------------------------------------ */

function reducedMotion() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

function stopGlide() {
  if (glide) cancelAnimationFrame(glide.frame);
  glide = null;
}

/**
 * Where the transcript should be scrolled: the band centred, or when it is
 * taller than the transcript, as far through it as the composer is through
 * its text.
 */
function glideGoal(container, input) {
  const box = band.getBoundingClientRect();
  const viewTop = container.getBoundingClientRect().top + container.clientTop;
  const spare = container.clientHeight - box.height;

  let share = 0.5;
  if (spare < 0) {
    const range = input.scrollHeight - input.clientHeight;
    share = range > 0 ? Math.min(1, Math.max(0, input.scrollTop / range)) : 0;
  }

  const goal = container.scrollTop + box.top - (viewTop + spare * share);
  const limit = Math.max(0, container.scrollHeight - container.clientHeight);
  return Math.min(limit, Math.max(0, goal));
}

function startGlide(container, input) {
  if (glide || !band) return;

  if (reducedMotion()) {
    container.scrollTop = glideGoal(container, input);
    return;
  }

  const step = (now) => {
    if (!glide) return;
    if (!band?.isConnected) {
      stopGlide();
      return;
    }

    holdScrollAnchoring(container);
    if (Math.abs(container.scrollTop - glide.at) > MOVED_PX) glide.at = container.scrollTop;

    // Worked out every frame: rows coming into view may change height.
    const goal = glideGoal(container, input);
    const elapsed = Math.max(0, now - glide.time);
    glide.time = now;
    glide.at += (goal - glide.at) * (1 - Math.exp(-elapsed / GLIDE_MS));

    if (Math.abs(goal - glide.at) < SETTLED_PX) {
      container.scrollTop = goal;
      glide = null;
      return;
    }
    container.scrollTop = glide.at;
    glide.frame = requestAnimationFrame(step);
  };

  glide = { at: container.scrollTop, time: performance.now(), frame: 0 };
  glide.frame = requestAnimationFrame(step);
}

/* ------------------------------------------------------------------ *
 * Listening to the composer
 * ------------------------------------------------------------------ */

function wire(container, input) {
  if (wired) return;
  wired = true;

  input.addEventListener(
    'scroll',
    () => {
      const moved = input.scrollTop !== lastScrollTop;
      lastScrollTop = input.scrollTop;
      schedule({ follow: moved });
    },
    { passive: true },
  );
  input.addEventListener('input', () => schedule({ hold: true }));

  // The cursor moving. Not every browser reports it as `selectionchange`.
  document.addEventListener('selectionchange', () => {
    if (document.activeElement === input) schedule();
  });
  for (const type of ['keyup', 'pointerup', 'focus', 'blur']) {
    input.addEventListener(type, () => schedule());
  }

  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => {
      const height = input.clientHeight;
      const resized = lastHeight !== null && height !== lastHeight;
      lastHeight = height;
      schedule({ follow: resized });
    }).observe(input);
  }

  // Toggle Wrap changes how the text is laid out without any event.
  new MutationObserver(() => schedule()).observe(input, {
    attributes: true,
    attributeFilter: ['style'],
  });

  // The user scrolling the transcript always wins over a glide.
  for (const type of ['wheel', 'touchstart', 'pointerdown']) {
    container.addEventListener(type, stopGlide, { passive: true });
  }
}

/** Bring everything in line with the edit in progress, or remove it. */
export function syncEditViewport() {
  update();
}

/** Math or code finished typesetting: show the draft that was waiting for it, if any. */
export function typesetEditDraft(entries) {
  if (draftTypeset(entries)) update({ hold: true });
}

