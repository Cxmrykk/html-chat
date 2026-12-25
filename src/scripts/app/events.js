import { $ } from '../ui/dom.js';
import { runCommand } from './commands.js';
import { timed } from './timing.js';
import { EVENTS } from '../store/events.js';
import { state, emit, setSession, persistPrefs } from '../store/state.js';
import { rememberExpandedScroll } from '../ui/components/attachments.js';
import { trimScrollSlack, prewarmChat } from '../ui/views/chat-view.js';
import {
  toggleCodeBlock,
  syncCodeOverlay,
  holdPreviewScroll,
  isOnScrollbar,
} from '../ui/code-collapse.js';
import { isImageFile } from '../services/images.js';

/**
 * A single delegated listener resolves `data-command` attributes against the
 * registry. There is no `window.foo = foo` and no inline `onclick` anywhere.
 */

function contextFor(element, event) {
  const owner = element.closest('[data-id]');
  const message = element.closest('[data-index]');
  const call = element.closest('[data-call]');
  const block = element.closest('[data-block]');
  const attachment = element.closest('[data-attachment]');
  return {
    event,
    element,
    id: owner?.dataset.id,
    index: message ? Number.parseInt(message.dataset.index, 10) : undefined,
    key: element.dataset.key,
    // A tool call's `"round.call"` position inside its tools box.
    call: call?.dataset.call,
    // A top-level markdown block's position inside a message body.
    block: block ? Number.parseInt(block.dataset.block, 10) : undefined,
    // An image's position among its message's attachments.
    attachment: attachment ? Number.parseInt(attachment.dataset.attachment, 10) : undefined,
  };
}

/** Run the command an element names. */
function dispatch(element, event) {
  const name = element.dataset.command;
  return timed(name, () => runCommand(name, contextFor(element, event)));
}

/**
 * Commands that run when a mouse or pen button goes down rather than on the
 * click. Opening or closing a box, because rows a streaming reply redraws
 * many times a second may be gone before the button comes back up, and then
 * no click ever fires. Opening a chat from the sidebar, because the time the
 * button is held is time the chat could already be showing. Touch and the
 * keyboard still go through `click`, so scrolling the list by touch opens
 * nothing.
 */
const PRESS_COMMANDS = new Set(['message.toggleCall', 'message.toggleCollapsed']);

function runsOnPress(target) {
  if (PRESS_COMMANDS.has(target.dataset.command)) return true;
  return target.dataset.command === 'chat.open' && Boolean(target.closest('#chat-list'));
}

function installCommandDelegation() {
  /** Whether the latest press already ran its command, so its click must not. */
  let pressRan = false;

  document.addEventListener('pointerdown', (event) => {
    pressRan = false;
    if (event.button !== 0 || event.pointerType === 'touch') return;
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const target = event.target.closest('[data-command]');
    if (!target || !runsOnPress(target)) return;
    if (event.target.matches('input, textarea, select')) return;
    pressRan = true;
    dispatch(target, event);
  });

  document.addEventListener('click', (event) => {
    const target = event.target.closest('[data-command]');
    // The click that ends a press that already ran its command, wherever it
    // lands: what is under the cursor may have changed since the press. A
    // click made with the keyboard (`detail` 0) belongs to no press.
    if (pressRan && event.detail !== 0) {
      pressRan = false;
      if (!target || runsOnPress(target)) return;
    }
    if (!target) return;
    // A form control inside a command element (the role select in an open
    // thinking header) must not trigger it.
    if (event.target.matches('input, textarea, select')) return;
    dispatch(target, event);
  });

  // Catch Ctrl+Click specifically on the model select so we don't open the native dropdown
  document.addEventListener('mousedown', (event) => {
    const select = event.target.closest('#model-select');
    if (select && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      runCommand('thinking.edit', contextFor(select, event));
    }
  });

  document.addEventListener('change', (event) => {
    const cmdElement = event.target.closest('select[data-command], input[data-command]');
    if (cmdElement) {
      dispatch(cmdElement, event);
      return;
    }
    if (event.target.classList.contains('role-select')) {
      const message = event.target.closest('.msg');
      if (!message) return;
      runCommand('message.setRole', {
        event,
        element: event.target,
        index: Number.parseInt(message.dataset.index, 10),
      });
    }
  });
}

