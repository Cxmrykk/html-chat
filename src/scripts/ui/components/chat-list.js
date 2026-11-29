import { $ } from '../dom.js';
import { state, chatStatsOf } from '../../store/state.js';
import { escapeHTML } from '../../core/format.js';
import { pickBoolean } from '../../core/values.js';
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
import { ICON_RENAME, ICON_DELETE, ICON_CHEVRON_DOWN, ICON_CHEVRON_UP } from '../icons.js';

/**
 * The sidebar's chat list. It always fills the height the sidebar leaves it
 * and scrolls on its own (see `#chat-list` in `styles/sidebar.css`), so
 * nothing here sizes it.
 *
 * A named chat reads its name. Any other reads its token count and how many
 * images it sends (`core/chat-summary.js`), e.g. "1.2k tokens + 5". The
 * tooltip always gives the counts in full and how the chat began. The counts
 * are kept on each chat (`chat.stats`) and only worked out again when that
 * chat changes (`store/state.js`); they are refreshed in place wherever they
 * are shown (`updateChatStats`). Whether generated images are counted follows
 * Send Generated Images. A chat not counted yet reads "…" for a moment.
 *
 * With Chat Date Groups on, the chats sit under date headings (see
 * `core/chat-dates.js`). Each heading is a button that folds its group; a
 * folded group still shows the open chat, so switching chats from the
 * keyboard never lands on one that cannot be seen.
 */

const ITEM_HINT = 'Export: Alt+Click · Copy transcript: Ctrl+Click';
const PENDING_LABEL = '…';

/** `{ label, detail, preview }` for a chat, from its stored counts. */
function summaryOf(chat, generated = sendsGeneratedImages()) {
  const stats = chatStatsOf(chat);
  if (!stats) return { label: PENDING_LABEL, detail: 'Counting tokens…', preview: '' };
  const view = statsView(stats, { generated });
  return {
    label: describeChatStats(view),
    detail: describeChatStatsFully(view),
    preview: stats.preview || '',
  };
}

/** A chat's counts, e.g. "1.2k tokens + 5". */
export function chatStatsLabel(chat) {
  return summaryOf(chat).label;
}

/** How a chat began, on one line. */
export function chatPreviewOf(chat) {
  const stats = chatStatsOf(chat);
  return stats ? stats.preview || '' : chatPreview(chat);
}

/** What hovering a chat shows: its counts in full, how it began, and what clicks do. */
function itemTooltip(summary) {
  const lines = [summary.detail, summary.preview].filter(Boolean);
  return `${lines.join('\n')}\n\n${ITEM_HINT}`;
}

/** A chat's rename and delete buttons, shared by the sidebar and the chats page. */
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
  return pickBoolean(true, state.data.config.chatDateGroups, GLOBAL_SETTINGS.chatDateGroups.default);
}

function chatItemHTML(chat, generated) {
  const id = escapeHTML(chat.id);
  const name = chatName(chat);
  const summary = summaryOf(chat, generated);
  const classes = ['chat-item'];
  if (chat.id === state.data.currentChatId) classes.push('active');
  if (name) classes.push('named');

  const label = name
    ? `<span class="chat-name">${escapeHTML(name)}</span>`
    : `<span class="chat-stats" data-chat-stats="${id}">${escapeHTML(summary.label)}</span>`;

  return `
    <div class="${classes.join(' ')}" data-id="${id}">
      <div class="chat-item-title" data-command="chat.open" data-chat-preview="${id}"
           title="${escapeHTML(itemTooltip(summary))}">${label}</div>
      ${chatActionsHTML(chat)}
    </div>`;
}

/** The heading: the date, then the chevron right beside it. */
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

function groupedHTML(chats, item) {
  const collapsed = new Set(state.session.collapsedChatGroups || []);

  return groupChatsByDate(chats)
    .map(({ label, chats: members }) => {
      const folded = collapsed.has(label);
      const shown = folded
        ? members.filter((chat) => chat.id === state.data.currentChatId)
        : members;
      return groupHeadingHTML(label, folded) + shown.map(item).join('');
    })
    .join('');
}

export function renderChatList() {
  const list = $('#chat-list');
  if (!list) return;

  const chats = state.data.chats;
  if (!chats.length) {
    list.innerHTML = '<p class="list-empty">No chats. Start a new one.</p>';
    return;
  }

  const generated = sendsGeneratedImages();
  const item = (chat) => chatItemHTML(chat, generated);
  list.innerHTML = isGrouped() ? groupedHTML(chats, item) : chats.map(item).join('');
}

/**
 * Bring every shown count and tooltip of one chat up to date, in place: in
 * the sidebar, and on the chats page when it is open. Never searches the
 * transcript.
 */
export function updateChatStats(id) {
  if (!id) return;
  const chat = state.data.chats.find((entry) => entry.id === id);
  if (!chat) return;

  const scopes = [$('#chat-list')];
  if (state.session.view === 'chats') scopes.push($('#chat-container'));

  const selector = CSS.escape(id);
  const summary = summaryOf(chat);
  const tooltip = itemTooltip(summary);
  for (const scope of scopes) {
    if (!scope) continue;
    for (const element of scope.querySelectorAll(`[data-chat-stats="${selector}"]`)) {
      if (element.textContent !== summary.label) element.textContent = summary.label;
    }
    for (const element of scope.querySelectorAll(`[data-chat-preview="${selector}"]`)) {
      if (element.title !== tooltip) element.title = tooltip;
    }
  }
}
