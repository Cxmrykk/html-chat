import { $ } from '../dom.js';
import { state, currentChat, findChat } from '../../store/state.js';
import { isThinking } from '../../core/roles.js';
import { roundsOf } from '../../core/thinking.js';
import { messageHTML, finishRow, isRowFinished, mountMessage } from '../components/message.js';
import { renderMarkdown, syncCodeOverlays } from '../markdown.js';
import { applyTypeset, prewarmPieces } from '../typeset.js';
import { holdScrollAnchoring } from '../code-collapse.js';
import { rowAt } from '../rows.js';

/**
 * The transcript.
 *
 * A long chat is not built all at once: its newest messages go in first, and
 * older ones are added above them in idle moments, with the view held still.
 * Rows added that way are finished (typeset, their code made collapsible)
 * once they come near the screen.
 *
 * Math and highlighting arrive from the background after a row is shown, and
 * are put in with the view held still too (`applyTypesetToView`).
 *
 * Toggling a box keeps the clicked header still on screen (`keepStill`).
 * When what follows it shrinks at the very bottom of the chat, there is no
 * room left to scroll, so an invisible spacer (the "slack") makes up the
 * difference; it shrinks away as the user scrolls up, and goes with any
 * change to the rows.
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

const STICK_THRESHOLD_PX = 48;

/** The first build stops here: enough text to fill any screen, in few enough rows to be instant. */
const INITIAL_MIN_ROWS = 2;
const INITIAL_WEIGHT = 60000;
const INITIAL_MAX_ROWS = 120;
const CHUNK_MAX_ROWS = 30;
const CHUNK_WEIGHT = 80000;
const NEAR_PX = 1500;

const SLACK_CLASS = 'scroll-slack';
/** A row's bottom margin, which the slack cancels so the last row keeps its place. */
const ROW_GAP_PX = 20;

let generation = 0;
let firstRendered = 0;
let cancelLoad = null;
let observer = null;

/* ------------------------------------------------------------------ *
 * Building rows
 * ------------------------------------------------------------------ */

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

function rowsHTML(messages, from, to, editing = state.session.editingMessageIndex) {
  const parts = [];
  for (let i = from; i < to; i++) {
    parts.push(messageHTML(messages[i], i, { editing: editing === i }));
  }
  return parts.join('');
}

function rowElements(container) {
  return [...container.children].filter((element) => element.hasAttribute('data-index'));
}

/** Where the newest messages worth building first begin. */
function tailStart(messages) {
  let start = messages.length;
  let weight = 0;
  while (start > 0) {
    const count = messages.length - start;
    if (count >= INITIAL_MAX_ROWS || (count >= INITIAL_MIN_ROWS && weight >= INITIAL_WEIGHT)) break;
    start--;
    weight += weightOf(messages[start]);
  }
  return start;
}

/** The same, reaching back to a message being edited or an image left open. */
function initialStart(messages) {
  let start = tailStart(messages);
  const editing = state.session.editingMessageIndex;
  if (Number.isInteger(editing)) start = Math.min(start, editing);
  const opened = state.session.expandedImage;
  if (opened && opened.chatId === state.data.currentChatId && Number.isInteger(opened.index)) {
    start = Math.min(start, opened.index);
  }
  return Math.max(0, start);
}

/* ------------------------------------------------------------------ *
 * Slack
 * ------------------------------------------------------------------ */

function slackOf(container) {
  const last = container?.lastElementChild;
  return last?.classList.contains(SLACK_CLASS) ? last : null;
}

function dropSlack(container) {
  slackOf(container)?.remove();
}

function growSlack(container, amount) {
  let slack = slackOf(container);
  if (!slack) {
    slack = document.createElement('div');
    slack.className = SLACK_CLASS;
    slack.setAttribute('aria-hidden', 'true');
    // Cancels the bottom margin the last row gains once it is not last.
    slack.style.marginTop = `-${ROW_GAP_PX}px`;
    slack.style.pointerEvents = 'none';
    slack.dataset.height = '0';
    container.appendChild(slack);
  }
  const height = (Number(slack.dataset.height) || 0) + amount;
  slack.dataset.height = String(height);
  slack.style.height = `${height}px`;
}

/** Shrink the slack to what is still on screen: as the user scrolls up, it goes. */
export function trimScrollSlack() {
  const container = $('#chat-container');
  const slack = slackOf(container);
  if (!slack) return;
  const visible = Math.max(0, container.scrollTop + container.clientHeight - slack.offsetTop);
  const current = Number(slack.dataset.height) || 0;
  if (visible >= current) return;
  if (visible <= 0) {
    slack.remove();
    return;
  }
  slack.dataset.height = String(visible);
  slack.style.height = `${visible}px`;
}

/* ------------------------------------------------------------------ *
 * Keeping the view still
 * ------------------------------------------------------------------ */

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

/**
 * Run `change`, then scroll so that the element `find()` returns (looked up
 * again afterwards, since the row may have been rebuilt) is exactly where it
 * was on screen. Adds slack when the chat is too short to scroll that far.
 * Returns what `change` returned.
 */
