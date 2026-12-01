import { EVENTS } from '../store/events.js';
import {
  state,
  emit,
  findChat,
  currentChat,
  setGeneration,
  invalidateContext,
  ensureChatStats,
  persistChat,
  persistCurrentChat,
  persistPrefs,
} from '../store/state.js';
import * as chatsRepo from '../data/chats-repo.js';
import { requestCompletion } from './api/completions.js';
import { toolSchemasFor, runToolCall, offersImageTools } from './tools/index.js';
import { wireImages, sendsGeneratedImages } from './images.js';
import { passesModelFilter, capabilitiesFor, isMediaModel } from './models.js';
import { startSpeed, sampleSpeed, resetSpeedRequest, pauseSpeed, stopSpeed } from './speed.js';
import { syncVideoFrames } from './video-frames.js';
import { videoJobState } from './video-generation.js';
import { buildApiMessages } from '../core/tool-calls.js';
import { normalizeRoundReasoning } from '../core/reasoning.js';
import { normalizeChat } from '../core/chats.js';
import { chatsToPurge, chatsToPurgeBySize } from '../core/chat-retention.js';
import { computeChatStats } from '../core/chat-summary.js';
import { capabilitySourceLabel } from '../core/capabilities.js';
import {
  attachmentsOf,
  normalizeAttachment,
  normalizeAttachments,
  turnImagesBefore,
  isVideo,
} from '../core/attachments.js';
import { GLOBAL_SETTINGS } from '../core/settings-schema.js';
import { isThinking, isPreamble, THINKING_ROLE } from '../core/roles.js';
import {
  roundsOf,
  callAt,
  roundHasOutput,
  hasOutput,
  isCollapsible,
  turnReasoning,
} from '../core/thinking.js';
import { pickInteger, pickBoolean, pickNumber } from '../core/values.js';

/**
 * Chat lifecycle and the send / tool-call loop. The chat always talks to a
 * text model; image and video models are reached only through their tools.
 *
 * Opening, creating and deleting chats render first and save afterwards, so
 * the screen never waits on storage.
 */

const IDLE = { active: false, phase: 'idle', tool: null, loop: 0, maxLoops: 0 };

const MB = 1024 * 1024;

function syncFramesQuietly(chatId) {
  syncVideoFrames(chatId).catch((error) => console.error('Could not extract video frames:', error));
}

/* ------------------------------------------------------------------ *
 * Chat CRUD
 * ------------------------------------------------------------------ */

export async function createChat() {
  const id = Date.now().toString();
  const chat = { id, messages: [] };
  chat.stats = computeChatStats(chat);
  state.data.chats.unshift(chat);
  state.data.currentChatId = id;
  emit(EVENTS.CHATS);
  emit(EVENTS.MESSAGES);
  await persistCurrentChat();
  await persistPrefs();
  return id;
}

/**
 * Opening a chat changes nothing in it, so its counts stand. Its videos'
 * frames are brought in line with the settings, now that it is on screen.
 */
export async function openChat(id) {
  state.data.currentChatId = id;
  emit(EVENTS.CHATS);
  emit(EVENTS.MESSAGES);
  syncFramesQuietly(id);
  await persistPrefs();
}

/**
 * Delete the chats named in `ids`. If the open chat is among them, the newest
 * remaining one opens instead. Resolves with how many were deleted.
 */
export async function removeChats(ids) {
  const doomed = new Set(ids);
  const before = state.data.chats.length;
  state.data.chats = state.data.chats.filter((chat) => !doomed.has(chat.id));
  const removed = before - state.data.chats.length;
  if (!removed) return 0;

  for (const id of doomed) stopSpeed(id);
  const reopened = doomed.has(state.data.currentChatId);
  if (reopened) {
    state.data.currentChatId = state.data.chats.length ? state.data.chats[0].id : null;
  }
  emit(EVENTS.CHATS);
  if (reopened) emit(EVENTS.MESSAGES);
  await chatsRepo.deleteChats([...doomed], state.data.chats);
  await persistPrefs();
  return removed;
}

export function removeChat(id) {
  return removeChats([id]);
}

