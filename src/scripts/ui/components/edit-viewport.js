import { $ } from '../dom.js';
import { state, currentChat } from '../../store/state.js';
import { GLOBAL_SETTINGS } from '../../core/settings-schema.js';
import { pickBoolean } from '../../core/values.js';
import { draftToLoaded } from '../../core/draft-offsets.js';
import { rowAt } from '../rows.js';
import { sourceBlocks } from '../markdown.js';
import { visibleOffsets } from '../text-layout.js';
import { buildSourceMap, rangeOnScreen, lineIn } from '../source-spans.js';
import {
  fitPreview,
  releasePreview,
  isPreviewFitted,
  holdScrollAnchoring,
} from '../code-collapse.js';

/**
 * The orange band that shows, in the message being edited, which part of it
 * the composer has in view.
 *
 * The band follows the composer continuously: its edges are fractional
 * positions in the text, not whole blocks or lines. A collapsed code block
 * the composer shows is resized to the lines in view, never below its usual
 * collapsed height (`fitPreview`).
 *
 * With Edit Scroll Sync on, scrolling or resizing the composer also glides
 * the transcript to keep the band centred. It never works the other way:
 * scrolling the transcript leaves the composer alone, and stops a glide.
 * Picking a part to edit does not scroll the transcript either.
 *
 * The composer's own events are listened to here, since nothing in them is an
 * action: they only move the band. Every render that touches the edited row
 * calls `syncEditViewport`, which is idempotent.
 */

/** How quickly a glide closes in on its goal: most of the way in twice this. */
const GLIDE_MS = 60;
const SETTLED_PX = 0.5;
/** A scroll position further than this from the glide's own was set by someone else. */
const MOVED_PX = 2;

let wired = false;
let band = null;
let rowObserver = null;

/** What is being shown: `{ row, content, source, range, loaded, base, map }`. */
let model = null;

let frame = 0;
let followQueued = false;
let lastScrollTop = 0;
let lastHeight = null;

/** `{ frame, at, time }` while the transcript is gliding. */
let glide = null;

function scrollSyncOn() {
  return pickBoolean(
    true,
    state.data.config.editScrollSync,
    GLOBAL_SETTINGS.editScrollSync.default,
  );
}

/* ------------------------------------------------------------------ *
 * What is being edited
 * ------------------------------------------------------------------ */

/** The row and the selected range, or null when there is no band to show. */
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

function releasePreviews() {
  for (const span of model?.map.spans || []) {
    if (span.pre) releasePreview(span.pre);
  }
}

function watchRow(row) {
  rowObserver?.disconnect();
  if (!row || typeof ResizeObserver === 'undefined') return;
  if (!rowObserver) rowObserver = new ResizeObserver(() => schedule());
  rowObserver.observe(row);
}

function clear() {
  stopGlide();
  band?.remove();
  band = null;
  if (!model) return;
  releasePreviews();
  watchRow(null);
  model = null;
}

/** Keep the model while it still describes `target`, otherwise build it again. */
function useModel(target, input) {
  if (
    model &&
    model.content === target.content &&
    model.range === target.range &&
    model.source === target.source
  ) {
    return;
  }

  stopGlide();
  releasePreviews();
  const blocks = sourceBlocks(target.source);
  model = {
    ...target,
    base: blocks[target.range.start]?.start ?? 0,
    map: buildSourceMap(target.content, target.source, blocks, target.range),
    draft: null,
    toLoaded: null,
  };
  // Loading the text may scroll the composer: that is not the user scrolling.
  lastScrollTop = input.scrollTop;
  watchRow(target.row);
}

/** The part of the message's source the composer shows. */
function sourceInView(input) {
  const visible = visibleOffsets(input);
  const draft = input.value;
  if (model.draft !== draft) {
    model.draft = draft;
    model.toLoaded = draftToLoaded(model.loaded, draft);
  }
  return {
    from: model.base + model.toLoaded(visible.start),
    to: model.base + model.toLoaded(visible.end),
  };
}

/* ------------------------------------------------------------------ *
 * Drawing
 * ------------------------------------------------------------------ */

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

function placeBand({ top, bottom }) {
  const { row } = model;
  const origin = row.getBoundingClientRect().top + row.clientTop;

  if (band?.parentElement !== row) {
    band?.remove();
    band = document.createElement('div');
    band.className = 'edit-viewport';
    band.setAttribute('aria-hidden', 'true');
    row.appendChild(band);
  }
  band.style.top = `${top - origin}px`;
  band.style.height = `${bottom - top}px`;
}

function update({ follow = false } = {}) {
  const container = $('#chat-container');
  const input = $('#chat-input');
  const target = container && input ? findTarget(container) : null;
  if (!target) {
    clear();
    return;
  }

  wire(container, input);
  useModel(target, input);

  // A message with no text has nothing to show a part of.
  if (!model.map.spans.length) {
    band?.remove();
    band = null;
    return;
  }

  const following = follow && scrollSyncOn();
  if (following) holdScrollAnchoring(container);

  const { from, to } = sourceInView(input);
  fitPreviews(from, to);
  placeBand(rangeOnScreen(model.map, from, to));

  if (following) startGlide(container, input);
}

/** Update once in the next frame, however many events ask for it. */
function schedule({ follow = false } = {}) {
  if (!model) return;
  followQueued = followQueued || follow;
  if (frame) return;
  frame = requestAnimationFrame(() => {
    const queued = followQueued;
    frame = 0;
    followQueued = false;
    update({ follow: queued });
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
  if (glide) return;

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
  input.addEventListener('input', () => schedule());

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

/** Bring the band in line with the edit in progress, or remove it. */
export function syncEditViewport() {
  update();
}

