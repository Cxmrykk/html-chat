import { $ } from '../ui/dom.js';
import { state } from '../store/state.js';
import { runCommand } from './commands.js';

/** Keyboard shortcuts. */

/** The space left above a markdown block brought to the top: a message's own padding. */
const BLOCK_GAP_PX = 10;
/** A block closer than this to its place counts as being there. */
const BLOCK_TOLERANCE_PX = 2;
/** Rows coming into view may change height, so the scroll is corrected this often at most. */
const ALIGN_PASSES = 3;

function scrollBetweenMessages(direction) {
  const container = $('#chat-container');
  if (!container) return;

  const messages = [...container.querySelectorAll('.msg')];
  if (!messages.length) return;

  if (direction === 'down') {
    const next = messages.find((element) => element.offsetTop - 15 > container.scrollTop + 5);
    container.scrollTop = next ? next.offsetTop - 15 : container.scrollHeight;
  } else {
    const previous = [...messages]
      .reverse()
      .find((element) => element.offsetTop - 15 < container.scrollTop - 5);
    container.scrollTop = previous ? previous.offsetTop - 15 : 0;
  }
}

/** Where the arrow keys stop in a row: its markdown blocks, or the row itself without any. */
function stopsOf(row) {
  const content = row.querySelector(':scope > .msg-content');
  const blocks = [...(content?.children || [])].filter((child) =>
    child.classList.contains('md-block'),
  );
  return blocks.length ? blocks : [row];
}

/** Bring the next or previous markdown block to the top of the transcript. */
function scrollBetweenBlocks(direction) {
  const container = $('#chat-container');
  if (!container) return;

  const line = container.getBoundingClientRect().top + container.clientTop + BLOCK_GAP_PX;
  const topOf = (element) => element.getBoundingClientRect().top;
  const rows = [...container.children].filter((child) => child.classList.contains('msg'));
  let target = null;

  if (direction === 'down') {
    for (const row of rows) {
      if (row.getBoundingClientRect().bottom <= line) continue;
      target = stopsOf(row).find((stop) => topOf(stop) > line + BLOCK_TOLERANCE_PX);
      if (target) break;
    }
  } else {
    for (const row of rows.reverse()) {
      if (topOf(row) >= line - BLOCK_TOLERANCE_PX) continue;
      target = stopsOf(row)
        .reverse()
        .find((stop) => topOf(stop) < line - BLOCK_TOLERANCE_PX);
      if (target) break;
    }
  }

  if (!target) {
    container.scrollTop = direction === 'down' ? container.scrollHeight : 0;
    return;
  }
  for (let pass = 0; pass < ALIGN_PASSES; pass++) {
    const shift = topOf(target) - line;
    if (Math.abs(shift) < 1) break;
    container.scrollTop += shift;
  }
}

function switchChat(direction) {
  const chats = state.data.chats;
  if (!chats.length) return;

  const current = Math.max(0, chats.findIndex((chat) => chat.id === state.data.currentChatId));
  const target = direction === 'up' ? current - 1 : current + 1;
  if (target < 0 || target >= chats.length) return;

  runCommand('chat.open', { id: chats[target].id, event: {} });
  requestAnimationFrame(() => {
    $('#chat-list .chat-item.active')?.scrollIntoView({ block: 'nearest' });
  });
}

function installSubmitShortcuts() {
  const submitFrom = (element, event) => {
    if (!(event.ctrlKey || event.metaKey) || event.key !== 'Enter') return false;
    event.preventDefault();

    if (element.id === 'settings-input') {
      runCommand('settings.save', { event });
      return true;
    }
    if (element.id === 'thinking-input') {
      runCommand('thinking.save', { event });
      return true;
    }
    if (state.session.editingMessageIndex !== null) {
      runCommand('message.saveEdit', { event });
      return true;
    }
    runCommand('chat.send', { event });
    return true;
  };

  for (const id of ['#chat-input', '#settings-input', '#thinking-input']) {
    $(id)?.addEventListener('keydown', (event) => submitFrom(event.target, event));
  }
}

export function installShortcuts() {
  installSubmitShortcuts();

  document.addEventListener('keydown', (event) => {
    const tag = document.activeElement?.tagName.toLowerCase();
    const inField = tag === 'input' || tag === 'textarea' || tag === 'select';

    // Esc closes an opened image, wherever the focus is.
    if (event.key === 'Escape' && state.session.expandedImage) {
      runCommand('attachments.collapse');
      return;
    }

    if (event.altKey && !event.ctrlKey && !event.metaKey) {
      const key = event.key.toLowerCase();
      const current = state.data.currentChatId;
      const actions = {
        t: () => runCommand('chat.new', { event: {} }),
        w: () => current && runCommand('chat.delete', { id: current }),
        r: () => current && runCommand('chat.rename', { id: current }),
        p: () => runCommand('ui.toggleSidebar'),
        c: () => runCommand('ui.toggleChat'),
        d: () => runCommand('ui.toggleTheme'),
        i: () => runCommand('settings.toggle', {}),
      };
      if (actions[key]) {
        event.preventDefault();
        actions[key]();
        return;
      }
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault();
        switchChat(event.key === 'ArrowUp' ? 'up' : 'down');
        return;
      }
    }

    if (event.shiftKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      if (tag === 'textarea') return;
      event.preventDefault();
      scrollBetweenMessages(event.key === 'ArrowDown' ? 'down' : 'up');
      return;
    }

    if (
      !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey &&
      (event.key === 'ArrowUp' || event.key === 'ArrowDown') && !inField
    ) {
      event.preventDefault();
      if (state.session.view === 'chat') {
        scrollBetweenBlocks(event.key === 'ArrowDown' ? 'down' : 'up');
        return;
      }
      // The settings and the chats page have no markdown blocks to step through.
      $('#chat-container')?.scrollBy({
        top: event.key === 'ArrowDown' ? 150 : -150,
        behavior: 'smooth',
      });
    }
  });
}