/**
 * Name a chat, or with an empty `name`, take its name away. A named chat
 * shows its name in the sidebar, and is kept by Auto-Purge and Reset Chats.
 */
export async function renameChat(id, name) {
  const chat = findChat(id);
  if (!chat) return;
  const trimmed = String(name ?? '').trim();
  if (trimmed) chat.name = trimmed;
  else delete chat.name;
  await persistChat(id);
  emit(EVENTS.CHATS);
}

/**
 * A fork taken mid-turn copies a thinking message that is still counting or a
 * call that is still running. Nothing will ever finish them in the copy, so
 * the copy goes through `normalizeChat`, which settles them as interrupted.
 * The fork is unnamed, whatever the original is called.
 */
export async function forkChat(messageIndex) {
  const chat = currentChat();
  if (!chat) return;

  const id = Date.now().toString();
  const fork = normalizeChat({
    id,
    messages: JSON.parse(JSON.stringify(chat.messages.slice(0, messageIndex + 1))),
  });
  delete fork.stats;
  fork.stats = computeChatStats(fork);
  state.data.chats.unshift(fork);
  state.data.currentChatId = id;

  emit(EVENTS.CHATS);
  emit(EVENTS.MESSAGES);
  syncFramesQuietly(id);
  await persistCurrentChat();
  await persistPrefs();
}

/* ------------------------------------------------------------------ *
 * Auto-Purge
 * ------------------------------------------------------------------ */

/** The Auto-Purge Days setting; 0 is off. */
export function purgeDays() {
  return Math.max(
    0,
    pickNumber(0, state.data.config.autoPurgeDays, GLOBAL_SETTINGS.autoPurgeDays.default),
  );
}

/** The Auto-Purge Size setting, in bytes; 0 is off. */
export function purgeMaxBytes() {
  return (
    Math.max(
      0,
      pickNumber(0, state.data.config.autoPurgeMaxMB, GLOBAL_SETTINGS.autoPurgeMaxMB.default),
    ) * MB
  );
}

/** What Auto-Purge deletes, in words, for a confirmation. */
export function purgeRulesText() {
  const parts = [];
  const days = purgeDays();
  const mb = purgeMaxBytes() / MB;
  if (days > 0) parts.push(`chats unchanged for more than ${days} day(s)`);
  if (mb > 0) parts.push(`the oldest chats while all chats hold more than ${mb} MB`);
  return parts.join(', and ') || 'nothing';
}

function chatBytes(chat) {
  return ensureChatStats(chat)?.bytes || 0;
}

/**
 * The chats Auto-Purge would delete now: those too old (the open chat kept
 * unless `keepCurrent` is off), then, of what is left, the oldest while the
 * chats are too large (the open chat always kept).
 */
export function purgeCandidates({ keepCurrent = true } = {}) {
  const current = state.data.currentChatId;
  const byAge = chatsToPurge(state.data.chats, purgeDays(), {
    keep: keepCurrent && current ? [current] : [],
  });
  const aged = new Set(byAge);
  const bySize = chatsToPurgeBySize(
    state.data.chats.filter((chat) => !aged.has(chat)),
    purgeMaxBytes(),
    { keep: current ? [current] : [], sizeOf: chatBytes },
  );
  return [...byAge, ...bySize];
}

/** Delete what Auto-Purge would. Resolves with how many were deleted. */
export async function purgeOldChats(options) {
  const doomed = purgeCandidates(options);
  return doomed.length ? removeChats(doomed.map((chat) => chat.id)) : 0;
}

function purgeAfterTurn() {
  purgeOldChats().catch((error) => console.error('Auto-Purge failed:', error));
}

/* ------------------------------------------------------------------ *
 * Messages
 * ------------------------------------------------------------------ */

export async function appendMessage(message, { chatId = state.data.currentChatId } = {}) {
  const chat = findChat(chatId);
  if (!chat) return -1;
  chat.messages.push(message);
  const index = chat.messages.length - 1;
  invalidateContext(chatId);
  await persistChat(chatId);
  if (chatId === state.data.currentChatId) emit(EVENTS.MESSAGE_APPENDED, { index });
  return index;
}