/** How long the mouse rests on a chat before it is made ready to open. */
const PREWARM_DELAY_MS = 60;

/** Get a chat ready while the mouse is over it, ahead of the click. */
function installChatPrewarm() {
  const list = $('#chat-list');
  if (!list) return;

  let hovered = null;
  let timer = null;

  list.addEventListener(
    'pointerover',
    (event) => {
      if (event.pointerType === 'touch') return;
      const id = event.target.closest('.chat-item')?.dataset.id ?? null;
      if (id === hovered) return;
      hovered = id;
      clearTimeout(timer);
      if (id && id !== state.data.currentChatId) {
        timer = setTimeout(() => prewarmChat(id), PREWARM_DELAY_MS);
      }
    },
    { passive: true },
  );
  list.addEventListener('pointerleave', () => {
    hovered = null;
    clearTimeout(timer);
  });
}

/**
 * While a message is being edited, a click on its rendered markdown selects
 * the block to edit instead of doing what it normally would: a link inside
 * does not navigate. Ctrl/Cmd+Click keeps its copy meaning. Only the message's
 * own top-level blocks count, never something nested inside one.
 *
 * On any other message, Alt+Click on a block starts an edit with that block
 * already selected.
 *
 * The native default is cancelled on `mousedown`, not just on `click`: that is
 * where the browser starts a text selection, extends it (Shift+Click), or grows
 * it on a double or triple click. `user-select: none` does not stop a
 * selection anchored elsewhere from being stretched across the message, so
 * without this, picking a block could highlight the whole transcript. It also
 * keeps focus in the composer.
 */
function installEditSelection() {
  const container = $('#chat-container');
  if (!container) return;

  const inEditedContent = (event) =>
    state.session.editingMessageIndex !== null &&
    !(event.ctrlKey || event.metaKey) &&
    event.target.closest('.msg.editing > .msg-content');

  /** The block an Alt+Click would start editing, if any. */
  const blockToEdit = (event) =>
    event.altKey && !event.ctrlKey && !event.metaKey
      ? event.target.closest('.msg:not(.thinking):not(.editing) > .msg-content > .md-block')
      : null;

  container.addEventListener('mousedown', (event) => {
    if (event.button !== 0) return;
    if (inEditedContent(event) || blockToEdit(event)) event.preventDefault();
  });

  container.addEventListener('click', (event) => {
    const content = inEditedContent(event);
    if (content) {
      event.preventDefault();
      const block = event.target.closest('.md-block');
      if (!block || block.parentElement !== content) return;
      runCommand('message.selectBlock', contextFor(block, event));
      return;
    }

    const block = blockToEdit(event);
    if (!block) return;
    event.preventDefault();
    // Read first: starting the edit rebuilds the row. If the edit does not
    // start (the user keeps another one), the selection does nothing either.
    const context = contextFor(block, event);
    runCommand('message.edit', context);
    runCommand('message.selectBlock', context);
  });
}

/**
 * A click on a collapsible code block opens or closes it, keeping its code
 * where it is on screen; a collapsing block's preview lands where the click
 * was, room permitting (`ui/code-collapse.js`). Not inside the message being
 * edited: there a click picks the block to edit, and the view must stay
 * exactly as it was. Nor with Alt held, which starts an edit.
 *
 * A collapsed block cannot be scrolled by the user, so every click on it is
 * a toggle. An expanded block may scroll sideways: a click on its scrollbar
 * is not a toggle.
 */
