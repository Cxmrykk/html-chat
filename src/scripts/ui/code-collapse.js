import { ICON_CHEVRON_DOWN } from './icons.js';

/**
 * Collapsible code blocks: marking long ones, their fade overlay, and opening
 * or closing them without the code jumping on screen.
 *
 * A collapsed block is a scroll container of its own, `--preview-lines` tall,
 * but the user cannot scroll it: it shows no scrollbars, a wheel or touch
 * over it scrolls the transcript instead, and anything else that scrolls it
 * (dragging a text selection, say) is put back at once (`holdPreviewScroll`).
 * Only opening and closing it decide which lines the preview shows; where
 * they left it is kept on the block (`data-preview-top`, `-left`).
 *
 * The one exception is an edit: while the composer shows part of a collapsed
 * block, the preview is fitted to those lines (`fitPreview`), and goes back to
 * how it was afterwards (`releasePreview`).
 *
 * Its "origin" is where the top of its code sits on screen: the block's top
 * minus how far it is scrolled.
 *
 * Expanding keeps the origin still, by scrolling the transcript by however
 * far the preview was scrolled, so the lines it showed do not move. That
 * scroll is kept on the block (`data-opened-at`): it is "where it was opened".
 *
 * Collapsing first works out where the preview should land:
 *
 *   1. A click inside the window the preview had when it was opened puts it
 *      back exactly there. Expanding and collapsing without moving the page
 *      is a pixel-perfect round trip.
 *   2. A click anywhere else centres the preview on the click, kept inside
 *      the visible area where it fits, showing the lines that were under it:
 *      the clicked line stays under the cursor.
 *
 * If the transcript can scroll far enough to put it there, it goes there.
 * If not (a block near the start or end of the chat), the click no longer
 * decides anything: the preview stops at that end of the conversation, and
 * scrolls itself so the code's origin stays still, showing the lines that
 * were already at that spot on screen. Nothing inside it jumps.
 *
 * The browser's own scroll anchoring is held off for the frames around a
 * toggle, so it cannot add a correction of its own on top of this one.
 *
 * The fade over a collapsed block cannot live inside it, or it would scroll
 * away with the code, so each collapsible `<pre>` is wrapped in a frame that
 * holds the overlay beside it. The overlay is pinned to the preview's bottom
 * edge, and fades out once the last line is in view.
 *
 * Setting blocks up never measures anything: `setupCollapsibleCode` hands back
 * the blocks whose overlay needs placing, and `syncCodeOverlays` measures all
 * of them before writing to any, so a page of blocks costs one layout, not
 * one per block.
 */

const FRAME_CLASS = 'code-collapse-frame';
const OVERLAY_CLASS = 'code-collapse-overlay';
/** A collapsed block sized to the lines being edited. */
const FITTED_CLASS = 'fitted';

/** Measurements disagree by fractions of a pixel; this much past a limit still fits. */
const FIT_TOLERANCE_PX = 0.5;

/** Toggles whose frames are still settling; anchoring returns when none are. */
let anchoringHolds = 0;

function frameOf(pre) {
  const parent = pre.parentElement;
  return parent?.classList.contains(FRAME_CLASS) ? parent : null;
}

function overlayOf(pre) {
  const next = pre.nextElementSibling;
  return next?.classList.contains(OVERLAY_CLASS) ? next : null;
}

/** Put `pre` in a frame with an overlay, once. Resolves with the overlay. */
function wrap(pre) {
  let frame = frameOf(pre);
  if (!frame) {
    frame = document.createElement('div');
    frame.className = FRAME_CLASS;
    pre.replaceWith(frame);
    frame.appendChild(pre);
  }

  let overlay = overlayOf(pre);
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.className = OVERLAY_CLASS;
    overlay.setAttribute('aria-hidden', 'true');
    frame.appendChild(overlay);
  }
  return overlay;
}

/** Forget where the preview was left. */
function unpinPreview(pre) {
  delete pre.dataset.previewTop;
  delete pre.dataset.previewLeft;
}

