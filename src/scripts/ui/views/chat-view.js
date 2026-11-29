import { $ } from '../dom.js';
import { state, currentChat } from '../../store/state.js';
import { isThinking } from '../../core/roles.js';
import { roundsOf } from '../../core/thinking.js';
import {
  messageMarkup,
  bindRow,
  enhanceRow,
  isRowEnhanced,
  mountMessage,
} from '../components/message.js';
import { renderMarkdown, syncCodeOverlays } from '../markdown.js';
import { holdScrollAnchoring } from '../code-collapse.js';
import { rowAt } from '../rows.js';

/**
 * The transcript.
 *
 * A long chat is not built all at once. Its newest messages go in first, with
 * their math and code done, and the view is placed exactly as before; the
 * older ones are then added above them in idle moments, a chunk at a time,
 * with the view held still so nothing on screen moves. Rows added that way
 * are typeset only once they come near the screen (an IntersectionObserver),
 * again with the view held still. Off-screen rows are also skipped by layout
 * and paint altogether (`content-visibility` in `styles/chat.css`).
 *
 * Anything that needs a row that is not built yet (jumping to a search
 * result) builds the rest first.
 */

const JS_EXECUTION_BANNER = `
  <div class="msg system">
    <div class="msg-meta">
      <span>System</span>
      <span class="readonly-tag">[Read-Only]</span>
    </div>
    <div class="msg-content">${renderMarkdown('**JavaScript execution enabled.** The model can run code in this page. Proceed with caution.')}</div>
  </div>`;

const EMPTY_CHAT = '<p class="empty-chat-msg">It is empty in here. Send a prompt.</p>';

/**
 * How close to the bottom still counts as "following along". A couple of lines
 * of slack, so sub-pixel rounding or a stray wheel tick does not detach the
 * view mid-stream.
 */
const STICK_THRESHOLD_PX = 48;

/** The newest rows built straight away: at least this many... */
const INITIAL_MIN_ROWS = 8;
/** ...more while they hold less than this much text... */
const INITIAL_WEIGHT = 60000;
/** ...and never more than this many. */
const INITIAL_MAX_ROWS = 120;
/** Each idle chunk of older rows: at most this many, or this much text. */
const CHUNK_MAX_ROWS = 30;
const CHUNK_WEIGHT = 80000;
/** Rows are typeset when they come this close to the screen. */
const NEAR_PX = 1500;

/** Bumped by every full render, so idle work from an older one stops. */
let generation = 0;
/** The index of the oldest message that has a row. */
let firstRendered = 0;
let cancelLoad = null;
let observer = null;

/* ------------------------------------------------------------------ *
 * Building rows
 * ------------------------------------------------------------------ */

/** Roughly how much a message costs to build: its visible text. */
function weightOf(message) {
  if (!message) return 0;
  if (isThinking(message)) {
    if (message.collapsed !== false) return 100;
    let total = 0;
    for (const round of roundsOf(message)) {
      total += (round?.thinking?.length || 0) + (round?.text?.length || 0);
      for (const call of Array.isArray(round?.calls) ? round.calls : []) {
        total +=
          call?.collapsed === false
            ? (call.arguments?.length || 0) + (call.result?.length || 0)
            : 100;
      }
    }
    return total;
  }
  return (typeof message.content === 'string' ? message.content.length : 0) + 100;
}

function rowsMarkup(messages, from, to) {
  const editing = state.session.editingMessageIndex;
  const parts = [];
  const raws = [];
  for (let i = from; i < to; i++) {
    const { html, raw } = messageMarkup(messages[i], i, { editing: editing === i });
    parts.push(html);
    raws.push(raw);
  }
  return { html: parts.join(''), raws };
}

function rowElements(container) {
  return [...container.children].filter((element) => element.hasAttribute('data-index'));
}

/**
 * Where the first full render starts: the newest rows, plus anything the
 * session points at (the message being edited, the opened image).
 */
function initialStart(messages) {
  let start = messages.length;
  let weight = 0;
  while (start > 0) {
    const count = messages.length - start;
    if (count >= INITIAL_MAX_ROWS || (count >= INITIAL_MIN_ROWS && weight >= INITIAL_WEIGHT)) break;
    start--;
    weight += weightOf(messages[start]);
  }

  const editing = state.session.editingMessageIndex;
  if (Number.isInteger(editing)) start = Math.min(start, editing);
  const opened = state.session.expandedImage;
  if (opened && opened.chatId === state.data.currentChatId && Number.isInteger(opened.index)) {
    start = Math.min(start, opened.index);
  }
  return Math.max(0, start);
}