export async function updateMessage(index, patch) {
  const chat = currentChat();
  if (!chat || !chat.messages[index]) return;
  Object.assign(chat.messages[index], patch);
  invalidateContext();
  await persistChat();
  emit(EVENTS.MESSAGE, { index });
}

/**
 * Expand or collapse a thinking message. Purely presentational: what is sent
 * does not depend on it, so the counts are untouched, and the repaint is
 * `anchored` so the view does not scroll away from the box just clicked.
 */
export async function setCollapsed(index, collapsed) {
  const chat = currentChat();
  const message = chat?.messages[index];
  if (!isCollapsible(message)) return;
  message.collapsed = collapsed;
  emit(EVENTS.MESSAGE, { index, anchored: true });
  await persistChat();
}

/**
 * Expand or collapse one call in a thinking message, by its `"round.call"`
 * position (`core/thinking.js`).
 */
export async function toggleCallCollapsed(index, key) {
  const chat = currentChat();
  const call = callAt(chat?.messages[index], key);
  if (!call) return;
  // Collapsed unless explicitly opened, so anything but `false` opens.
  call.collapsed = call.collapsed === false;
  emit(EVENTS.MESSAGE, { index, anchored: true });
  await persistChat();
}

export async function deleteMessage(index) {
  const chat = currentChat();
  if (!chat) return;
  chat.messages.splice(index, 1);
  invalidateContext();
  await persistChat();
  emit(EVENTS.MESSAGES);
}

export async function truncateMessages(length) {
  const chat = currentChat();
  if (!chat) return;
  chat.messages.length = Math.max(0, length);
  invalidateContext();
  await persistChat();
  emit(EVENTS.MESSAGES_TRUNCATED, { length: chat.messages.length });
}

/* ------------------------------------------------------------------ *
 * Attachments
 *
 * Every change repaints the row `anchored`, so adding, removing or moving an
 * image while editing never scrolls the transcript away from it.
 * ------------------------------------------------------------------ */

/** A message that may carry attachments: anything but a thinking message. */
function attachableMessage(index) {
  const message = currentChat()?.messages[index];
  return message && !isThinking(message) ? message : null;
}

async function afterAttachmentChange(index) {
  invalidateContext();
  emit(EVENTS.MESSAGE, { index, anchored: true });
  await persistChat();
}

/** Append images to a message, and open its attachments so they show. */
export async function addAttachments(index, records) {
  const message = attachableMessage(index);
  const list = normalizeAttachments(records);
  if (!message || !list.length) return;
  message.attachments = [...attachmentsOf(message), ...list];
  message.attachmentsOpen = true;
  await afterAttachmentChange(index);
}

export async function removeAttachment(index, at) {
  const message = attachableMessage(index);
  const list = attachmentsOf(message);
  if (!message || !list[at]) return;
  const next = list.filter((_, i) => i !== at);
  if (next.length) {
    message.attachments = next;
  } else {
    delete message.attachments;
    delete message.attachmentsOpen;
  }
  await afterAttachmentChange(index);
}

/**
 * Move an image from position `from` to position `to`. The order is the one
 * they are shown and sent in.
 */
export async function moveAttachment(index, from, to) {
  const message = attachableMessage(index);
  const list = [...attachmentsOf(message)];
  if (!message || !list[from] || !Number.isInteger(to)) return;
  if (to < 0 || to >= list.length || to === from) return;

  const [moved] = list.splice(from, 1);
  list.splice(to, 0, moved);
  message.attachments = list;
  await afterAttachmentChange(index);
}

/** Put a different image in an attachment's place, for good. */
export async function replaceAttachment(index, at, record) {
  const message = attachableMessage(index);
  const list = attachmentsOf(message);
  const replacement = normalizeAttachment(record);
  if (!message || !list[at] || !replacement) return;
  message.attachments = list.map((attachment, i) => (i === at ? replacement : attachment));
  await afterAttachmentChange(index);
}

/** Open or close a message's attachments. Presentational, like `setCollapsed`. */
export async function setAttachmentsOpen(index, open) {
  const message = attachableMessage(index);
  if (!message || !attachmentsOf(message).length) return;
  if (open) message.attachmentsOpen = true;
  else delete message.attachmentsOpen;
  emit(EVENTS.MESSAGE, { index, anchored: true });
  await persistChat();
}

