import { chatTimestamp } from './chat-dates.js';
import { chatName } from './chat-summary.js';

/**
 * Which chats Auto-Purge deletes. Two rules, each with its own setting, and
 * both may be on:
 *
 *   - by age: chats unchanged for more than the chosen number of days;
 *   - by size: while all chats together hold more than the chosen number of
 *     bytes, the chats unchanged for longest.
 *
 * A named chat is never purged, nor is any in `keep` (the open chat), though
 * both still count towards the size. A chat's last change is its
 * `updatedAt`, or its creation for a chat that has none.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** When the chat last changed, or null if that cannot be told. */
export function lastActivity(chat) {
  const updated = Number(chat?.updatedAt);
  if (Number.isFinite(updated) && updated > 0) return updated;
  return chatTimestamp(chat);
}

function purgeable(chat, kept) {
  return Boolean(chat) && !chatName(chat) && !kept.has(chat.id);
}

export function chatsToPurge(chats, days, { now = Date.now(), keep = [] } = {}) {
  if (!(days > 0)) return [];
  const cutoff = now - days * DAY_MS;
  const kept = new Set(keep);
  return (chats || []).filter((chat) => {
    if (!purgeable(chat, kept)) return false;
    const at = lastActivity(chat);
    return at !== null && at < cutoff;
  });
}

/**
 * The chats to delete, oldest change first, until what is left holds at most
 * `maxBytes`. `sizeOf(chat)` gives a chat's size. Empty when the chats
 * already fit, or the limit is off.
 */
export function chatsToPurgeBySize(chats, maxBytes, { keep = [], sizeOf = () => 0 } = {}) {
  if (!(maxBytes > 0)) return [];
  const list = (chats || []).filter(Boolean);
  let total = list.reduce((sum, chat) => sum + (sizeOf(chat) || 0), 0);
  if (total <= maxBytes) return [];

  const kept = new Set(keep);
  const candidates = list
    .filter((chat) => purgeable(chat, kept))
    .sort((a, b) => (lastActivity(a) ?? 0) - (lastActivity(b) ?? 0));

  const out = [];
  for (const chat of candidates) {
    if (total <= maxBytes) break;
    out.push(chat);
    total -= sizeOf(chat) || 0;
  }
  return out;
}
