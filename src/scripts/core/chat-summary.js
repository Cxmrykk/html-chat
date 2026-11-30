import { buildApiMessages, payloadChars } from './tool-calls.js';
import { CHARS_PER_TOKEN } from './tokens.js';
import { attachmentsOf, sendsImages, imagesToSend, allImagesOf } from './attachments.js';
import { isThinking, isSendable } from './roles.js';
import { formatShortCount, truncate } from './format.js';

/**
 * How a chat is told apart: its name, when the user gave it one; otherwise
 * what it would cost to send (estimated tokens of the payload its messages
 * build) and how many images go with it, and a preview of how it began.
 *
 * A named chat is one the user means to keep: Auto-Purge and Reset Chats
 * leave it alone (`core/chat-retention.js`).
 *
 * Counting means building the whole payload, so the counts are worked out
 * once per change to the chat and kept on it as `chat.stats`
 * (`computeChatStats`), stored with the chat. Both image counts are kept, so
 * switching Send Generated Images needs no recount. So is the chat's size
 * as Auto-Purge measures it (`bytes`): its text, and every stored
 * placeholder.
 */

const PREVIEW_LENGTH = 120;

/** Bumped whenever what `computeChatStats` stores changes; older stats are recounted. */
export const STATS_VERSION = 2;

/** The chat's name, or '' when it has none. */
export function chatName(chat) {
  return typeof chat?.name === 'string' ? chat.name.trim() : '';
}

/**
 * Everything the chat lists show about a chat, in one pass:
 *
 *   { v, messages, tokens, userImages, generatedImages, bytes, preview }
 *
 * `userImages` counts every user image, each time a message carries it;
 * `generatedImages` every image the model made, once each. `bytes` is the
 * chat's estimated size: its text (as sent, at `CHARS_PER_TOKEN` characters
 * a token) plus every placeholder it stores, image or video.
 */
export function computeChatStats(chat) {
  const messages = Array.isArray(chat?.messages) ? chat.messages : [];
  const chars = payloadChars(buildApiMessages(messages));

  let userImages = 0;
  let placeholderChars = 0;
  const made = new Set();
  for (const message of messages) {
    for (const attachment of allImagesOf(message)) {
      placeholderChars += attachment?.placeholder?.length || 0;
    }
    if (!isSendable(message)) continue;
    if (sendsImages(message)) {
      userImages += attachmentsOf(message).length;
      continue;
    }
    for (const attachment of imagesToSend(message, { generated: true })) made.add(attachment.hash);
  }

  const tokens = Math.ceil(chars / CHARS_PER_TOKEN);
  return {
    v: STATS_VERSION,
    messages: messages.length,
    tokens,
    userImages,
    generatedImages: made.size,
    bytes: tokens * CHARS_PER_TOKEN + placeholderChars,
    preview: chatPreview(chat),
  };
}

/** Whether stored stats were made by this version of `computeChatStats`. */
export function isCurrentStats(stats) {
  return (
    Boolean(stats) &&
    typeof stats === 'object' &&
    stats.v === STATS_VERSION &&
    Number.isFinite(stats.tokens) &&
    Number.isFinite(stats.messages) &&
    Number.isFinite(stats.bytes)
  );
}

/**
 * `{ messages, tokens, images }` from stored stats. `images` counts what a
 * request sends as image parts: every user image, and with `generated`
 * (Send Generated Images), every image the model made, once each.
 */
export function statsView(stats, { generated = false } = {}) {
  return {
    messages: stats?.messages || 0,
    tokens: stats?.tokens || 0,
    images: (stats?.userImages || 0) + (generated ? stats?.generatedImages || 0 : 0),
  };
}

/** `{ messages, tokens, images }` for a chat, counted now. */
export function chatStats(chat, options = {}) {
  return statsView(computeChatStats(chat), options);
}

/** One short line, e.g. "1.2k tokens + 5", or "Empty chat". */
export function describeChatStats({ messages = 0, tokens = 0, images = 0 } = {}) {
  if (!messages) return 'Empty chat';
  const text = `${formatShortCount(tokens)} tokens`;
  return images ? `${text} + ${images}` : text;
}

/** The same in full, for a tooltip, e.g. "1,234 tokens (estimated), 5 images sent". */
export function describeChatStatsFully({ messages = 0, tokens = 0, images = 0 } = {}) {
  if (!messages) return 'Empty chat';
  const text = `${tokens.toLocaleString()} tokens (estimated)`;
  return images ? `${text}, ${images} image${images === 1 ? '' : 's'} sent` : text;
}

function hasText(message) {
  return typeof message?.content === 'string' && Boolean(message.content.trim());
}

/** The start of the first user message (or of any text), on one line. Empty when there is none. */
export function chatPreview(chat) {
  const messages = Array.isArray(chat?.messages) ? chat.messages : [];
  const first =
    messages.find((message) => message?.role === 'user' && hasText(message)) ||
    messages.find((message) => !isThinking(message) && hasText(message));
  if (!first) return '';
  return truncate(first.content.replace(/\s+/g, ' ').trim(), PREVIEW_LENGTH);
}
