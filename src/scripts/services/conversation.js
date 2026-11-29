import { EVENTS } from '../store/events.js';
import {
  state,
  emit,
  findChat,
  currentChat,
  setGeneration,
  invalidateContext,
  persistChat,
  persistCurrentChat,
  persistPrefs,
} from '../store/state.js';
import * as chatsRepo from '../data/chats-repo.js';
import { requestCompletion } from './api/completions.js';
import { toolSchemasFor, runToolCall, offersImageTools } from './tools/index.js';
import { wireImages, sendsGeneratedImages } from './images.js';
import { passesModelFilter } from './models.js';
import { buildApiMessages } from '../core/tool-calls.js';
import { normalizeRoundReasoning } from '../core/reasoning.js';
import { normalizeChat } from '../core/chats.js';
import { chatsToPurge } from '../core/chat-retention.js';
import { computeChatStats } from '../core/chat-summary.js';
import {
  attachmentsOf,
  normalizeAttachment,
  normalizeAttachments,
  turnImagesBefore,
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
 * text model; image models are reached only through the image tools.
 *
 * Opening, creating and deleting chats render first and save afterwards, so
 * the screen never waits on storage.
 */

const IDLE = { active: false, phase: 'idle', tool: null, loop: 0, maxLoops: 0 };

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

/** Opening a chat changes nothing in it, so its counts stand. */
export async function openChat(id) {
  state.data.currentChatId = id;
  emit(EVENTS.CHATS);
  emit(EVENTS.MESSAGES);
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

/** The chats Auto-Purge would delete now. The open chat is kept unless `keepCurrent` is off. */
export function purgeCandidates({ keepCurrent = true } = {}) {
  const current = state.data.currentChatId;
  return chatsToPurge(state.data.chats, purgeDays(), {
    keep: keepCurrent && current ? [current] : [],
  });
}

/** Delete what Auto-Purge would. Resolves with how many were deleted. */
export async function purgeOldChats(options) {
  const doomed = purgeCandidates(options);
  return doomed.length ? removeChats(doomed.map((chat) => chat.id)) : 0;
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
 * has been waiting until the model starts writing. The moment the first word
 * of text arrives, the count stops and the header settles on how long it
 * took: nothing counts while text is being written. A retried turn resumes
 * the thinking message the transcript ends with: new rounds follow the old
 * ones, and its clock continues from where it stopped.
 *
 * Text in a round cannot be told apart from the answer until the round either
 * calls a tool or ends. It is shown as an assistant message straight away,
 * because the answer is the common case. If calls follow, the text stays
 * where it is and becomes the round's preamble (shown like part of the
 * model's work), and only then do the calls start a new thinking message
 * after it, with a clock of its own from zero. Later rounds go into that
 * message, and a preamble of theirs starts the next one. Text that arrives
 * after a round's calls stays with them, in the round.
 *
 * A thinking message that never received anything — no reasoning, text or
 * calls — only timed the wait, and is removed when the answer starts or the
 * turn ends. So its buttons, which act on what the model produced, only ever
 * appear on a box with something in it. Every box and preamble the turn makes
 * is marked `active` until the turn ends, which keeps their buttons hidden.
 *
 * When the turn ends, the answer that closes it is given copies of every
 * image the turn's calls made, as its attachments, opened: the thinking box
 * that holds the calls starts collapsed, so this is where the images show.
 *
 * When a round's request settles, the reasoning the provider may need back —
 * signed thinking blocks, or the raw reasoning field — is attached to the
 * round, tagged with the model that wrote it. Whether it is ever sent is
 * decided by `core/tool-calls.js`.
 *
 * Messages are held by reference and their index is looked up when emitting,
 * so deleting or truncating mid-stream cannot redirect writes into whichever
 * message inherits the old index; a removed message simply stops repainting.
 * If the user deletes the thinking message mid-turn, the next calls get a
 * fresh one rather than vanishing.
 *
 * Renders read the message back out of the store by index, so a chat the user
 * has since navigated away from must stay silent: otherwise every delta
 * repaints whichever message happens to share that index in the chat now on
 * screen. Returning to the chat re-renders it in full anyway. Its counts in
 * the chat lists are kept current wherever it is.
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
  /** The model this round's request went to, and the reasoning it may need back. */
  let roundModel = '';
  let replay = null;
  /**
   * The reasoning this round showed before its text became a preamble. It
   * stays in the box it is in; only reasoning after it is shown again.
   */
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

  /**
   * Give the current round a mounted home again. The box the turn removed
   * itself is reused (it holds only this round); one the user deleted is not,
   * and the round starts a fresh one.
   */
  const reclaimWork = () => {
    if (!detached) work = freshWork([round]);
    else owned.add(work);
    detached = false;
  };

  /**
   * Fold the latest calls into the current round. Positions are stable while
   * a round streams, so each call keeps its status and open/closed state as
   * its name and arguments grow. Returns whether anything changed.
   */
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
    // Going from empty to something turns a plain header into an expandable
    // box, so the whole row is re-rendered; after that only the body changes.
    const wasCollapsible = isCollapsible(work);
    round.thinking = text;
    repaint(work, wasCollapsible);
  };

  /**
   * The round's text turned out to come before its calls. It stays where it
   * is, now the round's preamble, and the calls start a new thinking message
   * after it with a clock of its own. What the round reasoned before the text
   * stays in the box it is in.
   */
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
      // The preamble of these calls grew: it is still this round's text.
      if (assistant) {
        if (assistant.content !== content) {
          assistant.content = content;
          repaint(assistant, true);
        }
        return;
      }
      // Text after this round's calls belongs with them.
      if (round.text !== content) {
        const wasCollapsible = isCollapsible(work);
        round.text = content;
        round.trailing = true;
        repaint(work, wasCollapsible);
      }
      return;
    }

    if (!assistant) {
      // The first word of a reply ends the wait.
      stampWait();
      assistant = { role: 'assistant', content };

      const index = chat.messages.indexOf(work);
      if (index !== -1 && !hasOutput(work)) {
        // The box only timed the wait; the answer takes its place.
        chat.messages.splice(index, 1);
        detached = true;
        owned.delete(work);
        chat.messages.push(assistant);
        refresh();
        return;
      }

      // Its header stops counting now, not when the request ends: nothing
      // counts while the text is being written.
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

  /**
   * The answer that closes the turn — the latest assistant message after the
   * latest user message that is not a preamble — given copies of the images
   * the turn's calls made before it, after any it already has, and opened so
   * they show. Resolves with the answer if it changed, else null. A turn that
   * ended without an answer (stopped, failed) has nothing to give them to:
   * its images stay with its calls.
   */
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
    /**
     * Start a round: the thinking message is mounted (or resumed) and a new
     * round opened in it. `model` is where the round's request is going.
     */
    startRound(model = '') {
      if (!isMounted(work)) {
        work = freshWork();
        detached = false;
        append(work);
      } else if (!work.active) {
        // Resuming a message from an earlier run: its clock continues from
        // where it stopped, and how that run ended no longer applies.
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
    },

    /** Apply everything accumulated so far this round. Safe to call repeatedly with the same reply. */
    apply({ thinking: thought = '', content = '', toolCalls = [], replay: latest = null } = {}) {
      if (latest) replay = latest;
      applyReasoning(thought);
      if (!replying && (content || toolCalls.length)) {
        replying = true;
        setGeneration({ phase: 'generating' });
      }
      applyContent(content);
      applyToolCalls(toolCalls);
    },

    /** Final renders and a durable save for the round, however its request ended. */
    async settleRound() {
      if (round.calls.length) {
        const reasoning = normalizeRoundReasoning({ model: roundModel, ...(replay || {}) });
        if (reasoning) round.reasoning = reasoning;
        else delete round.reasoning;
      }

      // A request that produced nothing for the box leaves no round behind.
      if (!roundHasOutput(round)) {
        const at = work.rounds.indexOf(round);
        if (at !== -1) work.rounds.splice(at, 1);
      }

      if (isMounted(work)) repaint(work, false);
      if (assistant) repaint(assistant, false);
      invalidateContext(chatId);
      await persistChat(chatId);
    },

    /** The calls of the current round, in the order they must run. */
    roundCalls() {
      return round ? round.calls : [];
    },

    /** Whether the current round produced any text or calls. */
    roundHasOutput() {
      return Boolean(assistant || round?.calls.length);
    },

    /**
     * Run one call of the current round. `execute` resolves with
     * `{ content, failed, attachments }` and rejects only on the user's
     * abort, which leaves the call running for `finish` to mark as stopped.
     * Images the call made are kept on it.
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

      const outcome = await execute();

      call.result = outcome.content;
      call.status = outcome.failed ? 'error' : 'done';
      call.seconds = (Date.now() - call.startedAt) / 1000;
      const images = normalizeAttachments(outcome.attachments);
      if (images.length) call.attachments = images;
      else delete call.attachments;
      invalidateContext(chatId);
      const after = holder();
      if (after) repaint(after, false);
      await persistChat(chatId);
    },

    /**
     * Close the turn: calls that never returned are marked stopped (the user
     * stopped the turn) or skipped (it ended any other way). If the turn ended
     * before an answer started, the wait is stamped with how it ended, and so
     * is the round it ended in. Every box and preamble the turn made stops
     * being active, which shows their buttons — and a box that never received
     * anything is removed. The answer is given the images the turn made.
     */
    async finish(outcome = null) {
      const now = Date.now();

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

/**
 * Hand the runtime back once a run is over. A stop followed at once by a new
 * send may already own it, and then it is left alone.
 */
function releaseRuntime(controller, chatId) {
  const current = state.runtime.completionAbort;
  if (current === controller || current === null) {
    state.runtime.completionAbort = null;
    setGeneration(IDLE);
  }
  invalidateContext(chatId);
}

/**
 * The wire messages for a request to `model`: reasoning from the turn in
 * progress is replayed to the model that wrote it, plain text only under the
 * configured field, reasoning carried by a retry rides on the latest user
 * message, and every image goes out as its original or, failing that, its
 * upscaled placeholder. Images carry their ids when the image tools are
 * offered, and the model's own images go back with Send Generated Images on.
 */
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

/**
 * One request to the API, streamed into the turn. Resolves with whether the
 * user stopped it; the round is given its final render and saved before any
 * failure is rethrown.
 */
async function requestRound({ turn, chat, chatId, signal, forceAnswer, carriedReasoning }) {
  // Read once: the same model receives the request, the replayed reasoning,
  // and the tag on whatever reasoning comes back.
  const model = state.data.config.lastModel;
  turn.startRound(model);

  let reply = { thinking: '', content: '', toolCalls: [], replay: null };
  let aborted = false;
  let failure = null;

  try {
    reply = await requestCompletion({
      config: state.data.config,
      model,
      messages: await apiMessagesFor(chat, model, carriedReasoning),
      tools: toolSchemasFor(model),
      forceAnswer,
      signal,
      onDelta: turn.apply,
    });
    // The resolved reply can differ from the last delta: text held back as a
    // possible opening `<think>` tag is only released at the end.
    turn.apply(reply);
  } catch (error) {
    if (error.name === 'AbortError') aborted = true;
    else failure = error;
  }

  await turn.settleRound();
  if (failure) throw failure;

  // Nothing but reasoning (or nothing at all) came back: say so with an empty
  // reply rather than leaving the turn without an answer.
  if (!aborted && !turn.roundHasOutput()) {
    await appendMessage({ role: 'assistant', content: reply.content }, { chatId });
  }

  return { aborted };
}

/**
 * Run the model until it answers without asking for a tool.
 *
 * Each round is one request. If the reply carries tool calls they are run in
 * order — never in parallel, since JavaScript calls share `window` and may
 * depend on each other, and an edit may name an image the call before it
 * made — each result is stored on its call, and the transcript is sent
 * again, with each earlier round's reasoning replayed as the provider
 * requires. After `maxToolRounds` of that the model is asked to answer
 * without tools; if it still calls one, the turn ends with an error.
 *
 * If the transcript ends with a thinking message (a retried turn), that
 * message is resumed rather than a new one started. With `carryReasoning`
 * (a retry) and Retry Keeps Thinking on, the reasoning shown so far in the
 * turn is read once, before anything new arrives, and every request of the
 * run carries it on the latest user message.
 *
 * This is a loop, not recursion, so there is exactly one abort controller and
 * one cleanup for the whole turn. The turn is pinned to `chatId`, so switching
 * chats mid-run cannot redirect it.
 *
 * Stopping can leave a call with no result. That is fine: `buildApiMessages`
 * leaves unanswered calls out of the next request.
 */
async function runTurns(chatId, { carryReasoning = false } = {}) {
  const chat = findChat(chatId);
  if (!chat) return;

  const controller = new AbortController();
  const { signal } = controller;
  state.runtime.completionAbort = controller;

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
  /** How the turn ended when it ended without a reply: 'stopped' or 'failed'. */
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
        await turn.runCall(call, () => runToolCall(call, { signal, chatId }));
        // Running code cannot be interrupted, but the loop can stop after it.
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
    // Settled before going idle: the live counters stop ticking at idle, and
    // must already show their final values by then.
    try {
      await turn.finish(outcome);
    } catch (error) {
      console.error('Could not settle the turn:', error);
    }
    releaseRuntime(controller, chatId);
  }
}

/** Throw when no request can be made: no key, no model, or a model the filter hides. */
function assertCanRequest() {
  const config = state.data.config;
  if (!config.key) {
    throw new Error('Please enter your API key in the settings first.');
  }
  if (!config.lastModel) {
    throw new Error('No model selected. Check the connection settings, or add one under Extra Models.');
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
}

/**
 * Run the model's turn again from the end of the transcript. If that end is a
 * thinking message, the turn picks up where it left off. `carryReasoning`
 * (a retry of the model's work) lets the turn's reasoning so far go along,
 * when Retry Keeps Thinking is on.
 */
export async function regenerate({ carryReasoning = false } = {}) {
  assertCanRequest();
  if (!state.data.currentChatId) return;

  await runTurns(state.data.currentChatId, { carryReasoning });
}