/* ------------------------------------------------------------------ *
 * Sending
 * ------------------------------------------------------------------ */

/**
 * The transcript side of one submission, across all of its tool rounds.
 *
 * Everything the model does before its answer lives in thinking messages:
 * one round per request, each holding the reasoning streamed during it and
 * the calls themselves with their results. A thinking message is mounted the
 * moment the first request goes out, and its header counts how long the user
 * has been waiting until the model starts writing. A retried turn resumes
 * the thinking message the transcript ends with.
 *
 * Text in a round cannot be told apart from the answer until the round either
 * calls a tool or ends. It is shown as an assistant message straight away;
 * if calls follow, it becomes the round's preamble and the calls start a new
 * thinking message after it. Text after a round's calls stays in the round.
 *
 * A thinking message that never received anything is removed when the answer
 * starts or the turn ends. Every box and preamble the turn makes is marked
 * `active` until the turn ends, which keeps their buttons hidden.
 *
 * When a call returns a video, its frames are extracted right away (Attach
 * First / Last Frame), so the next request can send them back. When the
 * turn ends, the answer that closes it is given copies of every image and
 * video the turn's calls made, opened.
 *
 * How fast text arrives is measured for the whole turn (`services/speed.js`)
 * and shown in place of the chat's label in the sidebar.
 *
 * Messages are held by reference and their index is looked up when emitting,
 * so deleting or truncating mid-stream cannot redirect writes. A chat the
 * user has navigated away from stays silent.
 */