/* ------------------------------------------------------------------ *
 * Keeping the view still
 * ------------------------------------------------------------------ */

/** The first row (or banner) whose bottom is below the top of the view. */
function anchorRow(container) {
  const top = container.getBoundingClientRect().top;
  const children = container.children;
  let low = 0;
  let high = children.length - 1;
  let found = null;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (children[middle].getBoundingClientRect().bottom > top) {
      found = children[middle];
      high = middle - 1;
    } else {
      low = middle + 1;
    }
  }
  return found;
}

/**
 * Run `change`, then scroll so the row at the top of the view is exactly
 * where it was. Works the same in every browser, scroll anchoring or not.
 */
function keepScroll(container, change) {
  if (!container) {
    change();
    return;
  }
  const anchor = anchorRow(container);
  const before = anchor ? anchor.getBoundingClientRect().top : 0;
  holdScrollAnchoring(container);
  change();
  if (anchor?.isConnected) {
    const shift = anchor.getBoundingClientRect().top - before;
    if (Math.abs(shift) >= 0.5) container.scrollTop += shift;
  }
}

/* ------------------------------------------------------------------ *
 * Typesetting near the view
 * ------------------------------------------------------------------ */

function enhanceRows(rows) {
  syncCodeOverlays(rows.flatMap(enhanceRow));
}

function onNear(entries) {
  const rows = [];
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    observer.unobserve(entry.target);
    if (entry.target.isConnected && !isRowEnhanced(entry.target)) rows.push(entry.target);
  }
  if (rows.length) keepScroll($('#chat-container'), () => enhanceRows(rows));
}

function lazyObserver() {
  if (observer) return observer;
  const container = $('#chat-container');
  if (!container || typeof IntersectionObserver === 'undefined') return null;
  observer = new IntersectionObserver(onNear, { root: container, rootMargin: `${NEAR_PX}px 0px` });
  return observer;
}

/** Typeset these rows once they come near the screen (or now, without an observer). */
function observeRows(rows) {
  const pending = rows.filter((row) => !isRowEnhanced(row));
  if (!pending.length) return;
  const watcher = lazyObserver();
  if (!watcher) {
    keepScroll($('#chat-container'), () => enhanceRows(pending));
    return;
  }
  for (const row of pending) watcher.observe(row);
}

/** Typeset, now, every row within reach of the view. */
function enhanceNearView(container, rows) {
  const box = container.getBoundingClientRect();
  const top = box.top - NEAR_PX;
  const bottom = box.bottom + NEAR_PX;
  const near = rows.filter((row) => {
    if (isRowEnhanced(row)) return false;
    const rect = row.getBoundingClientRect();
    return rect.bottom >= top && rect.top <= bottom;
  });
  if (near.length) enhanceRows(near);
}

/* ------------------------------------------------------------------ *
 * Building older rows in the background
 * ------------------------------------------------------------------ */

function whenIdle(run) {
  if (typeof requestIdleCallback === 'function') {
    const handle = requestIdleCallback(run, { timeout: 200 });
    return () => cancelIdleCallback(handle);
  }
  const handle = setTimeout(run, 16);
  return () => clearTimeout(handle);
}

function stopLoading() {
  cancelLoad?.();
  cancelLoad = null;
}

function scheduleLoad(gen) {
  stopLoading();
  cancelLoad = whenIdle(() => {
    cancelLoad = null;
    loadChunk(gen);
  });
}

