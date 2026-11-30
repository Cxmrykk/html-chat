import { EVENTS } from '../store/events.js';
import { state, emit, findChat, invalidateContext, persistChat } from '../store/state.js';
import { attachmentsOf, isVideo, VIDEO_FRAMES } from '../core/attachments.js';
import { isThinking } from '../core/roles.js';
import { roundsOf } from '../core/thinking.js';
import { GLOBAL_SETTINGS } from '../core/settings-schema.js';
import { pickBoolean } from '../core/values.js';
import { extractFrame } from './videos.js';
import { ingestImage, originalBlob } from './images.js';

/**
 * A video's first and last frames, as image attachments right after it
 * (Attach First Frame, Attach Last Frame). They are extracted from the
 * stored video, so they follow the settings without running any tool again:
 * wherever a chat is synced (opened, a turn finished, a setting switched),
 * every holder of a video — a tool call, the answer carrying its copies —
 * gains the frames switched on and loses those switched off. A frame whose
 * video is gone goes with it. A video whose original is not stored has no
 * frames to give.
 */

export function framesWanted() {
  const config = state.data.config;
  return {
    first: pickBoolean(false, config.videoFirstFrame, GLOBAL_SETTINGS.videoFirstFrame.default),
    last: pickBoolean(false, config.videoLastFrame, GLOBAL_SETTINGS.videoLastFrame.default),
  };
}

/** Everything in a message that holds attachments: the message, or its tool calls. */
function holdersOf(message) {
  if (isThinking(message)) {
    return roundsOf(message).flatMap((round) => (Array.isArray(round?.calls) ? round.calls : []));
  }
  return [message];
}

async function frameRecord(video, which) {
  const blob = await extractFrame(video, which);
  if (!blob) return null;
  const base = String(video.name || 'video').replace(/\.[a-z0-9]+$/i, '') || 'video';
  const record = await ingestImage(blob, { name: `${base}-${which}-frame.png` });
  return { ...record, frame: which, source: video.hash };
}

/** A frame record still usable as it is: its original is held, or can be found. */
async function usable(frame) {
  return Boolean(await originalBlob(frame.hash));
}

async function desiredList(list, wanted) {
  const out = [];
  for (const attachment of list) {
    if (attachment.frame) continue;
    out.push(attachment);
    if (!isVideo(attachment)) continue;
    for (const which of VIDEO_FRAMES) {
      if (!wanted[which]) continue;
      const existing = list.find((entry) => entry.frame === which && entry.source === attachment.hash);
      if (existing && (await usable(existing))) {
        out.push(existing);
        continue;
      }
      try {
        const record = await frameRecord(attachment, which);
        if (record) out.push(record);
        else if (existing) out.push(existing);
      } catch (error) {
        console.warn(`Could not extract the ${which} frame of ${attachment.name}:`, error);
        if (existing) out.push(existing);
      }
    }
  }
  return out;
}

function signature(list) {
  return list.map((attachment) => `${attachment.hash}:${attachment.frame || ''}`).join('|');
}

async function syncChat(chatId) {
  const chat = findChat(chatId);
  if (!chat) return;
  const wanted = framesWanted();

  for (const message of [...chat.messages]) {
    for (const holder of holdersOf(message)) {
      const list = attachmentsOf(holder);
      if (!list.some((attachment) => isVideo(attachment) || attachment.frame)) continue;

      const next = await desiredList(list, wanted);
      if (signature(next) === signature(attachmentsOf(holder))) continue;

      if (next.length) holder.attachments = next;
      else delete holder.attachments;

      invalidateContext(chatId);
      persistChat(chatId);
      const index = chat.messages.indexOf(message);
      if (index !== -1 && chatId === state.data.currentChatId) {
        emit(EVENTS.MESSAGE, { index, anchored: true });
      }
    }
  }
}

let running = null;
const queued = new Set();

/** Bring a chat's video frames in line with the settings (the open chat by default). */
export function syncVideoFrames(chatId = state.data.currentChatId) {
  if (chatId) queued.add(chatId);
  if (!running) {
    running = (async () => {
      while (queued.size) {
        const [next] = queued;
        queued.delete(next);
        await syncChat(next);
      }
    })().finally(() => {
      running = null;
    });
  }
  return running;
}