function installCodeCollapseDelegation() {
  document.addEventListener('click', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const pre = event.target.closest('pre.collapsible-code');
    if (!pre) return;
    if (event.target.closest('.msg.editing > .msg-content')) return;

    // Ignore if user is selecting text
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && selection.toString().trim() !== '') return;

    if (isOnScrollbar(pre, event)) return;

    toggleCodeBlock(pre, { clientY: event.clientY });
  });
}

/**
 * `scroll` does not bubble, so it is caught on the way down. It puts a
 * collapsed code preview back if anything but opening and closing scrolled
 * it, and keeps its fade in step; remembers how far the opened image is
 * scrolled, so a redraw can give it back; and lets go of any slack the
 * transcript was given to keep a header still once it is out of view
 * (`ui/views/chat-view.js`).
 */
function installScrollTracking() {
  document.addEventListener(
    'scroll',
    (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.id === 'chat-container') trimScrollSlack();
      else if (target.matches('pre.collapsible-code')) {
        holdPreviewScroll(target);
        syncCodeOverlay(target);
      } else if (target.matches('.attachment-viewer')) rememberExpandedScroll(target);
    },
    { capture: true, passive: true },
  );
}

/** Ctrl/Alt-click affordances: copy code and math blocks. */
function installCopyAffordances() {
  const container = $('#chat-container');
  if (!container) return;

  container.addEventListener('click', (event) => {
    if (!(event.ctrlKey || event.metaKey)) return;
    const target =
      event.target.closest('.katex') || event.target.closest('pre') || event.target.closest('code');
    if (!target) return;

    const text = target.classList.contains('katex')
      ? target.querySelector('annotation')?.textContent ||
        target.querySelector('.katex-mathml math')?.getAttribute('alttext') ||
        ''
      : target.innerText;

    if (!text) return;
    event.preventDefault();
    navigator.clipboard.writeText(text).then(() => {
      target.classList.add('flash');
      setTimeout(() => target.classList.remove('flash'), 100);
    });
  });
}

/* ------------------------------------------------------------------ *
 * Images
 * ------------------------------------------------------------------ */

/** The image files of a paste or drop. Some browsers only expose clipboard files as items. */
function imageFilesFrom(transfer) {
  if (!transfer) return [];
  let files = [...(transfer.files || [])];
  if (!files.length && transfer.items) {
    files = [...transfer.items]
      .filter((item) => item.kind === 'file')
      .map((item) => item.getAsFile())
      .filter(Boolean);
  }
  return files.filter(isImageFile);
}

function carriesFiles(event) {
  return [...(event.dataTransfer?.types || [])].includes('Files');
}

/**
 * Images come in by the attach button, by pasting, or by dropping. A paste
 * counts when it is aimed at the composer or at nothing in particular, never
 * at another field. Text in the same paste still lands in the composer as
 * usual: a textarea ignores the image part.
 */
function installAttachmentInput() {
  document.addEventListener('paste', (event) => {
    if (state.session.view !== 'chat') return;
    const field =
      event.target instanceof Element ? event.target.closest('input, textarea, select') : null;
    if (field && field.id !== 'chat-input') return;
    const files = imageFilesFrom(event.clipboardData);
    if (files.length) runCommand('attachments.add', { event, files });
  });

  const main = $('.main');
  if (main) {
    let depth = 0;
    const clear = () => {
      depth = 0;
      main.classList.remove('drop-target');
    };

    main.addEventListener('dragenter', (event) => {
      if (!carriesFiles(event) || state.session.view !== 'chat') return;
      depth++;
      main.classList.add('drop-target');
    });
    main.addEventListener('dragleave', (event) => {
      if (!carriesFiles(event)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) main.classList.remove('drop-target');
    });
    main.addEventListener('dragover', (event) => {
      if (!carriesFiles(event) || state.session.view !== 'chat') return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    });
    main.addEventListener('drop', (event) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      clear();
      if (state.session.view !== 'chat') return;
      const files = imageFilesFrom(event.dataTransfer);
      if (files.length) runCommand('attachments.add', { event, files });
    });
  }

  // A file dropped anywhere else must not make the browser navigate to it.
  window.addEventListener('dragover', (event) => {
    if (carriesFiles(event)) event.preventDefault();
  });
  window.addEventListener('drop', (event) => {
    if (carriesFiles(event)) event.preventDefault();
    main?.classList.remove('drop-target');
  });
}