function createTurn(chat, chatId, { resume = null } = {}) {
  const isVisible = () => chatId === state.data.currentChatId;
  const isMounted = (message) => Boolean(message) && chat.messages.includes(message);
  const collapseByDefault = pickBoolean(
    true,
    state.data.config.collapseThinking,
    GLOBAL_SETTINGS.collapseThinking.default,
  );

  /** The thinking message this turn's work goes into. */
  let work = resume;
  /** Set when the turn itself removed `work` (it was empty when the answer began). */
  let detached = false;
  /** Every round this turn started, for settling calls that never returned. */
  const turnRounds = [];
  /** Every box and preamble this turn marked active, to release when it ends. */
  const owned = new Set();

  // Per-round state, reset by `startRound`.
  let round = null;
  let assistant = null;
  let replying = false;
  let roundModel = '';
  let replay = null;
  let shownThought = '';

  const repaint = (message, streaming) => {
    const index = chat.messages.indexOf(message);
    if (index !== -1 && isVisible()) emit(EVENTS.MESSAGE, { index, streaming });
  };

  /** After a change that moves indices: re-render the transcript and save. */
  const refresh = () => {
    invalidateContext(chatId);
    if (isVisible()) emit(EVENTS.MESSAGES);
    persistChat(chatId);
  };

  const append = (message) => {
    chat.messages.push(message);
    invalidateContext(chatId);
    if (isVisible()) emit(EVENTS.MESSAGE_APPENDED, { index: chat.messages.length - 1 });
    persistChat(chatId);
  };

  const freshWork = (rounds = []) => {
    const box = {
      role: THINKING_ROLE,
      rounds,
      startedAt: Date.now(),
      collapsed: collapseByDefault,
      active: true,
    };
    owned.add(box);
    return box;
  };

  const isWaiting = () => Boolean(work) && !Number.isFinite(work.seconds);

  /** Stamp how long the wait lasted. Idempotent until the clock resumes. */
  const stampWait = () => {
    if (!work || Number.isFinite(work.seconds)) return;
    const startedAt = Number.isFinite(work.startedAt) ? work.startedAt : Date.now();
    work.seconds = (Date.now() - startedAt) / 1000;
  };

  const reclaimWork = () => {
    if (!detached) work = freshWork([round]);
    else owned.add(work);
    detached = false;
  };

  const mergeCalls = (toolCalls) => {
    let changed = false;
    toolCalls.forEach((incoming, i) => {
      const existing = round.calls[i];
      if (!existing) {
        round.calls.push({
          id: incoming.id,
          name: incoming.name,
          arguments: incoming.arguments,
          status: 'pending',
          collapsed: true,
        });
        changed = true;
        return;
      }
      if (
        existing.id !== incoming.id ||
        existing.name !== incoming.name ||
        existing.arguments !== incoming.arguments
      ) {
        existing.id = incoming.id;
        existing.name = incoming.name;
        existing.arguments = incoming.arguments;
        changed = true;
      }
    });
    return changed;
  };

  const applyReasoning = (thought) => {
    let text = thought;
    if (shownThought && thought) {
      text = thought.startsWith(shownThought) ? thought.slice(shownThought.length).trim() : thought;
    }
    if (!text || round.thinking === text) return;
    const wasCollapsible = isCollapsible(work);
    round.thinking = text;
    repaint(work, wasCollapsible);
  };

  const startAfterPreamble = (toolCalls) => {
    stampWait();
    assistant.preamble = true;
    assistant.active = true;
    owned.add(assistant);
    repaint(assistant, false);

    shownThought = round.thinking;
    if (work && !roundHasOutput(round)) {
      const at = work.rounds.indexOf(round);
      if (at !== -1) work.rounds.splice(at, 1);
    }

    round = { thinking: '', calls: [], continues: true };
    turnRounds.push(round);
    work = freshWork([round]);
    detached = false;
    mergeCalls(toolCalls);
    append(work);
  };

  const applyContent = (content) => {
    if (!content) return;

    if (round.calls.length) {
      if (assistant) {
        if (assistant.content !== content) {
          assistant.content = content;
          repaint(assistant, true);
        }
        return;
      }
      if (round.text !== content) {
        const wasCollapsible = isCollapsible(work);
        round.text = content;
        round.trailing = true;
        repaint(work, wasCollapsible);
      }
      return;
    }

    if (!assistant) {
      stampWait();
      assistant = { role: 'assistant', content };

      const index = chat.messages.indexOf(work);
      if (index !== -1 && !hasOutput(work)) {
        chat.messages.splice(index, 1);
        detached = true;
        owned.delete(work);
        chat.messages.push(assistant);
        refresh();
        return;
      }

      if (index !== -1) repaint(work, false);
      append(assistant);
      return;
    }

    if (assistant.content !== content) {
      assistant.content = content;
      repaint(assistant, true);
    }
  };

  const applyToolCalls = (toolCalls) => {
    if (!toolCalls.length) return;

    if (round.calls.length) {
      if (mergeCalls(toolCalls)) repaint(work, true);
      return;
    }

    if (assistant) {
      startAfterPreamble(toolCalls);
      return;
    }

    mergeCalls(toolCalls);

    if (!isMounted(work)) {
      reclaimWork();
      append(work);
      return;
    }
    repaint(work, false);
  };

  const attachTurnImages = () => {
    for (let i = chat.messages.length - 1; i >= 0; i--) {
      const message = chat.messages[i];
      if (message?.role === 'user') return null;
      if (message?.role !== 'assistant' || isPreamble(message)) continue;

      const own = attachmentsOf(message);
      const known = new Set(own.map((attachment) => attachment.hash));
      const added = turnImagesBefore(chat.messages, i).filter(
        (attachment) => !known.has(attachment.hash),
      );
      if (!added.length) return null;

      message.attachments = [...own, ...added];
      message.attachmentsOpen = true;
      return message;
    }
    return null;
  };

  return {
    startRound(model = '') {
      if (!isMounted(work)) {
        work = freshWork();
        detached = false;
        append(work);
      } else if (!work.active) {
        const elapsed = Number.isFinite(work.seconds) ? work.seconds : 0;
        work.startedAt = Date.now() - elapsed * 1000;
        delete work.seconds;
        delete work.outcome;
        work.active = true;
        owned.add(work);
        repaint(work, false);
      }

      round = { thinking: '', calls: [] };
      work.rounds.push(round);
      turnRounds.push(round);

      assistant = null;
      replying = false;
      roundModel = model;
      replay = null;
      shownThought = '';
      resetSpeedRequest(chatId);
    },

    /** Apply everything accumulated so far this round. Safe to call repeatedly with the same reply. */
    apply({ thinking: thought = '', content = '', toolCalls = [], replay: latest = null } = {}) {
      if (latest) replay = latest;

      // Everything the model wrote this request, for the speed shown in the sidebar.
      const produced =
        thought.length +
        content.length +
        toolCalls.reduce(
          (sum, call) => sum + (call.arguments?.length || 0) + (call.name?.length || 0),
          0,
        );
      if (produced > 0) sampleSpeed(chatId, produced);

      applyReasoning(thought);
      if (!replying && (content || toolCalls.length)) {
        replying = true;
        setGeneration({ phase: 'generating' });
      }
      applyContent(content);
      applyToolCalls(toolCalls);
    },

    async settleRound() {
      pauseSpeed(chatId);

      if (round.calls.length) {
        const reasoning = normalizeRoundReasoning({ model: roundModel, ...(replay || {}) });
        if (reasoning) round.reasoning = reasoning;
        else delete round.reasoning;
      }

      if (!roundHasOutput(round)) {
        const at = work.rounds.indexOf(round);
        if (at !== -1) work.rounds.splice(at, 1);
      }

      if (isMounted(work)) repaint(work, false);
      if (assistant) repaint(assistant, false);
      invalidateContext(chatId);
      await persistChat(chatId);
    },

    roundCalls() {
      return round ? round.calls : [];
    },

    roundHasOutput() {
      return Boolean(assistant || round?.calls.length);
    },

    /**
     * Run one call of the current round. `execute(onJob)` resolves with
     * `{ content, failed, attachments }` and rejects only on the user's
     * abort. `onJob` lets a long-running tool (a video job) report where it
     * stands: kept on the call as `videoJob`, shown in its header, and
     * stored, so a reload can pick the job up again. A video the call
     * returns has its frames extracted before the next request goes out.
     */
    async runCall(call, execute) {
      const holder = () =>
        chat.messages.find((message) =>
          roundsOf(message).some((entry) => Array.isArray(entry.calls) && entry.calls.includes(call)),
        );

      call.status = 'running';
      call.startedAt = Date.now();
      const before = holder();
      if (before) repaint(before, false);

      const onJob = (job) => {
        if (!job || typeof job.id !== 'string') return;
        call.videoJob = videoJobState(job, call.videoJob || {});
        const current = holder();
        if (current) repaint(current, false);
        persistChat(chatId);
      };

      const outcome = await execute(onJob);

      call.result = outcome.content;
      call.status = outcome.failed ? 'error' : 'done';
      call.seconds = (Date.now() - call.startedAt) / 1000;
      if (call.videoJob && !outcome.failed) {
        call.videoJob = { ...call.videoJob, status: 'completed', progress: 100 };
      }
      const images = normalizeAttachments(outcome.attachments);
      if (images.length) call.attachments = images;
      else delete call.attachments;
      invalidateContext(chatId);
      const after = holder();
      if (after) repaint(after, false);
      await persistChat(chatId);

      if (images.some(isVideo)) {
        // Frames now, so Send Generated Images can send them with the next request.
        await syncVideoFrames(chatId).catch((error) =>
          console.error('Could not extract video frames:', error),
        );
      }
    },

    async finish(outcome = null) {
      const now = Date.now();
      stopSpeed(chatId);

      for (const entry of turnRounds) {
        for (const call of entry.calls) {
          if (call.status !== 'pending' && call.status !== 'running') continue;
          if (call.status === 'running' && Number.isFinite(call.startedAt)) {
            call.seconds = (now - call.startedAt) / 1000;
          }
          call.status = outcome === 'stopped' ? 'stopped' : 'skipped';
        }
      }

      if (work) {
        const endedWaiting = isWaiting();
        if (outcome && endedWaiting && roundHasOutput(round)) round.outcome = outcome;
        stampWait();
        if (outcome && endedWaiting) work.outcome = outcome;
      }

      let removed = false;
      for (const message of owned) {
        delete message.active;
        const index = chat.messages.indexOf(message);
        if (index !== -1 && isThinking(message) && !hasOutput(message)) {
          chat.messages.splice(index, 1);
          removed = true;
        }
      }

      const answer = attachTurnImages();

      if (removed) {
        if (isVisible()) emit(EVENTS.MESSAGES);
      } else {
        for (const message of owned) repaint(message, false);
        if (answer) repaint(answer, false);
      }

      invalidateContext(chatId);
      await persistChat(chatId);
      // Frames of any video the turn made, per Attach First / Last Frame.
      syncFramesQuietly(chatId);
    },
  };
}