/** Remember where the preview shows its code: the only place it may be scrolled to. */
function pinPreview(pre, top = pre.scrollTop, left = pre.scrollLeft) {
  pre.dataset.previewTop = String(top);
  pre.dataset.previewLeft = String(left);
}

/** A block no longer long enough to collapse: back to a plain `<pre>`. */
function unwrap(pre) {
  const frame = frameOf(pre);
  if (frame) frame.replaceWith(pre);
  pre.classList.remove('collapsible-code', 'collapsed');
  pre.removeAttribute('data-collapsible');
  delete pre.dataset.openedAt;
  unpinPreview(pre);
  pre.style.removeProperty('--preview-lines');
}

/** Whether `text`, without its trailing whitespace, has more than `threshold` lines. */
function longerThan(text, threshold) {
  let end = text.length;
  while (end > 0 && /\s/.test(text[end - 1])) end--;
  let lines = 1;
  for (let at = text.indexOf('\n'); at !== -1 && at < end; at = text.indexOf('\n', at + 1)) {
    if (++lines > threshold) return true;
  }
  return lines > threshold;
}

function setStyle(element, property, value) {
  if (element.style[property] !== value) element.style[property] = value;
}

/**
 * Bring the overlays of `pres` up to date: pinned inside each block's borders,
 * and faded out once the preview shows its last line. Every block is measured
 * first, then every overlay written.
 */
export function syncCodeOverlays(pres) {
  const plans = [];
  for (const pre of pres || []) {
    const overlay = overlayOf(pre);
    if (!overlay) continue;
    if (!pre.classList.contains('collapsed')) {
      plans.push({ overlay, atEnd: false });
      continue;
    }
    plans.push({
      overlay,
      atEnd: pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 1,
      left: pre.clientLeft,
      // Border (and any scrollbar) on the right and at the bottom.
      right: Math.max(0, pre.offsetWidth - pre.clientWidth - pre.clientLeft),
      bottom: Math.max(0, pre.offsetHeight - pre.clientHeight - pre.clientTop),
    });
  }

  for (const plan of plans) {
    if (plan.overlay.classList.contains('at-end') !== plan.atEnd) {
      plan.overlay.classList.toggle('at-end', plan.atEnd);
    }
    if (plan.left === undefined) continue;
    setStyle(plan.overlay, 'left', `${plan.left}px`);
    setStyle(plan.overlay, 'right', `${plan.right}px`);
    setStyle(plan.overlay, 'bottom', `${plan.bottom}px`);
  }
}

/** One block's overlay; see `syncCodeOverlays`. */
export function syncCodeOverlay(pre) {
  syncCodeOverlays([pre]);
}

/**
 * Put a collapsed preview back where opening and closing left it, if
 * anything else scrolled it. Called on every scroll of a collapsible block.
 */
export function holdPreviewScroll(pre) {
  if (!pre?.classList.contains('collapsed')) return;
  const top = Number(pre.dataset.previewTop) || 0;
  const left = Number(pre.dataset.previewLeft) || 0;
  if (Math.abs(pre.scrollTop - top) >= 1) pre.scrollTop = top;
  if (Math.abs(pre.scrollLeft - left) >= 1) pre.scrollLeft = left;
}

/**
 * Mark every code block inside `element` longer than `threshold` lines as
 * collapsible. A block seen for the first time starts collapsed when
 * `autoCollapse` is on; one already marked keeps whatever the user made it,
 * until its node is recreated. Returns the blocks whose overlay needs placing
 * (`syncCodeOverlays`): nothing is measured here.
 */