/**
 * While Ctrl (or Cmd) is held, whatever a Ctrl+Click would act on shows it:
 * the code block, inline code or formula under the mouse, the model dropdown,
 * or a chat in the sidebar. Only those elements get the `ctrl-target` class.
 * A class on <body> would make the browser restyle every code block and
 * formula in a long transcript each time the key went down, which is what
 * made Ctrl+V and Ctrl+Enter stall.
 */
const CTRL_TARGET = 'ctrl-target';

function installModifierTracking() {
  let held = false;
  let hovered = null;
  let marked = [];

  const sync = () => {
    const next = [];
    if (held && hovered instanceof Element && hovered.isConnected) {
      const block = hovered.closest('pre') || hovered.closest('code');
      for (const element of [
        hovered.closest('.katex'),
        block,
        hovered.closest('#model-select'),
        hovered.closest('.chat-item'),
      ]) {
        if (element && !next.includes(element)) next.push(element);
      }
    }
    for (const element of marked) {
      if (!next.includes(element)) element.classList.remove(CTRL_TARGET);
    }
    for (const element of next) {
      if (!element.classList.contains(CTRL_TARGET)) element.classList.add(CTRL_TARGET);
    }
    marked = next;
  };

  document.addEventListener(
    'mouseover',
    (event) => {
      hovered = event.target;
      if (held || marked.length) sync();
    },
    { passive: true },
  );
  document.documentElement.addEventListener('mouseleave', () => {
    hovered = null;
    if (marked.length) sync();
  });

  const isModifier = (event) => event.key === 'Control' || event.key === 'Meta';
  window.addEventListener('keydown', (event) => {
    if (!isModifier(event) || held) return;
    held = true;
    sync();
  });
  window.addEventListener('keyup', (event) => {
    if (!isModifier(event)) return;
    held = false;
    sync();
  });
  window.addEventListener('blur', () => {
    held = false;
    sync();
  });
}

/** Live-bind the textareas so no value is ever read back out of the DOM. */
function installEditorBindings() {
  const resizable = [$('#chat-input'), $('#thinking-input'), $('#chat-search-input')].filter(
    Boolean,
  );

  const observer = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const height = entry.target.style.height;
      if (!height || height === state.session.promptHeight) continue;
      setSession({ promptHeight: height }, { silent: true });
      persistPrefs();
      for (const input of resizable) {
        if (input !== entry.target) input.style.height = height;
      }
    }
  });

  for (const input of resizable) {
    input.style.height = state.session.promptHeight;
    observer.observe(input);
  }

  // Typing changes what the open chat would send: its counts follow, and a
  // named chat shows them instead of its name (Counts While Editing).
  const chatInput = $('#chat-input');
  if (chatInput) {
    let frame = 0;
    chatInput.addEventListener('input', () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        runCommand('chat.revealStats');
      });
    });
  }

  const settingsInput = $('#settings-input');
  if (settingsInput) {
    settingsInput.addEventListener('input', (event) => {
      setSession({ settingsDraft: event.target.value }, { silent: true });
    });
  }

  // The chats page re-searches as the query is typed; only its results redraw.
  const searchInput = $('#chat-search-input');
  if (searchInput) {
    searchInput.addEventListener('input', (event) => {
      setSession(
        { chatSearch: { ...state.session.chatSearch, query: event.target.value } },
        { silent: true },
      );
      emit(EVENTS.SEARCH);
    });
  }
}

export function installEventHandlers() {
  installCommandDelegation();
  installChatPrewarm();
  installEditSelection();
  installCodeCollapseDelegation();
  installScrollTracking();
  installCopyAffordances();
  installAttachmentInput();
  installModifierTracking();
  installEditorBindings();
}