export function abortGeneration() {
  state.runtime.completionAbort?.abort();
  state.runtime.completionAbort = null;
  setGeneration(IDLE);
}

function appendStopped(chatId) {
  return appendMessage({ role: 'error', content: '*[Stopped by user]*' }, { chatId });
}

function releaseRuntime(controller, chatId) {
  const current = state.runtime.completionAbort;
  if (current === controller || current === null) {
    state.runtime.completionAbort = null;
    setGeneration(IDLE);
  }
  invalidateContext(chatId);
}

async function apiMessagesFor(chat, model, carriedReasoning = '') {
  const sendGenerated = sendsGeneratedImages();
  const images = await wireImages(chat.messages, { generated: sendGenerated });
  return buildApiMessages(chat.messages, {
    model,
    echoField: String(state.data.config.reasoningEchoField ?? '').trim(),
    images,
    carriedReasoning,
    sendGenerated,
    labelImages: offersImageTools(model),
  });
}

/** Whether a built payload carries any image part. */
function hasImageParts(payload) {
  return payload.some(
    (message) =>
      Array.isArray(message.content) && message.content.some((part) => part?.type === 'image_url'),
  );
}

function isEmptyReply(reply) {
  return !reply?.thinking && !reply?.content && !reply?.toolCalls?.length;
}

