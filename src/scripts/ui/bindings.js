import { on, state, currentChat } from '../store/state.js';
import { EVENTS } from '../store/events.js';
import { isModelOutput } from '../core/roles.js';
import { renderChatList, updateChatStats } from './components/chat-list.js';
import {
  replaceMessage,
  streamMessageContent,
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
  connectEditViewport,
  syncEditViewport,
  typesetEditDraft,
} from './components/edit-viewport.js';
import { showNotice } from './components/notice.js';
import {
  renderChatView,
  appendMessageToView,
  applyTypesetToView,
  scrollToMessage,
  isPinnedToBottom,
  scrollToBottom,
  renderedFrom,
  removeRowsFrom,
  keepStill,
} from './views/chat-view.js';
import { renderSettingsView } from './views/settings-view.js';
import { renderChatsView } from './views/chats-view.js';
import { syncTicker } from './ticker.js';
import { syncFavicon } from './favicon.js';

/**
 * Declarative event bindings mapping store events to UI renders.
 */

const SEARCH_DELAY_MS = 120;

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
 * Everything drawn over an edit. The composer's side goes first: it renders
 * the draft and may resize code blocks, which the selection then goes around.
 */
function syncEditOverlays() {
  syncEditViewport();
  syncEditSelection();
}

function syncRowOverlays() {
  syncEditOverlays();
  syncExpandedImage();
}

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
  if (index < renderedFrom()) return;
  const message = currentChat()?.messages[index];
  if (!message) return;

  const editing = state.session.editingMessageIndex === index;

  if (streaming && isCollapsed(message, { editing })) {
    if (!hasMessageElement(index)) {
      showTranscript({ preserveScroll: true });
      syncRowOverlays();
    }
    return;
  }

  const pinned = isPinnedToBottom();

  if (streaming) {
    if (!streamMessageContent(index, message)) {
      showTranscript({ preserveScroll: true });
    }
  } else {
    replaceMessage(message, index, { editing });
  }

  syncRowOverlays();

  if (pinned && !anchored) scrollToBottom();
}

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
  if (state.session.view === 'chat' && hashes.length) syncAttachmentImages(hashes);
  renderComposerAttachments();
}

/* ------------------------------------------------------------------ *
 * Typeset math and code
 * ------------------------------------------------------------------ */

/** Results from every worker that land within one frame go in together. */
let queuedTypeset = [];
let typesetFrame = 0;

function flushTypeset() {
  typesetFrame = 0;
  const entries = queuedTypeset;
  queuedTypeset = [];
  applyTypesetToView(entries);
  typesetEditDraft(entries);
}

export function installBindings() {
  connectEditViewport({ keepStill });

  on(EVENTS.CHATS, () => {
    renderChatList();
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
    queuedStreaming.delete(index);
    renderMessage(index, { streaming: false, anchored });
  });

  on(EVENTS.MESSAGE_APPENDED, ({ index }) => {
    if (state.session.view !== 'chat') return;
    const chat = currentChat();
    const message = chat?.messages[index];
    if (message) {
      const follow = !isModelOutput(message) || isPinnedToBottom();
      appendMessageToView(message, index, { follow });
      syncExpandedImage();
    }
  });

  on(EVENTS.EDIT, () => {
    renderInputArea();
    syncEditOverlays();
  });

  on(EVENTS.COMPOSER, () => {
    renderInputArea();
    // The open chat's counts include the images waiting in the composer.
    updateChatStats(state.data.currentChatId);
  });

  on(EVENTS.IMAGES, ({ hash }) => {
    queuedImages.add(hash);
    if (!imagesFrame) imagesFrame = requestAnimationFrame(flushImages);
  });

  on(EVENTS.TYPESET, ({ entries }) => {
    queuedTypeset.push(...entries);
    if (!typesetFrame) typesetFrame = requestAnimationFrame(flushTypeset);
  });

  on(EVENTS.SESSION, () => {
    applyChromeState();
    renderMainView({ ifStale: true });
    updateModelDropdown();
    renderInputArea();
  });

  on(EVENTS.GENERATION, () => {
    renderSendButton();
    renderAttachButton();
    syncTicker(state.runtime.generation.active);
    syncFavicon(state.runtime.generation.active);
  });

  on(EVENTS.CONTEXT, ({ chatId } = {}) => {
    updateChatStats(chatId);
  });

  on(EVENTS.SPEED, ({ chatId } = {}) => {
    updateChatStats(chatId);
  });

  on(EVENTS.MODELS, () => {
    updateModelDropdown();
    renderConnectionForm();
    if (state.session.view === 'settings') renderSettingsView();
  });

  on(EVENTS.SAVE_FAILED, ({ what }) => {
    showNotice(
      `Could not save ${what}. Recent changes may be lost when this page closes: ` +
        'export anything important, and check that the browser has storage left.',
    );
  });

  on(EVENTS.SESSION, renderSettingsEditor);

  return { scrollToMessage };
}

