import { on, state, currentChat } from '../store/state.js';
import { EVENTS } from '../store/events.js';
import { isModelOutput } from '../core/roles.js';
import { renderChatList, updateChatStats } from './components/chat-list.js';
import {
  replaceMessage,
  updateMessageContent,
  hasMessageElement,
  isCollapsed,
} from './components/message.js';
import {
  renderInputArea,
  renderSendButton,
  renderAttachButton,
  renderSettingsEditor,
  renderComposerAttachments,
  applyChromeState,
  updateModelDropdown,
} from './components/input-area.js';
import { renderConnectionForm } from './components/connection-form.js';
import { syncAttachmentImages, syncExpandedImage } from './components/attachments.js';
import { syncEditSelection } from './components/edit-selection.js';
import {
  renderChatView,
  appendMessageToView,
  scrollToMessage,
  isPinnedToBottom,
  scrollToBottom,
  renderedFrom,
  removeRowsFrom,
} from './views/chat-view.js';
import { renderSettingsView } from './views/settings-view.js';
import { renderChatsView } from './views/chats-view.js';
import { syncTicker } from './ticker.js';

/**
 * Declarative event bindings mapping store events to UI renders.
 *
 * The main view is only rebuilt when what it shows changed: a session change
 * (the sidebar, the theme, the thinking levels) leaves the transcript alone
 * unless the chat on screen, or the JavaScript banner, is different. Streamed
 * updates are drawn at most once per frame, image updates once per frame for
 * every image at once, and the chats page re-searches once typing pauses.
 */

const SEARCH_DELAY_MS = 120;

/** What the main view currently shows, to tell whether a redraw is needed. */
let shownKey = null;

function transcriptKey() {
  return `chat:${state.data.currentChatId ?? ''}:${state.data.config.jsExecution ? 1 : 0}`;
}

function chatsKey() {
  const { query, mode, caseSensitive } = state.session.chatSearch;
  return `chats:${mode}:${caseSensitive ? 1 : 0}:${query}`;
}

let searchTimer = null;

function showTranscript(options) {
  renderChatView(options);
  shownKey = transcriptKey();
}

function showChats() {
  clearTimeout(searchTimer);
  searchTimer = null;
  renderChatsView();
  shownKey = chatsKey();
}

/**
 * After anything that may have rebuilt a message row: the outline around the
 * part being edited, and the opened image, live inside rows, so a new row
 * needs both put back.
 */
function syncRowOverlays() {
  syncEditSelection();
  syncExpandedImage();
}

/** `ifStale`: only rebuild the chat or chats page when what it shows changed. */
export function renderMainView({ preserveScroll = false, ifStale = false } = {}) {
  const view = state.session.view;
  if (view === 'settings') {
    renderSettingsView();
    shownKey = 'settings';
  } else if (view === 'chats') {
    if (!ifStale || shownKey !== chatsKey()) showChats();
  } else if (!ifStale || shownKey !== transcriptKey()) {
    showTranscript({ preserveScroll });
  }
  syncRowOverlays();
}

export function renderAll() {
  updateModelDropdown();
  renderConnectionForm();
  applyChromeState();
  renderChatList();
  renderMainView();
  renderInputArea();
}

/* ------------------------------------------------------------------ *
 * One message
 * ------------------------------------------------------------------ */

function renderMessage(index, { streaming = false, anchored = false } = {}) {
  if (state.session.view !== 'chat') return;
  // Not built yet: it is built from the store, as it is then, when its turn comes.
  if (index < renderedFrom()) return;
  const message = currentChat()?.messages[index];
  if (!message) return;

  const editing = state.session.editingMessageIndex === index;

  // A closed box shows nothing that a delta could change. Skipping the
  // render is also what keeps a long reasoning trace cheap to stream.
  if (streaming && isCollapsed(message, { editing })) {
    if (!hasMessageElement(index)) {
      showTranscript({ preserveScroll: true });
      syncRowOverlays();
    }
    return;
  }

  // Sampled first: growing the message moves the bottom out from under us.
  const pinned = isPinnedToBottom();

  if (streaming) {
    // A missing node means the transcript and the store have drifted apart
    // (the message was mounted while another view was up, say). Re-render
    // rather than silently dropping every delta from here on — that is what
    // a half-finished, "frozen" reply looks like.
    if (!updateMessageContent(index, message, { final: false })) {
      showTranscript({ preserveScroll: true });
    }
  } else {
    replaceMessage(message, index, { editing });
  }

  syncRowOverlays();

  // Follow the reply down unless the user has deliberately scrolled away —
  // or has just toggled a box or a call, or started or stopped an edit,
  // which must stay under the cursor.
  if (pinned && !anchored) scrollToBottom();
}