export function setupCollapsibleCode(element, { autoCollapse, threshold, previewLines, showHint }) {
  const pending = [];
  for (const pre of element.querySelectorAll('pre')) {
    if (!longerThan(pre.textContent || '', threshold)) {
      if (pre.hasAttribute('data-collapsible') || frameOf(pre)) unwrap(pre);
      continue;
    }

    if (!pre.classList.contains('collapsible-code')) pre.classList.add('collapsible-code');
    const lines = String(previewLines);
    if (pre.style.getPropertyValue('--preview-lines') !== lines) {
      pre.style.setProperty('--preview-lines', lines);
    }
    if (!pre.hasAttribute('data-collapsible')) {
      pre.setAttribute('data-collapsible', 'true');
      if (autoCollapse) pre.classList.add('collapsed');
    }

    const overlay = wrap(pre);
    if (showHint && !overlay.firstChild) overlay.innerHTML = ICON_CHEVRON_DOWN;
    else if (!showHint && overlay.firstChild) overlay.innerHTML = '';

    pending.push(pre);
  }
  return pending;
}

/* ------------------------------------------------------------------ *
 * Fitting a preview to the lines being edited
 * ------------------------------------------------------------------ */

function paddingOf(pre) {
  const style = getComputedStyle(pre);
  return {
    top: Number.parseFloat(style.paddingTop) || 0,
    bottom: Number.parseFloat(style.paddingBottom) || 0,
  };
}

function lineHeightOf(pre, padding, lineCount) {
  return Math.max(0, pre.scrollHeight - padding.top - padding.bottom) / Math.max(1, lineCount);
}

/**
 * Where the lines of a block are: its `top` on screen and its `height`, the
 * height of a line, and what lies above the first line and below the last
 * (`insetTop`, `insetBottom`: border, padding, any scrollbar). `restInner` is
 * the height a collapsed preview usually has for its lines.
 */
export function codeGeometry(pre, lineCount) {
  const box = pre.getBoundingClientRect();
  const padding = paddingOf(pre);
  const lineHeight = lineHeightOf(pre, padding, lineCount);
  const insetTop = pre.clientTop + padding.top;
  const collapsed = pre.classList.contains('collapsed');
  const rest = Number(pre.dataset.restHeight ?? pre.clientHeight);

  return {
    top: box.top,
    height: box.height,
    lineHeight,
    insetTop,
    insetBottom: collapsed
      ? pre.clientTop + padding.bottom
      : Math.max(0, box.height - insetTop - lineHeight * lineCount),
    collapsed,
    restInner: Math.max(0, rest - padding.top - padding.bottom),
  };
}

/** Whether a preview is fitted right now. */
export function isPreviewFitted(pre) {
  return pre.classList.contains(FITTED_CLASS);
}

/**
 * Size a collapsed preview to lines `from` to `to` (floats) of its
 * `lineCount`, and scroll it to show them. It is never shorter than its usual
 * height, and never taller than its code. With fewer lines than fill it,
 * they are centred, as far as the ends of the code allow.
 */
export function fitPreview(pre, from, to, lineCount) {
  if (!pre.classList.contains('collapsed')) return;

  if (!isPreviewFitted(pre)) {
    pre.dataset.restHeight = String(pre.clientHeight);
    pre.dataset.restTop = String(pre.scrollTop);
    pre.classList.add(FITTED_CLASS);
  }

  const padding = paddingOf(pre);
  const around = padding.top + padding.bottom;
  const lineHeight = lineHeightOf(pre, padding, lineCount);
  const full = lineHeight * lineCount + around;
  const rest = Math.min(full, Number(pre.dataset.restHeight) || 0);
  const wanted = (to - from) * lineHeight + around;
  const height = Math.min(full, Math.max(rest, wanted));
  const top = Math.min(
    full - height,
    Math.max(0, from * lineHeight - (height - wanted) / 2),
  );

  setStyle(pre, 'maxHeight', `${height - around}px`);
  pre.scrollTop = top;
  pinPreview(pre);
}

/** Put a fitted preview back to its usual height, showing what it showed before. */
export function releasePreview(pre) {
  if (!isPreviewFitted(pre)) return;
  const top = Number(pre.dataset.restTop) || 0;
  pre.classList.remove(FITTED_CLASS);
  pre.style.maxHeight = '';
  delete pre.dataset.restHeight;
  delete pre.dataset.restTop;
  pre.scrollTop = top;
  pinPreview(pre);
  syncCodeOverlay(pre);
}

