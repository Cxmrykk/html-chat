import { createEmitter } from './emitter.js';
import { EVENTS } from './events.js';
import * as chatsRepo from '../data/chats-repo.js';
import * as configRepo from '../data/config-repo.js';
import * as prefsRepo from '../data/prefs-repo.js';
import { computeChatStats, isCurrentStats } from '../core/chat-summary.js';

const emitter = createEmitter();
export const on = emitter.on;
export const emit = emitter.emit;

/**
 * State store split by lifecycle:
 *
 *   data    — persisted domain data
 *   session — UI mode (active view, editor drafts, sidebar visibility)
 *   runtime — transient lifecycle state (abort controllers, caches)
 */
export const state = {
  data: {
    config: {},
    chats: [],
    currentChatId: null,
  },

  session: {
    /** 'chat' | 'settings' | 'chats' (the page that searches and manages chats) */
    view: 'chat',
    /**
     * Which page the settings view shows: 'main' (every setting), or one of
     * the model pickers, 'imageModels', 'imageToolModels' or 'modelFilter'.
     */
    settingsPage: 'main',
    sidebarHidden: false,
    titleHidden: false,
    promptHeight: '',
    theme: 'light',
    /** Labels of the chat list's date groups the user has folded (`core/chat-dates.js`). */
    collapsedChatGroups: [],
    /** The chats page's search (`core/chat-search.js`). */
    chatSearch: { query: '', mode: 'text', caseSensitive: false },
    editingMessageIndex: null,
    /**
     * The part of that message being edited: a range of its markdown blocks,
     * `{ start, end }` inclusive (see `core/edit-range.js`), or null while
     * nothing has been picked.
     */
    editingRange: null,
    /**
     * The message's content when the range was picked. Block indices only mean
     * something against that exact text; if the message changes, the range is
     * stale and is not applied.
     */
    editingSource: null,
    /** What the composer was loaded with, to tell an untouched part from an edited one. */
    editingLoaded: null,
    editingThinking: false,
    /**
     * Images pasted or dropped into the composer, waiting to go out with the
     * next message: attachment records (`core/attachments.js`) whose originals
     * are held by `services/images.js`.
     */
    pendingAttachments: [],
    /**
     * The image opened across its attachments area, or null:
     * `{ chatId, index, call, at, hash, scrollTop }`, where `call` is the
     * `"round.call"` key of the tool call that made it, or null for a
     * message's own image (`ui/components/attachments.js`).
     */
    expandedImage: null,
    /** Which setting the settings editor has open. */
    activeSettingKey: null,
    /** Unsaved editor contents, restored when returning to the same key. */
    settingsDraft: null,
    /**
     * The model whose LLM parameters the settings view edits, or null for the
     * defaults every model inherits (see `core/model-params.js`).
     */
    settingsModel: null,
  },

  runtime: {
    /**
     * `phase` is 'idle' | 'thinking' | 'generating' | 'tool'; `tool` names the
     * tool being run during the last of those; `loop` counts the tool rounds
     * completed so far in this turn.
     */
    generation: { active: false, phase: 'idle', tool: null, loop: 0, maxLoops: 0 },
    completionAbort: null,
    /** Discovery status; the list itself is cached in `data.config.models`. */
    models: { loading: false, error: null },
    modelsAbort: null,
  },
};

/* ------------------------------------------------------------------ *
 * Selectors
 * ------------------------------------------------------------------ */

export function currentChat() {
  return state.data.chats.find((chat) => chat.id === state.data.currentChatId) || null;
}

export function findChat(id) {
  return state.data.chats.find((chat) => chat.id === id) || null;
}

/* ------------------------------------------------------------------ *
 * Mutations
 * ------------------------------------------------------------------ */

export function setSession(patch, { silent = false } = {}) {
  Object.assign(state.session, patch);
  if (!silent) emit(EVENTS.SESSION);
}

export function setGeneration(patch) {
  Object.assign(state.runtime.generation, patch);
  emit(EVENTS.GENERATION);
}

export function setModelStatus(patch) {
  Object.assign(state.runtime.models, patch);
  emit(EVENTS.MODELS);
}

/* ------------------------------------------------------------------ *
 * Chat counts
 *
 * The token and image counts the chat lists show are kept on each chat as
 * `chat.stats` (`core/chat-summary.js`) and stored with it, so nothing is
 * counted on load or on a redraw. When a chat's messages change, it is marked
 * stale and counted again a moment later, when the browser is idle, a few
 * chats at a time; `EVENTS.CONTEXT` then says its counts changed. A chat
 * about to be written is counted first, so what is stored is never stale.
 * ------------------------------------------------------------------ */