/** What to do about images a model cannot see. */
function imageHint() {
  return sendsGeneratedImages()
    ? 'Turn off Send Generated Images, or pick a model that accepts images.'
    : 'Remove the images, or pick a model that accepts images.';
}

/**
 * One request to the API, streamed into the turn. Resolves with whether the
 * user stopped it; the round is given its final render and saved before any
 * failure is rethrown.
 *
 * Images sent to a model that cannot see them are a hard error, never a
 * silent empty answer: refused up front when the endpoint reported the model
 * has no vision, and an error when a request carrying images comes back with
 * nothing at all.
 */
async function requestRound({ turn, chat, chatId, signal, forceAnswer, carriedReasoning }) {
  const model = state.data.config.lastModel;
  turn.startRound(model);

  let reply = { thinking: '', content: '', toolCalls: [], replay: null };
  let aborted = false;
  let failure = null;
  let sentImages = false;

  try {
    const messages = await apiMessagesFor(chat, model, carriedReasoning);
    sentImages = hasImageParts(messages);
    const caps = capabilitiesFor(model);
    if (sentImages && caps.vision === false) {
      throw new Error(
        `"${model}" does not accept images (as reported by ${capabilitySourceLabel(caps.source)}), ` +
          `but this request carries some. ${imageHint()}`,
      );
    }
    reply = await requestCompletion({
      config: state.data.config,
      model,
      messages,
      tools: toolSchemasFor(model),
      forceAnswer,
      signal,
      onDelta: turn.apply,
    });
    turn.apply(reply);
  } catch (error) {
    if (error.name === 'AbortError') aborted = true;
    else failure = error;
  }

  if (!failure && !aborted && sentImages && isEmptyReply(reply) && !turn.roundHasOutput()) {
    failure = new Error(
      `"${model}" returned an empty reply to a request carrying images: it most likely cannot see images. ${imageHint()}`,
    );
  }

  await turn.settleRound();
  if (failure) throw failure;

  if (!aborted && !turn.roundHasOutput()) {
    await appendMessage({ role: 'assistant', content: reply.content }, { chatId });
  }

  return { aborted };
}

/**
 * Run the model until it answers without asking for a tool. Each round is
 * one request; calls run in order, never in parallel. After `maxToolRounds`
 * the model is asked to answer without tools. One abort controller and one
 * cleanup for the whole turn, pinned to `chatId`.
 */
