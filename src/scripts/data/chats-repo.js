import * as idb from './idb.js';
import { KEYS } from './keys.js';
import { normalizeChat } from '../core/chats.js';

/**
 * Chats are stored as an index record plus one record per chat. Chats have no
 * names in the index, so it holds only their ids. Every chat record is read
 * in one transaction at startup.
 *
 * Every record read passes through `normalizeChat`, so the rest of the app
 * only ever sees the current message model. Nothing is rewritten eagerly; a
 * chat is saved in its new shape the next time it changes. A record keeps
 * the counts the chat lists show (`stats`, `core/chat-summary.js`), so they
 * are not worked out again on every load.
 */

function toIndex(chats) {
  return chats.map((chat) => ({ id: chat.id }));
}

/** Migrates legacy single-record chat format to index-and-record architecture. */
export async function migrateLegacyChats() {
  const legacy = await idb.get(KEYS.legacyChats);
  if (!Array.isArray(legacy) || legacy.length === 0) return null;
  const chats = legacy.map(normalizeChat);
  await saveAllChats(chats);
  await idb.remove(KEYS.legacyChats);
  return chats;
}

export async function loadChats() {
  const migrated = await migrateLegacyChats();
  if (migrated) return migrated;

  const index = (await idb.get(KEYS.chatIndex)) || [];
  const records = await idb.getMany(index.map((entry) => KEYS.chat(entry.id)));
  return index.map((entry, i) => normalizeChat(records[i] || { id: entry.id, messages: [] }));
}

export function saveChatIndex(chats) {
  return idb.set(KEYS.chatIndex, toIndex(chats));
}

export function saveChat(chat) {
  return idb.set(KEYS.chat(chat.id), chat);
}

/** Save several chat records in one transaction. */
export function saveChats(chats) {
  return idb.setMany(chats.map((chat) => [KEYS.chat(chat.id), chat]));
}

export async function saveAllChats(chats) {
  await saveChatIndex(chats);
  await saveChats(chats);
}

/**
 * Delete the chats named in `ids`, leaving `remaining` in the index. Records
 * are removed by key rather than by prefix: the index itself
 * (`mf_chat_index`) shares the chat records' prefix.
 */
export async function deleteChats(ids, remaining) {
  await saveChatIndex(remaining);
  await idb.removeMany(ids.map((id) => KEYS.chat(id)));
}