/* ------------------------------------------------------------------ *
 * Toggling
 * ------------------------------------------------------------------ */

/** The transcript a block scrolls with, or null outside it. */
function scrollerOf(pre) {
  return pre.closest('#chat-container');
}

/** Where the top of the block's code is on screen. */
function originOf(pre) {
  return pre.getBoundingClientRect().top - pre.scrollTop;
}

/** The part of the screen the transcript shows, as viewport coordinates. */
function visibleArea(scroller) {
  if (!scroller) return { top: 0, bottom: window.innerHeight };
  const top = scroller.getBoundingClientRect().top + scroller.clientTop;
  return { top, bottom: top + scroller.clientHeight };
}

/**
 * Keep the browser's scroll anchoring off until the frames after a change
 * have been laid out: it would otherwise apply a correction of its own after
 * ours, and the content would drift by a few pixels. Shared by everything
 * that keeps the transcript still by hand (`ui/views/chat-view.js`), or
 * scrolls it (`ui/components/edit-viewport.js`).
 */
export function holdScrollAnchoring(scroller) {
  if (!scroller) return;
  anchoringHolds++;
  scroller.style.overflowAnchor = 'none';
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      anchoringHolds = Math.max(0, anchoringHolds - 1);
      if (!anchoringHolds) scroller.style.overflowAnchor = '';
    }),
  );
}

function expand(pre, scroller) {
  const before = originOf(pre);
  pre.dataset.openedAt = String(pre.scrollTop);
  pre.classList.remove('collapsed');
  unpinPreview(pre);
  pre.scrollTop = 0;
  if (scroller) scroller.scrollTop += originOf(pre) - before;
}

/** Where a preview `height` tall would sit centred on a click, kept on screen where it fits. */
function windowTopAround(clientY, height, view) {
  const top = clientY - height / 2;
  if (height > view.bottom - view.top) return top;
  return Math.min(Math.max(top, view.top), view.bottom - height);
}

/**
 * Which lines the preview shows (`scroll`) and where on screen its top should
 * land (`top`). With the code's origin kept still, a preview scrolled by `s`
 * lands at `before + s`, so each choice of lines comes with its own place.
 */
function intendedPlacement({ before, clientY, height, view, original, hasOpened, clamp }) {
  if (!Number.isFinite(clientY)) {
    return { scroll: original, top: before + original };
  }

  const originalTop = before + original;
  if (hasOpened && clientY >= originalTop && clientY < originalTop + height) {
    return { scroll: original, top: originalTop };
  }

  const scroll = clamp(windowTopAround(clientY, height, view) - before);
  return { scroll, top: before + scroll };
}

function collapse(pre, scroller, clientY) {
  // Expanded, the block does not scroll, so its origin is its top.
  const before = originOf(pre);
  const view = visibleArea(scroller);
  const opened = Number.parseFloat(pre.dataset.openedAt);
  const hasOpened = Number.isFinite(opened);

  pre.classList.add('collapsed');
  const height = pre.offsetHeight;
  const max = Math.max(0, pre.scrollHeight - pre.clientHeight);
  const clamp = (scroll) => Math.min(max, Math.max(0, scroll));

  // Where it was opened; for a block never opened from a preview, the lines
  // at the top of the visible area.
  const original = clamp(hasOpened ? opened : view.top - before);
  const intended = intendedPlacement({
    before,
    clientY,
    height,
    view,
    original,
    hasOpened,
    clamp,
  });

  if (!scroller) {
    pre.scrollTop = intended.scroll;
    pinPreview(pre);
    return;
  }

  // Where the block is now that it has shrunk, with the transcript not yet
  // moved (the browser may already have pulled it back from the bottom), and
  // the transcript scroll that puts the preview's top where it is meant to be.
  const limit = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const needed = scroller.scrollTop + (pre.getBoundingClientRect().top - intended.top);

  if (needed >= -FIT_TOLERANCE_PX && needed <= limit + FIT_TOLERANCE_PX) {
    pre.scrollTop = intended.scroll;
    pinPreview(pre);
    scroller.scrollTop = needed;
    return;
  }

  // No room: the preview stops at that end of the conversation, wherever the
  // click was, and shows the lines that were already at that spot, so the
  // code's origin stays still and nothing inside it moves.
  scroller.scrollTop = Math.min(limit, Math.max(0, needed));
  pre.scrollTop = clamp(pre.getBoundingClientRect().top - before);
  pinPreview(pre);
}