export function keepStill(find, change) {
  const container = $('#chat-container');
  const target = container ? find() : null;
  if (!target) return change();

  const before = target.getBoundingClientRect().top;
  holdScrollAnchoring(container);
  const result = change();

  const after = find();
  if (after?.isConnected) {
    const shift = after.getBoundingClientRect().top - before;
    if (Math.abs(shift) >= 0.5) {
      const wanted = container.scrollTop + shift;
      const max = container.scrollHeight - container.clientHeight;
      if (wanted > max) growSlack(container, wanted - max);
      container.scrollTop = Math.max(0, wanted);
    }
  }
  return result;
}

/* ------------------------------------------------------------------ *
 * Finishing rows near the view
 * ------------------------------------------------------------------ */

/** Newest first: opening a chat shows its end. */
function finishRows(rows) {
  syncCodeOverlays([...rows].reverse().flatMap((row) => finishRow(row)));
}

function onNear(entries) {
  const rows = [];
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    observer.unobserve(entry.target);
    if (entry.target.isConnected && !isRowFinished(entry.target)) rows.push(entry.target);
  }
  if (rows.length) keepScroll($('#chat-container'), () => finishRows(rows));
}

function lazyObserver() {
  if (observer) return observer;
  const container = $('#chat-container');
  if (!container || typeof IntersectionObserver === 'undefined') return null;
  observer = new IntersectionObserver(onNear, { root: container, rootMargin: `${NEAR_PX}px 0px` });
  return observer;
}

function observeRows(rows) {
  const pending = rows.filter((row) => !isRowFinished(row));
  if (!pending.length) return;
  const watcher = lazyObserver();
  if (!watcher) {
    keepScroll($('#chat-container'), () => finishRows(pending));
    return;
  }
  for (const row of pending) watcher.observe(row);
}

function finishNearView(container, rows) {
  const box = container.getBoundingClientRect();
  const top = box.top - NEAR_PX;
  const bottom = box.bottom + NEAR_PX;
  const near = rows.filter((row) => {
    if (isRowFinished(row)) return false;
    const rect = row.getBoundingClientRect();
    return rect.bottom >= top && rect.top <= bottom;
  });
  if (near.length) finishRows(near);
}

/**
 * Put math and code that finished typesetting into the rows waiting for it.
 * The view stays still, or at the bottom when it is following a reply or
 * showing a prompt that ends the chat.
 */
export function applyTypesetToView(entries) {
  const container = $('#chat-container');
  if (!container || state.session.view !== 'chat') {
    applyTypeset(entries);
    return;
  }
  const endsWithPrompt = Boolean(container.lastElementChild?.classList.contains('user'));
  const follow = isPinnedToBottom() && (state.runtime.generation.active || endsWithPrompt);
  keepScroll(container, () => applyTypeset(entries));
  if (follow) scrollToBottom();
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

  const html = rowsHTML(messages, start, end);
  const rows = [];
  keepScroll(container, () => {
    first.insertAdjacentHTML('beforebegin', html);
    let row = first.previousElementSibling;
    for (let i = start; i < end && row; i++) {
      rows.push(row);
      row = row.previousElementSibling;
    }
  });
  firstRendered = start;
  observeRows(rows);
  if (start > 0 && !all) scheduleLoad(gen);
}

function loadAll() {
  if (firstRendered <= 0) return;
  stopLoading();
  loadChunk(generation, { all: true });
}

/**
 * Get a chat ready before it is opened: parse the messages that would show
 * first and have their math and code typeset, so opening it finds both done.
 */
export function prewarmChat(id) {
  whenIdle(() => {
    const messages = findChat(id)?.messages;
    if (!messages?.length || id === state.data.currentChatId) return;
    prewarmPieces(rowsHTML(messages, tailStart(messages), messages.length, null));
  });
}

/* ------------------------------------------------------------------ *
 * Public API
 * ------------------------------------------------------------------ */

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
  if (!container) return;
  dropSlack(container);
  const last = container.lastElementChild;
  if (!last || !last.classList.contains('msg')) return;
  container.scrollTop = last.classList.contains('user')
    ? container.scrollHeight
    : last.offsetTop - 15;
}

export function renderedFrom() {
  return firstRendered;
}

export function removeRowsFrom(length) {
  const container = $('#chat-container');
  if (!container) return;
  dropSlack(container);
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

  const start = preserveScroll ? 0 : initialStart(messages);
  container.innerHTML = banner + rowsHTML(messages, start, messages.length);
  firstRendered = start;
  finishRows(rowElements(container));

  if (preserveScroll) {
    container.scrollTop = previousScroll;
    return;
  }

  positionAtEnd(container);
  if (start > 0) scheduleLoad(generation);
}

export function appendMessageToView(message, index, { follow = true } = {}) {
  const container = $('#chat-container');
  if (!container) return;

  dropSlack(container);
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
  finishNearView(container, rowElements(container));
  place();
}
