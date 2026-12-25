import { $ } from '../dom.js';
import { state, currentChat } from '../../store/state.js';
import { rowAt } from '../rows.js';
import { regionElements } from './edit-draft.js';

/**
 * What marks the part of a message being edited: a dotted outline around it,
 * and beside it a solid stretch of the message's otherwise dashed side bar.
 *
 * Both are overlays positioned over the selected blocks, not borders on them:
 * a border would take up space, and picking a selection must not move a single
 * pixel of the transcript. They live inside the message row, which is already
 * `position: relative`, so they scroll with it; a ResizeObserver re-measures
 * them whenever the row changes size (a window resize, KaTeX finishing, a font
 * loading).
 *
 * While the selection shows a draft (`components/edit-draft.js`), the draft's
 * blocks are what is marked, however many there are.
 *
 * A message with no text (empty, or only images) has no blocks: it is edited
 * whole, but there is nothing to mark, so nothing is drawn.
 *
 * Any render that touches the edited row calls `syncEditSelection` afterwards;
 * it is idempotent and cheap: there is only ever one of each overlay, and they
 * are kept track of rather than searched for.
 */

const OUTSET_PX = 4;

let observer = null;
let observed = null;
let outline = null;
let bar = null;

function watch(element) {
  if (observed === element) return;
  observer?.disconnect();
  observed = element;
  if (!element || typeof ResizeObserver === 'undefined') return;
  if (!observer) observer = new ResizeObserver(() => syncEditSelection());
  observer.observe(element);
}

function dropOverlays() {
  outline?.remove();
  outline = null;
  bar?.remove();
  bar = null;
}

function createOverlay(row, className) {
  const overlay = document.createElement('div');
  overlay.className = className;
  overlay.setAttribute('aria-hidden', 'true');
  row.appendChild(overlay);
  return overlay;
}

/**
 * The row, its content node and the range to mark, or null when nothing
 * should be marked: no edit, no range picked yet, another view up, or a
 * message that has changed since the range was picked (its blocks may no
 * longer be the ones the range meant).
 */
function findTarget(container) {
  const { view, editingMessageIndex: index, editingRange: range, editingSource: source } =
    state.session;
  if (view !== 'chat' || index === null || !range) return null;

  const message = currentChat()?.messages[index];
  if (!message || (message.content || '') !== source) return null;

  const element = rowAt(index, container);
  const content = element?.querySelector(':scope > .msg-content');
  return element && content ? { element, content, range } : null;
}

/** The elements showing the selection: its draft's, or the saved blocks'. */
function selectedElements(content, range) {
  const drafted = regionElements(content);
  if (drafted) return drafted;
  return [...content.children]
    .filter((child) => child.classList.contains('md-block'))
    .slice(range.start, range.end + 1);
}

/**
 * Viewport top and bottom of the selected blocks, or null if there is nothing
 * to mark: no blocks at all (a message with no text), or blocks that are not
 * rendered.
 */
function selectedSpan(content, range) {
  const elements = selectedElements(content, range);
  if (!elements.length) return null;

  const top = elements[0].getBoundingClientRect().top;
  const bottom = elements[elements.length - 1].getBoundingClientRect().bottom;
  return bottom > top ? { top, bottom } : null;
}

export function syncEditSelection() {
  const container = $('#chat-container');
  if (!container) return;

  const target = findTarget(container);
  if (!target) {
    dropOverlays();
    watch(null);
    return;
  }

  const { element, content, range } = target;
  if (outline && outline.parentElement !== element) dropOverlays();

  // Everything is measured before anything is written.
  const span = selectedSpan(content, range);
  if (!span) {
    dropOverlays();
    // Still watched: text typed later gives the row blocks to mark.
    watch(element);
    return;
  }

  // Absolute offsets are measured from the padding edge, inside the row's
  // thick left border.
  const row = element.getBoundingClientRect();
  const box = content.getBoundingClientRect();
  const originX = row.left + element.clientLeft;
  const originY = row.top + element.clientTop;

  if (!outline) outline = createOverlay(element, 'edit-selection');
  if (!bar) bar = createOverlay(element, 'edit-selection-bar');

  const top = `${span.top - originY - OUTSET_PX}px`;
  const height = `${span.bottom - span.top + OUTSET_PX * 2}px`;

  outline.style.left = `${box.left - originX - OUTSET_PX}px`;
  outline.style.top = top;
  outline.style.width = `${box.width + OUTSET_PX * 2}px`;
  outline.style.height = height;

  bar.style.top = top;
  bar.style.height = height;

  watch(element);
}