async function runTurns(chatId, { carryReasoning = false } = {}) {
  const chat = findChat(chatId);
  if (!chat) return;

  const controller = new AbortController();
  const { signal } = controller;
  state.runtime.completionAbort = controller;
  startSpeed(chatId);

  const config = state.data.config;
  const maxRounds = Math.max(
    1,
    pickInteger(10, config.maxToolRounds, GLOBAL_SETTINGS.maxToolRounds.default),
  );
  const keepThinking =
    carryReasoning &&
    pickBoolean(true, config.retryKeepsThinking, GLOBAL_SETTINGS.retryKeepsThinking.default);
  const carriedReasoning = keepThinking ? turnReasoning(chat.messages) : '';

  const last = chat.messages[chat.messages.length - 1];
  const turn = createTurn(chat, chatId, { resume: isThinking(last) ? last : null });
  let outcome = null;

  try {
    for (let round = 0; ; round++) {
      setGeneration({
        active: true,
        phase: 'thinking',
        tool: null,
        loop: round,
        maxLoops: maxRounds,
      });

      const lastRound = round >= maxRounds;
      const { aborted } = await requestRound({
        turn,
        chat,
        chatId,
        signal,
        forceAnswer: lastRound,
        carriedReasoning,
      });

      if (aborted) {
        outcome = 'stopped';
        await appendStopped(chatId);
        return;
      }

      const calls = turn.roundCalls();
      if (!calls.length) return;

      if (lastRound) {
        outcome = 'failed';
        await appendMessage(
          {
            role: 'error',
            content: `**System Error:** Maximum tool rounds (${maxRounds}) reached.`,
          },
          { chatId },
        );
        return;
      }

      for (const call of calls) {
        setGeneration({ phase: 'tool', tool: call.name });
        await turn.runCall(call, (onJob) => runToolCall(call, { signal, chatId, onJob }));
        if (signal.aborted) {
          outcome = 'stopped';
          await appendStopped(chatId);
          return;
        }
      }
    }
  } catch (error) {
    if (error.name === 'AbortError') {
      outcome = 'stopped';
      await appendStopped(chatId);
    } else {
      outcome = 'failed';
      await appendMessage(
        { role: 'error', content: `**Error:**\n\n${error.message}` },
        { chatId },
      );
    }
  } finally {
    try {
      await turn.finish(outcome);
    } catch (error) {
      console.error('Could not settle the turn:', error);
    }
    stopSpeed(chatId);
    releaseRuntime(controller, chatId);
  }
}

/** Throw when no request can be made: no key, no model, a media model, or one the filter hides. */
function assertCanRequest() {
  const config = state.data.config;
  if (!config.key) {
    throw new Error('Please enter your API key in the settings first.');
  }
  if (!config.lastModel) {
    throw new Error('No model selected. Check the connection settings, or add one under Extra Models.');
  }
  if (isMediaModel(config.lastModel)) {
    throw new Error(
      `"${config.lastModel}" is identified as an image or video model: it is used only by the tools. Pick a chat model.`,
    );
  }
  if (!passesModelFilter(config.lastModel)) {
    throw new Error(
      `"${config.lastModel}" is hidden by Filter Models. Pick another model, or change the filter in the settings.`,
    );
  }
}

/**
 * Append the user's message, with any images, and run the model's turn. A
 * message may be images alone. `skipApi` appends the message without calling
 * the API at all.
 */
export async function sendMessage({ text = '', attachments = [], skipApi = false } = {}) {
  const trimmed = text.trim();
  const images = normalizeAttachments(attachments);
  if (!trimmed && !images.length) return;

  if (!skipApi) assertCanRequest();
  if (!state.data.currentChatId) await createChat();

  await appendMessage({
    role: 'user',
    content: trimmed,
    ...(images.length ? { attachments: images } : {}),
  });
  if (skipApi) return;

  await runTurns(state.data.currentChatId);
  purgeAfterTurn();
}

/**
 * Run the model's turn again from the end of the transcript. If that end is a
 * thinking message, the turn picks up where it left off.
 */
export async function regenerate({ carryReasoning = false } = {}) {
  assertCanRequest();
  if (!state.data.currentChatId) return;

  await runTurns(state.data.currentChatId, { carryReasoning });
  purgeAfterTurn();
}