/** How long after a change a chat is counted again; changes in between are counted once. */
const STATS_DELAY_MS = 300;
/** At most this long per idle slice is spent counting. */
const STATS_BUDGET_MS = 12;

const staleStats = new Set();
let statsTimer = null;

function whenIdle(run) {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 1000 });
  else setTimeout(run, 0);
}

function refreshStats(chat) {
  chat.stats = computeChatStats(chat);
  staleStats.delete(chat.id);
  emit(EVENTS.CONTEXT, { chatId: chat.id });
}

function runStats() {
  statsTimer = null;
  const started = performance.now();
  for (const id of [...staleStats]) {
    if (performance.now() - started > STATS_BUDGET_MS) {
      scheduleStats(0);
      return;
    }
    const chat = findChat(id);
    if (!chat) {
      staleStats.delete(id);
      continue;
    }
    refreshStats(chat);
    // The stored record must carry the new counts too.
    if (!pendingWrites.has(id)) queueWrite(id);
  }
}

function scheduleStats(delay = STATS_DELAY_MS) {
  if (statsTimer !== null) return;
  statsTimer = setTimeout(() => whenIdle(runStats), delay);
}

/**
 * What `chatId` would send changed: its counts are worked out again shortly.
 * Only for changes to its messages; nothing else affects the counts.
 */
export function invalidateContext(chatId = state.data.currentChatId) {
  if (!chatId) return;
  staleStats.add(chatId);
  scheduleStats();
}

/**
 * The counts of a chat as last worked out, or null when it has none yet (a
 * chat from before counts were stored, or an import), in which case it is
 * counted shortly and `EVENTS.CONTEXT` follows.
 */
export function chatStatsOf(chat) {
  if (!chat) return null;
  if (isCurrentStats(chat.stats)) return chat.stats;
  if (!staleStats.has(chat.id)) {
    staleStats.add(chat.id);
    scheduleStats();
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Persistence
 *
 * Writing a chat copies all of it, which for a long chat takes time on the
 * main thread. So a chat is written a moment after it changes, once for any
 * number of changes in between, and never in the middle of a click or a
 * keystroke. Whatever is still waiting is written when the page is hidden or
 * closed (`flushPersistence`). A chat deleted in the meantime is not written.
 * ------------------------------------------------------------------ */

const PERSIST_DELAY_MS = 300;

/** chat id -> the timer of its pending write. */
const pendingWrites = new Map();

function queueWrite(id) {
  if (pendingWrites.has(id)) return;
  pendingWrites.set(
    id,
    setTimeout(() => writeChat(id), PERSIST_DELAY_MS),
  );
}

function writeChat(id) {
  if (!pendingWrites.has(id)) return Promise.resolve();
  clearTimeout(pendingWrites.get(id));
  pendingWrites.delete(id);

  const chat = findChat(id);
  if (!chat) return Promise.resolve();
  if (staleStats.has(id) || !isCurrentStats(chat.stats)) refreshStats(chat);
  return chatsRepo
    .saveChat(chat)
    .catch((error) => console.error(`Could not save chat ${id}:`, error));
}

/** Write every chat waiting to be written, now. */
export function flushPersistence() {
  return Promise.all([...pendingWrites.keys()].map(writeChat));
}

export function persistConfig() {
  return configRepo.saveConfig(state.data.config);
}

export function persistChatIndex() {
  return chatsRepo.saveChatIndex(state.data.chats);
}

/**
 * Stamp a chat with when it last changed (what Auto-Purge goes by), and save
 * it shortly. Resolves at once: the write is queued, not awaited.
 */
export function persistChat(id = state.data.currentChatId) {
  const chat = findChat(id);
  if (!chat) return Promise.resolve();
  chat.updatedAt = Date.now();
  queueWrite(id);
  return Promise.resolve();
}

export function persistPrefs() {
  return prefsRepo.savePrefs({
    sidebarHidden: state.session.sidebarHidden,
    titleHidden: state.session.titleHidden,
    promptHeight: state.session.promptHeight,
    currentChatId: state.data.currentChatId,
    theme: state.session.theme,
  });
}

/** Chat content plus its index entry. */
export async function persistCurrentChat() {
  await persistChat();
  await persistChatIndex();
}