/**
 * Open or close a block, keeping its code still on screen. `clientY` is where
 * the click landed, which decides where a collapsing block's preview goes
 * when there is room for it to go there.
 */
export function toggleCodeBlock(pre, { clientY = null } = {}) {
  const scroller = scrollerOf(pre);
  holdScrollAnchoring(scroller);

  if (pre.classList.contains('collapsed')) expand(pre, scroller);
  else collapse(pre, scroller, clientY);

  syncCodeOverlay(pre);
}

/* ------------------------------------------------------------------ *
 * Telling a click from a scroll
 * ------------------------------------------------------------------ */

/**
 * Whether a pointer event landed on the block's own scrollbar (or right/bottom
 * border). Only an expanded block has one: it may scroll sideways.
 */
export function isOnScrollbar(pre, event) {
  const rect = pre.getBoundingClientRect();
  const x = event.clientX - rect.left - pre.clientLeft;
  const y = event.clientY - rect.top - pre.clientTop;
  return x >= pre.clientWidth || y >= pre.clientHeight;
}

/* ------------------------------------------------------------------ *
 * Keeping state across a rebuilt row
 * ------------------------------------------------------------------ */

/**
 * The state of every collapsible code block inside `element`, keyed by its
 * code text: whether it is collapsed, where it is scrolled, and where it was
 * opened. Taken before a row is rebuilt (entering or leaving an edit, say),
 * so the rebuilt row looks and behaves exactly as the old one did. A preview
 * fitted to an edit counts as scrolled to where it was before the fit.
 */
export function codeCollapseState(element) {
  if (!element) return [];
  return [...element.querySelectorAll('pre[data-collapsible]')].map((pre) => {
    const collapsed = pre.classList.contains('collapsed');
    return {
      text: pre.textContent || '',
      collapsed,
      scrollTop: collapsed ? Number(pre.dataset.restTop ?? pre.scrollTop) : 0,
      scrollLeft: pre.scrollLeft,
      openedAt: pre.dataset.openedAt ?? null,
    };
  });
}

/**
 * Re-apply a state taken by `codeCollapseState` to freshly enhanced blocks.
 * Blocks are matched by their code text, in order, so a block whose code
 * changed (an edit was saved) simply keeps the defaults, and the others keep
 * their state even if blocks before them were added or removed.
 */
export function restoreCodeCollapseState(element, saved) {
  if (!element || !Array.isArray(saved) || !saved.length) return;

  const byText = new Map();
  for (const entry of saved) {
    if (!byText.has(entry.text)) byText.set(entry.text, []);
    byText.get(entry.text).push(entry);
  }

  const touched = [];
  for (const pre of element.querySelectorAll('pre[data-collapsible]')) {
    const queue = byText.get(pre.textContent || '');
    if (!queue || !queue.length) continue;
    const entry = queue.shift();

    pre.classList.toggle('collapsed', entry.collapsed);
    if (entry.openedAt !== null && entry.openedAt !== undefined) {
      pre.dataset.openedAt = entry.openedAt;
    } else {
      delete pre.dataset.openedAt;
    }
    const top = entry.collapsed ? entry.scrollTop : 0;
    const left = entry.scrollLeft || 0;
    pre.scrollTop = top;
    pre.scrollLeft = left;
    if (entry.collapsed) pinPreview(pre, top, left);
    else unpinPreview(pre);
    touched.push(pre);
  }
  syncCodeOverlays(touched);
}