/** index -> whether any of its queued updates asked to stay anchored. */
const queuedStreaming = new Map();
let streamingFrame = 0;

function flushStreaming() {
  streamingFrame = 0;
  const queued = [...queuedStreaming];
  queuedStreaming.clear();
  for (const [index, anchored] of queued) renderMessage(index, { streaming: true, anchored });
}

function dropQueuedStreaming() {
  queuedStreaming.clear();
}

/* ------------------------------------------------------------------ *
 * Images
 * ------------------------------------------------------------------ */

const queuedImages = new Set();
let imagesFrame = 0;

function flushImages() {
  imagesFrame = 0;
  const hashes = [...queuedImages];
  queuedImages.clear();
  // Only the images themselves are swapped; every viewer is square, so
  // nothing around them moves.
  if (state.session.view === 'chat' && hashes.length) syncAttachmentImages(hashes);
  renderComposerAttachments();
}

export function installBindings() {
  on(EVENTS.CHATS, () => {
    renderChatList();
    // The chats page lists every chat, and acts on them.
    if (state.session.view === 'chats') showChats();
  });

  on(EVENTS.SEARCH, () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTimer = null;
      if (state.session.view === 'chats') showChats();
    }, SEARCH_DELAY_MS);
  });

  on(EVENTS.MESSAGES, () => {
    dropQueuedStreaming();
    if (state.session.view === 'chat') showTranscript();
    syncRowOverlays();
    renderInputArea();
  });

  on(EVENTS.MESSAGES_TRUNCATED, ({ length }) => {
    dropQueuedStreaming();
    if (state.session.view !== 'chat') return;
    // Rows from `renderedFrom()` on exist; anything shorter than that is a
    // different transcript.
    if (length < renderedFrom()) showTranscript();
    else removeRowsFrom(length);
    syncRowOverlays();
    renderInputArea();
  });

  on(EVENTS.MESSAGE, ({ index, streaming, anchored }) => {
    if (streaming) {
      queuedStreaming.set(index, Boolean(queuedStreaming.get(index)) || Boolean(anchored));
      if (!streamingFrame) streamingFrame = requestAnimationFrame(flushStreaming);
      return;
    }
    // Drawn now, from the store as it is: a streamed update queued for it is moot.
    queuedStreaming.delete(index);
    renderMessage(index, { streaming: false, anchored });
  });

  on(EVENTS.MESSAGE_APPENDED, ({ index }) => {
    if (state.session.view !== 'chat') return;
    const chat = currentChat();
    const message = chat?.messages[index];
    if (message) {
      // Model output arriving while the user reads further up (an opened
      // thinking box, say) must not drag them down. Anything else — their own
      // message, an error — always scrolls into view.
      const follow = !isModelOutput(message) || isPinnedToBottom();
      appendMessageToView(message, index, { follow });
      syncExpandedImage();
    }
  });

  on(EVENTS.EDIT, () => {
    // Deliberately no transcript render: picking part of a message moves the
    // outline and nothing else.
    renderInputArea();
    syncEditSelection();
  });

  on(EVENTS.COMPOSER, () => {
    renderInputArea();
  });

  on(EVENTS.IMAGES, ({ hash }) => {
    queuedImages.add(hash);
    if (!imagesFrame) imagesFrame = requestAnimationFrame(flushImages);
  });

  on(EVENTS.SESSION, () => {
    applyChromeState();
    renderMainView({ ifStale: true });
    updateModelDropdown();
    renderInputArea();
  });

  on(EVENTS.GENERATION, () => {
    renderSendButton();
    // The attach button is away while a reply is processed.
    renderAttachButton();
    // Live counters only move while a turn is running.
    syncTicker(state.runtime.generation.active);
  });

  on(EVENTS.CONTEXT, ({ chatId } = {}) => {
    // Only the counts shown for that chat change, wherever they are.
    updateChatStats(chatId);
  });

  on(EVENTS.MODELS, () => {
    updateModelDropdown();
    // The Image Manipulation switch shows only once an image model is identified.
    renderConnectionForm();
    // The settings view lists the models parameters can be set for, the
    // model pickers, and what each setting currently reads.
    if (state.session.view === 'settings') renderSettingsView();
  });

  on(EVENTS.SESSION, renderSettingsEditor);

  return { scrollToMessage };
}