/** Build the next older rows above the oldest one there is (`all`: every one left). */
function loadChunk(gen, { all = false } = {}) {
  if (gen !== generation || state.session.view !== 'chat' || firstRendered <= 0) return;
  const container = $('#chat-container');
  const chat = currentChat();
  const first = rowAt(firstRendered, container);
  if (!container || !chat || !first) return;

  const messages = chat.messages;
  const end = Math.min(firstRendered, messages.length);
  let start = end;
  let weight = 0;
  while (start > 0) {
    const count = end - start;
    if (!all && count > 0 && (count >= CHUNK_MAX_ROWS || weight >= CHUNK_WEIGHT)) break;
    start--;
    weight += weightOf(messages[start]);
  }
  if (start === end) return;

  const { html, raws } = rowsMarkup(messages, start, end);
  const rows = [];
  keepScroll(container, () => {
    first.insertAdjacentHTML('beforebegin', html);
    let row = first.previousElementSibling;
    for (let i = raws.length - 1; i >= 0 && row; i--) {
      bindRow(row, raws[i]);
      rows.push(row);
      row = row.previousElementSibling;
    }
  });
  firstRendered = start;
  observeRows(rows);
  if (start > 0 && !all) scheduleLoad(gen);
}

/** Build every row not built yet, now. */
function loadAll() {
  if (firstRendered <= 0) return;
  stopLoading();
  loadChunk(generation, { all: true });
}

/* ------------------------------------------------------------------ *
 * Public API
 * ------------------------------------------------------------------ */

/**
 * True when the transcript is at (or very near) the bottom.
 *
 * Must be read *before* a message grows: a streaming reply pushes the bottom
 * away, so measuring afterwards always reports the user as scrolled up.
 */
export function isPinnedToBottom() {
  const container = $('#chat-container');
  if (!container) return false;
  const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
  return distance <= STICK_THRESHOLD_PX;
}

export function scrollToBottom() {
  const container = $('#chat-container');
  if (container) container.scrollTop = container.scrollHeight;
}

/**
 * Where opening a chat puts the view: the bottom after a user message, the
 * top of the last message otherwise.
 */
export function positionAtEnd(container = $('#chat-container')) {
  const last = container?.lastElementChild;
  if (!last || !last.classList.contains('msg')) return;
  container.scrollTop = last.classList.contains('user')
    ? container.scrollHeight
    : last.offsetTop - 15;
}

/** The index of the oldest message that has a row; older ones are still being built. */
export function renderedFrom() {
  return firstRendered;
}

/** Remove the rows of messages from `length` on, after a truncation. */
export function removeRowsFrom(length) {
  const container = $('#chat-container');
  if (!container) return;
  let row = container.lastElementChild;
  while (row && row.hasAttribute('data-index') && Number(row.dataset.index) >= length) {
    const previous = row.previousElementSibling;
    row.remove();
    row = previous;
  }
}

export function renderChatView({ preserveScroll = false } = {}) {
  const container = $('#chat-container');
  if (!container) return;

  stopLoading();
  generation++;
  observer?.disconnect();
  const previousScroll = container.scrollTop;
  firstRendered = 0;

  if (!state.data.currentChatId) {
    container.innerHTML = '<h3 class="chat-placeholder">No chat selected.</h3>';
    return;
  }

  const chat = currentChat();
  if (!chat) return;

  const banner = state.data.config.jsExecution ? JS_EXECUTION_BANNER : '';
  const messages = chat.messages;
  if (!messages.length) {
    container.innerHTML = banner || EMPTY_CHAT;
    return;
  }

  // Keeping the scroll only means something with every row there, typeset.
  const start = preserveScroll ? 0 : initialStart(messages);
  const { html, raws } = rowsMarkup(messages, start, messages.length);
  container.innerHTML = banner + html;
  firstRendered = start;

  const rows = rowElements(container);
  rows.forEach((row, i) => bindRow(row, raws[i]));
  enhanceRows(rows);

  if (preserveScroll) {
    container.scrollTop = previousScroll;
    return;
  }

  positionAtEnd(container);
  if (start > 0) scheduleLoad(generation);
}

/** Mount a new message; `follow: false` leaves the scroll position alone. */
export function appendMessageToView(message, index, { follow = true } = {}) {
  const container = $('#chat-container');
  if (!container) return;

  container.querySelector(':scope > .empty-chat-msg')?.remove();
  mountMessage(container, message, index, {
    editing: state.session.editingMessageIndex === index,
  });
  if (follow) scrollToBottom();
}

export function scrollToMessage(index, align = 'top') {
  const container = $('#chat-container');
  if (!container) return;
  if (index < firstRendered) loadAll();
  const element = rowAt(index, container);
  if (!element) return;

  const place = () => {
    container.scrollTop = align === 'bottom' ? container.scrollHeight : element.offsetTop - 15;
  };
  place();
  enhanceNearView(container, rowElements(container));
  place();
}
