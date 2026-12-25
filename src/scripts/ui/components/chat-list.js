import { $ } from '../dom.js';
import { state, chatStatsOf } from '../../store/state.js';
import { escapeHTML } from '../../core/format.js';
import { pickBoolean } from '../../core/values.js';
import { estimateTokens } from '../../core/tokens.js';
import { GLOBAL_SETTINGS } from '../../core/settings-schema.js';
import { groupChatsByDate } from '../../core/chat-dates.js';
import {
  chatName,
  statsView,
  describeChatStats,
  describeChatStatsFully,
  chatPreview,
} from '../../core/chat-summary.js';
import { sendsGeneratedImages } from '../../services/images.js';
import { generationSpeed, speedShown, isMeasuringSpeed } from '../../services/speed.js';
import { setMarqueeText, pruneMarquees } from '../marquee.js';
import { ICON_RENAME, ICON_DELETE, ICON_CHEVRON_DOWN, ICON_CHEVRON_UP } from '../icons.js';

/**
 * The sidebar's chat list.
 *
 * A named chat reads its name; any other, its token count and how many
 * images it sends, e.g. "1.2k tokens + 5". While the user changes what a
 * named chat would send (Counts While Editing), it reads its counts too,
 * until another chat is opened or a message is sent. The open chat's counts
 * include what is typed in the composer and the images waiting there.
 *
 * While a chat writes a reply, its label is replaced by how fast the model
 * writes (Generation Speed). Whenever it is not writing — before the first
 * word, between requests, while a tool call runs — the label is its name or
 * its counts again, at the tick the speed updates on rather than the instant
 * the pause began.
 *
 * A label that does not fit scrolls (`ui/marquee.js`). Everything is grey
 * but a named chat's name; the open chat is in the full text colour.
 *
 * With Chat Date Groups on, the chats sit under foldable date headings; a
 * folded group still shows the open chat.
 */

const ITEM_HINT = 'Export: Alt+Click · Copy transcript: Ctrl+Click';
const PENDING_LABEL = '…';

function setting(key) {
  return pickBoolean(true, state.data.config[key], GLOBAL_SETTINGS[key].default);
}

/** What the composer would add to the open chat: `{ tokens, images }`, or null. */
function draftOf(chat) {
  if (chat.id !== state.data.currentChatId || state.session.view !== 'chat') return null;
  if (state.session.editingMessageIndex !== null || state.session.editingThinking) return null;
  const text = ($('#chat-input')?.value || '').trim();
  const images = (state.session.pendingAttachments || []).length;
  if (!text && !images) return null;
  return { tokens: estimateTokens(text), images };
}

function summaryOf(chat, generated = sendsGeneratedImages(), { draft = true } = {}) {
  const stats = chatStatsOf(chat);
  if (!stats) return { label: PENDING_LABEL, detail: 'Counting tokens…', preview: '' };
  let view = statsView(stats, { generated });
  const extra = draft ? draftOf(chat) : null;
  if (extra) {
    view = {
      messages: view.messages + 1,
      tokens: view.tokens + extra.tokens,
      images: view.images + extra.images,
    };
  }
  return {
    label: describeChatStats(view),
    detail: describeChatStatsFully(view) + (extra ? ' (with what you are writing)' : ''),
    preview: stats.preview || '',
  };
}

/** A chat's counts, e.g. "1.2k tokens + 5", as stored (no draft). */
export function chatStatsLabel(chat) {
  return summaryOf(chat, undefined, { draft: false }).label;
}

export function chatPreviewOf(chat) {
  const stats = chatStatsOf(chat);
  return stats ? stats.preview || '' : chatPreview(chat);
}

function itemTooltip(summary, name = '') {
  const lines = [name, summary.detail, summary.preview].filter(Boolean);
  return `${lines.join('\n')}\n\n${ITEM_HINT}`;
}

export function chatActionsHTML(chat) {
  const renameTitle = chatName(chat)
    ? 'Rename (empty removes the name)'
    : 'Name this chat: it then shows its name and is kept by Auto-Purge and Reset Chats';
  return `
    <div class="chat-item-actions">
      <button data-command="chat.rename" title="${escapeHTML(renameTitle)}">${ICON_RENAME}</button>
      <button data-command="chat.delete" title="Delete">${ICON_DELETE}</button>
    </div>`;
}

