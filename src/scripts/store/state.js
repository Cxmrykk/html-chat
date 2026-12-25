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
    /** 'chat' | 'settings' | 'chats' */
    view: 'chat',
    /**
     * Which page the settings view shows: 'main', or one of the model
     * pickers ('imageModels', 'imageToolModels', 'videoModels',
     * 'videoToolModels', 'modelFilter').
     */
    settingsPage: 'main',
    sidebarHidden: false,
    chatHidden: false,
    promptHeight: '',
    theme: 'light',
    collapsedChatGroups: [],
    chatSearch: { query: '', mode: 'text', caseSensitive: false },
    /**
     * The named chat that shows its counts instead of its name, because the
     * user is changing what it would send (Counts While Editing), or null.
     */
    revealStatsChatId: null,
    editingMessageIndex: null,
    editingRange: null,
    editingSource: null,
    editingLoaded: null,
    editingThinking: false,
    pendingAttachments: [],
    expandedImage: null,
    activeSettingKey: null,
    settingsDraft: null,
    settingsModel: null,
  },

  runtime: {
    generation: { active: false, phase: 'idle', tool: null, loop: 0, maxLoops: 0 },
    completionAbort: null,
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
 * The counts are kept on each chat as `chat.stats` and stored with it. When
 * a chat's messages change, it is marked stale and counted again a moment
 * later, when the browser is idle; `EVENTS.CONTEXT` then says its counts
 * changed. A chat about to be written is counted first.
 * ------------------------------------------------------------------ */

const STATS_DELAY_MS = 300;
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
    if (!pendingWrites.has(id)) queueWrite(id);
  }
}

function scheduleStats(delay = STATS_DELAY_MS) {
  if (statsTimer !== null) return;
  statsTimer = setTimeout(() => whenIdle(runStats), delay);
}

export function invalidateContext(chatId = state.data.currentChatId) {
  if (!chatId) return;
  staleStats.add(chatId);
  scheduleStats();
}

export function chatStatsOf(chat) {
  if (!chat) return null;
  if (isCurrentStats(chat.stats)) return chat.stats;
  if (!staleStats.has(chat.id)) {
    staleStats.add(chat.id);
    scheduleStats();
  }
  return null;
}

/**
 * A chat's counts, worked out now if they are missing or stale, for what
 * cannot wait (Auto-Purge's size rule). Newly counted stats are stored.
 */
export function ensureChatStats(chat) {
  if (!chat) return null;
  if (!isCurrentStats(chat.stats) || staleStats.has(chat.id)) {
    refreshStats(chat);
    queueWrite(chat.id);
  }
  return chat.stats;
}

/* ------------------------------------------------------------------ *
 * Persistence
 *
 * Nothing on screen ever waits for storage. Every `persist*` function only
 * queues a write and resolves at once, so a caller that awaits one goes on
 * within the same frame. The write happens after the page has painted, reads
 * the state as it is by then, and so covers every change made meanwhile.
 *
 * A write that fails is announced with `EVENTS.SAVE_FAILED`: the user has
 * already seen the change take effect, and must hear that it will not last.
 * `flushPersistence` starts everything still queued, for a page going away.
 * ------------------------------------------------------------------ */

/** Chats change often while a reply is worked on, and are large. */
const CHAT_DELAY_MS = 300;
/** Long enough to paint first, short enough that little is ever at risk. */
const SAVE_DELAY_MS = 50;

/** Chat id -> the timer of its queued write. */
const pendingWrites = new Map();
/** Name -> { timer, run }, for everything that is not a chat. */
const pendingSaves = new Map();

function reportFailure(what, error) {
  console.error(`Could not save ${what}:`, error);
  emit(EVENTS.SAVE_FAILED, { what });
}

function queueWrite(id) {
  if (pendingWrites.has(id)) return;
  pendingWrites.set(
    id,
    setTimeout(() => whenIdle(() => writeChat(id)), CHAT_DELAY_MS),
  );
}

function writeChat(id) {
  if (!pendingWrites.has(id)) return Promise.resolve();
  clearTimeout(pendingWrites.get(id));
  pendingWrites.delete(id);

  const chat = findChat(id);
  if (!chat) return Promise.resolve();
  if (staleStats.has(id) || !isCurrentStats(chat.stats)) refreshStats(chat);
  return chatsRepo.saveChat(chat).catch((error) => reportFailure('a chat', error));
}

function queueSave(what, run) {
  if (!pendingSaves.has(what)) {
    pendingSaves.set(what, { run, timer: setTimeout(() => runSave(what), SAVE_DELAY_MS) });
  }
  return Promise.resolve();
}

function runSave(what) {
  const save = pendingSaves.get(what);
  if (!save) return Promise.resolve();
  clearTimeout(save.timer);
  pendingSaves.delete(what);
  return save.run().catch((error) => reportFailure(what, error));
}

export function flushPersistence() {
  return Promise.all([
    ...[...pendingSaves.keys()].map(runSave),
    ...[...pendingWrites.keys()].map(writeChat),
  ]);
}

export function persistConfig() {
  return queueSave('your settings', () => configRepo.saveConfig(state.data.config));
}

export function persistChatIndex() {
  return queueSave('the chat list', () => chatsRepo.saveChatIndex(state.data.chats));
}

export function persistChat(id = state.data.currentChatId) {
  const chat = findChat(id);
  if (!chat) return Promise.resolve();
  chat.updatedAt = Date.now();
  queueWrite(id);
  return Promise.resolve();
}

export function persistPrefs() {
  return queueSave('your preferences', () =>
    prefsRepo.savePrefs({
      sidebarHidden: state.session.sidebarHidden,
      chatHidden: state.session.chatHidden,
      promptHeight: state.session.promptHeight,
      currentChatId: state.data.currentChatId,
      theme: state.session.theme,
    }),
  );
}

export async function persistCurrentChat() {
  await persistChat();
  await persistChatIndex();
}