function isGrouped() {
  return setting('chatDateGroups');
}

function revealsCounts(chat) {
  return state.session.revealStatsChatId === chat.id && setting('showCountsWhileEditing');
}

/** The speed while the chat writes, e.g. "42.3 t/s", or '' while it waits. */
function speedLabel(chat) {
  if (!speedShown() || !isMeasuringSpeed(chat.id)) return '';
  const tps = generationSpeed(chat.id);
  return tps === null ? '' : `${tps.toFixed(1)} t/s`;
}

/** What the label reads, and whether it is a name. */
function labelOf(chat, summary) {
  const speed = speedLabel(chat);
  if (speed) return { text: speed, isName: false };
  const name = chatName(chat);
  if (name && !revealsCounts(chat)) return { text: name, isName: true };
  return { text: summary.label, isName: false };
}

function chatItemHTML(chat) {
  const id = escapeHTML(chat.id);
  const classes = ['chat-item'];
  if (chat.id === state.data.currentChatId) classes.push('active');
  if (chatName(chat)) classes.push('named');

  return `
    <div class="${classes.join(' ')}" data-id="${id}">
      <div class="chat-item-title" data-command="chat.open">
        <span class="chat-label"></span>
      </div>
      ${chatActionsHTML(chat)}
    </div>`;
}

/** Write a chat's label and tooltip into its item. */
function paintItem(element, chat, generated = sendsGeneratedImages()) {
  const summary = summaryOf(chat, generated);
  const { text, isName } = labelOf(chat, summary);

  const label = element.querySelector('.chat-label');
  if (label) {
    label.classList.toggle('is-name', isName);
    setMarqueeText(label, text);
  }

  const title = element.querySelector('.chat-item-title');
  const tooltip = itemTooltip(summary, isName ? '' : chatName(chat));
  if (title && title.title !== tooltip) title.title = tooltip;
}

function groupHeadingHTML(label, collapsed) {
  const hint = collapsed ? 'Show these chats' : 'Hide these chats';
  return `
    <button class="chat-date-group${collapsed ? ' collapsed' : ''}" data-command="chat.toggleGroup"
            data-key="${escapeHTML(label)}" aria-expanded="${collapsed ? 'false' : 'true'}"
            title="${hint}">
      <span class="chat-date-label">${escapeHTML(label)}</span>
      ${collapsed ? ICON_CHEVRON_DOWN : ICON_CHEVRON_UP}
    </button>`;
}

function groupedHTML(chats) {
  const collapsed = new Set(state.session.collapsedChatGroups || []);

  return groupChatsByDate(chats)
    .map(({ label, chats: members }) => {
      const folded = collapsed.has(label);
      const shown = folded
        ? members.filter((chat) => chat.id === state.data.currentChatId)
        : members;
      return groupHeadingHTML(label, folded) + shown.map(chatItemHTML).join('');
    })
    .join('');
}

export function renderChatList() {
  const list = $('#chat-list');
  if (!list) return;

  const chats = state.data.chats;
  if (!chats.length) {
    list.innerHTML = '<p class="list-empty">No chats. Start a new one.</p>';
    pruneMarquees();
    return;
  }

  list.innerHTML = isGrouped() ? groupedHTML(chats) : chats.map(chatItemHTML).join('');
  pruneMarquees();

  const generated = sendsGeneratedImages();
  const byId = new Map(chats.map((chat) => [chat.id, chat]));
  for (const element of list.querySelectorAll('.chat-item[data-id]')) {
    const chat = byId.get(element.dataset.id);
    if (chat) paintItem(element, chat, generated);
  }
}

/**
 * Bring a chat's label and tooltip up to date, in place: in the sidebar,
 * and its counts on the chats page when it is open.
 */
export function updateChatStats(id) {
  if (!id) return;
  const chat = state.data.chats.find((entry) => entry.id === id);
  if (!chat) return;

  const selector = CSS.escape(id);
  const item = $('#chat-list')?.querySelector(`.chat-item[data-id="${selector}"]`);
  if (item) paintItem(item, chat);

  if (state.session.view === 'chats') {
    const label = chatStatsLabel(chat);
    for (const element of $('#chat-container')?.querySelectorAll(`[data-chat-stats="${selector}"]`) || []) {
      if (element.textContent !== label) element.textContent = label;
    }
  }
}
