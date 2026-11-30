import { $ } from '../ui/dom.js';
import { EVENTS } from '../store/events.js';
import {
  state,
  emit,
  currentChat,
  setSession,
  persistPrefs,
  persistConfig,
} from '../store/state.js';
import * as conversation from '../services/conversation.js';
import * as settings from '../services/settings.js';
import * as transfer from '../services/transfer.js';
import * as models from '../services/models.js';
import * as images from '../services/images.js';
import * as videos from '../services/videos.js';
import { syncVideoFrames } from '../services/video-frames.js';
import { pickJSONText, pickFiles, downloadBlob } from '../services/file-io.js';
import { copyImageBlob } from '../services/clipboard.js';
import { isRetryable, isCollapsed, messageMarkdown } from '../ui/components/message.js';
import { setSettingsEditorValue } from '../ui/components/input-area.js';
import { hydrateConnectionForm } from '../ui/components/connection-form.js';
import { syncExpandedImage } from '../ui/components/attachments.js';
import { scrollToMessage, positionAtEnd, keepStill } from '../ui/views/chat-view.js';
import { rowAt } from '../ui/rows.js';
import { sourceBlocks } from '../ui/markdown.js';
import { isSendable, isEditable, isThinking, isPreamble } from '../core/roles.js';
import { attachmentsOf, isVideo } from '../core/attachments.js';
import { callAt } from '../core/thinking.js';
import { isPerModel } from '../core/settings-schema.js';
import { chatTimestamp } from '../core/chat-dates.js';
import { chatName } from '../core/chat-summary.js';
import { SEARCH_MODES } from '../core/chat-search.js';
import { nextRange, sameRange, editSlice, applyEdit } from '../core/edit-range.js';
import { ICON_CHECK } from '../ui/icons.js';

/**
 * Every user action, in one registry. Markup references these by name via
 * `data-command`; nothing is bound to `window` and there are no inline
 * `onclick` attributes anywhere.
 *
 * Each command receives `{ event, element, id, index, key, call, block,
 * attachment, files }`, where `call` is the `"round.call"` position of a tool
 * call inside a thinking message, `block` the index of a markdown block inside
 * a message body, `attachment` the index of an image among a message's (or a
 * tool call's) attachments, and `files` the files of a paste or drop.
 */

/** The pages of the settings view (`ui/views/settings-view.js`). */
const SETTINGS_PAGES = [
  'main',
  'imageModels',
  'imageToolModels',
  'videoModels',
  'videoToolModels',
  'modelFilter',
];

/** The settings Auto-Purge goes by: changing them may delete chats at once. */
const PURGE_KEYS = ['autoPurgeDays', 'autoPurgeMaxMB'];

/** How long a message found by a search stays highlighted after opening its chat. */
const REVEAL_MS = 600;

/** How long a copy button shows its check mark. */
const COPIED_MS = 1500;

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

/**
 * Back to the transcript from the settings or the chats page. `silent`
 * switches the view without redrawing anything: for an action that is about
 * to show another chat, so the one on screen is not drawn first for nothing.
 * The caller emits `EVENTS.SESSION` once the new chat is up.
 */
function showTranscript(patch = {}, { silent = false } = {}) {
  setSession(
    {
      view: 'chat',
      settingsPage: 'main',
      activeSettingKey: null,
      settingsDraft: null,
      editingThinking: false,
      ...patch,
    },
    { silent },
  );
}

/**
 * The model a setting is edited for: the one picked in the settings view,
 * if the setting may be overridden per model; otherwise null, the global value.
 */
function settingScope(key, model = state.session.settingsModel) {
  return model && isPerModel(key) ? model : null;
}

/** Whether the setting open in the editor holds a change that was not saved. */
function hasUnsavedSetting() {
  const { activeSettingKey: key, settingsDraft: draft } = state.session;
  if (!key) return false;
  const loaded = settings.readEditorValue(key, settingScope(key));
  return (draft ?? loaded) !== loaded;
}

/** The current values of the Auto-Purge settings, to put back if the user backs out. */
function purgeValues() {
  return Object.fromEntries(PURGE_KEYS.map((key) => [key, state.data.config[key]]));
}

/* ---- Counts in place of a named chat's name ---- */

/**
 * The user did something to the open chat that changes what it would send:
 * a named chat shows its counts instead of its name (Counts While Editing)
 * until another chat is opened or a message is sent. Every chat's shown
 * counts follow too.
 */
function revealStats() {
  const id = state.data.currentChatId;
  if (!id) return;
  if (chatName(currentChat()) && state.session.revealStatsChatId !== id) {
    setSession({ revealStatsChatId: id }, { silent: true });
  }
  emit(EVENTS.CONTEXT, { chatId: id });
}

/** Back to showing a named chat's name. */
function concealStats() {
  const id = state.session.revealStatsChatId;
  if (id === null) return;
  setSession({ revealStatsChatId: null }, { silent: true });
  emit(EVENTS.CONTEXT, { chatId: id });
}

/** The session fields of an edit's selected blocks, cleared. */
const NO_EDIT_RANGE = { editingRange: null, editingSource: null, editingLoaded: null };

/**
 * End the edit in progress, if any, without saving. The row is repainted in
 * place (`anchored`), so the transcript does not move.
 */
function stopEditing() {
  const index = state.session.editingMessageIndex;
  if (index === null) return;
  setSession({ editingMessageIndex: null, ...NO_EDIT_RANGE }, { silent: true });
  const input = $('#chat-input');
  if (input) {
    input.value = '';
    input.style.height = state.session.promptHeight;
    input.style.whiteSpace = '';
    input.style.overflowX = '';
  }
  emit(EVENTS.MESSAGE, { index, anchored: true });
  emit(EVENTS.EDIT);
}

/** Whether the composer holds text the edit has not saved. */
function hasUnsavedEdit() {
  const value = $('#chat-input')?.value ?? '';
  const loaded = state.session.editingLoaded;
  return loaded === null ? value !== '' : value !== loaded;
}

/** True when there is nothing to lose, or the user agrees to lose it. */
function confirmDiscard() {
  return !hasUnsavedEdit() || confirm('Discard your changes to the part being edited?');
}

/**
 * Make `range` (a run of blocks) the part of `message` being edited: remember
 * it against the content it was taken from, and load its source into the
 * composer.
 */
function loadEditRange(message, range) {
  const content = message.content || '';
  const slice = editSlice(content, sourceBlocks(content), range);
  if (!slice) return;

  setSession(
    { editingRange: range, editingSource: content, editingLoaded: slice.body },
    { silent: true },
  );

  const input = $('#chat-input');
  if (input) {
    input.value = slice.body;
    input.scrollTop = 0;
  }
  // Rendered first: the composer is read-only until a block is selected.
  emit(EVENTS.EDIT);
  input?.focus({ preventScroll: true });
}

/**
 * Nothing selected any more: the edit stays open, back where it was when it
 * started, with an empty read-only composer waiting for a pick.
 */
function clearEditRange() {
  setSession(NO_EDIT_RANGE, { silent: true });
  const input = $('#chat-input');
  if (input) {
    input.value = '';
    input.scrollTop = 0;
  }
  emit(EVENTS.EDIT);
}

function collapseSidebarOnMobile() {
  if (window.innerWidth <= 768 && !state.session.sidebarHidden) {
    setSession({ sidebarHidden: true }, { silent: true });
    persistPrefs();
  }
}

/** Open the advanced settings, or close them if they are open. */
function toggleSettings() {
  if (state.session.view === 'settings') {
    showTranscript();
    return;
  }
  stopEditing();
  setSession({
    view: 'settings',
    settingsPage: 'main',
    activeSettingKey: null,
    settingsDraft: null,
    editingThinking: false,
  });
}

/** Open the chats page, or close it if it is open. */
function toggleChats() {
  if (state.session.view === 'chats') {
    showTranscript();
    return;
  }
  stopEditing();
  setSession({
    view: 'chats',
    settingsPage: 'main',
    activeSettingKey: null,
    settingsDraft: null,
    editingThinking: false,
  });
  collapseSidebarOnMobile();
  $('#chat-search-input')?.focus();
}

/** Change the chats page's search, and redraw what depends on it. */
function setSearch(patch) {
  setSession({ chatSearch: { ...state.session.chatSearch, ...patch } });
}

/** Scroll a message of the open chat into view, and flash it. */
function revealMessage(index) {
  scrollToMessage(index);
  const element = rowAt(index);
  if (!element) return;
  element.classList.add('flash');
  setTimeout(() => element.classList.remove('flash'), REVEAL_MS);
}

/** Show a check mark on a copy button for a moment (or "Copied" on a text button). */
function flashCopied(element) {
  if (!element) return;
  const originalHTML = element.innerHTML;
  if (element.classList.contains('icon-btn')) element.innerHTML = ICON_CHECK;
  else element.textContent = 'Copied';
  setTimeout(() => {
    element.innerHTML = originalHTML;
  }, COPIED_MS);
}

/** Replace the images waiting in the composer. */
function setPendingAttachments(list) {
  setSession({ pendingAttachments: list }, { silent: true });
  emit(EVENTS.COMPOSER);
}

/* ---- Keeping a clicked header still ---- */

/** The header of a tool call, as it is on screen now. */
function callHeaderOf(index, call) {
  return (
    rowAt(index)?.querySelector(`.tool-call[data-call="${CSS.escape(call)}"] > .tool-call-header`) ||
    null
  );
}

/** A part of a row (its header, its attachments header), as it is on screen now. */
function rowPartOf(index, selector) {
  return rowAt(index)?.querySelector(`:scope > ${selector}`) || null;
}

/**
 * Before a request built from `messages` goes out: if any image in them is
 * only a placeholder, say so, and let the user back out to restore it.
 *
 * Asked once per set of placeholders: once the user agrees, those images are
 * not asked about again this session. Only a placeholder they have not agreed
 * to yet brings the warning back. Resolves with whether to go ahead.
 */
async function confirmPlaceholders(messages) {
  const { hashes, unconfirmed } = await images.placeholdersToConfirm(messages);
  if (!unconfirmed.length) return true;

  // By hash: an image shown in several places (a tool call and the answer
  // after it, say) is one image.
  const count = hashes.length;
  const subject =
    count === 1
      ? 'An image in this chat is only a placeholder'
      : `${count} images in this chat are only placeholders`;
  const fresh =
    unconfirmed.length < hashes.length
      ? ` (${unconfirmed.length} new since you last confirmed)`
      : '';
  const them = count === 1 ? 'it' : 'them';

  const proceed = confirm(
    `${subject}${fresh}: the original is no longer stored.\n\n` +
      `Unless you restore ${them} first (open the image and use its restore button), ` +
      `the pixelated placeholder, scaled up to the original size, will be sent instead.\n\n` +
      'Send anyway?',
  );
  if (proceed) images.acknowledgePlaceholders(hashes);
  return proceed;
}

/**
 * The attachment at `at` of message `index` — or, with `call`, of that tool
 * call inside it — if it still exists.
 */
function attachmentAt(index, at, call = null) {
  const message = currentChat()?.messages[index];
  const holder = call ? callAt(message, call) : message;
  return attachmentsOf(holder)[at] || null;
}

/** Whether `index` and `at` address an image of the message being edited. */
function isEditedAttachment(index, at) {
  return (
    Number.isInteger(index) &&
    Number.isInteger(at) &&
    state.session.editingMessageIndex === index &&
    Boolean(attachmentAt(index, at))
  );
}

/** Ask before an imported set of settings replaces the current one. */
function confirmSettingsImport(imported) {
  const enablesCode =
    transfer.importedCodeExecution(imported) && !state.data.config.jsExecution;
  return confirm(
    'Replace your current settings with the ones in this file?\n\n' +
      'Per-model overrides, identified image and video models and the model filter are replaced too. ' +
      'Your API key is kept unless the file holds one, and your chats are not changed.' +
      (enablesCode
        ? '\n\nThis file turns Code Execution ON: the model will be able to run JavaScript in this page.'
        : ''),
  );
}

/**
 * After an Auto-Purge setting changed: if chats would be deleted now, ask
 * first. Cancelling puts back `previous` (`{ key: value }`, what each had
 * before). Resolves with whether the new values stand.
 */
async function guardPurge(previous) {
  const doomed = conversation.purgeCandidates();
  if (!doomed.length) return true;

  const proceed = confirm(
    `Auto-Purge now deletes ${conversation.purgeRulesText()}. ` +
      `${doomed.length} chat(s) will be deleted now, and others later by the same rules. ` +
      'Named chats and the open chat are kept.\n\n' +
      'Delete them now? Cancel keeps them and restores the previous Auto-Purge values.',
  );
  if (!proceed) {
    for (const [key, value] of Object.entries(previous)) {
      const restored = value === undefined || value === null ? '' : String(value);
      await settings.saveSetting(key, restored);
    }
    return false;
  }
  await conversation.removeChats(doomed.map((chat) => chat.id));
  return true;
}

/**
 * Import a file made by any export. `expect` ('chats' or 'settings') refuses
 * the other kind; null takes either. Settings replace the current ones,
 * after asking.
 */
async function importFile(expect = null) {
  const text = await pickJSONText();
  if (!text) return;

  let parsed;
  try {
    parsed = transfer.parseImport(text);
  } catch (error) {
    alert(`Failed to import: ${error.message}`);
    return;
  }

  if (expect && parsed.kind !== expect) {
    alert(
      parsed.kind === 'settings'
        ? 'This file holds settings, not chats. Import it with Import Settings, in the settings.'
        : 'This file holds chats, not settings. Import it with Import Chats, on the chats page.',
    );
    return;
  }

  if (parsed.kind === 'settings') {
    if (!confirmSettingsImport(parsed.settings)) return;
    const previousPurge = purgeValues();
    try {
      setSession(
        { activeSettingKey: null, settingsDraft: null, settingsModel: null },
        { silent: true },
      );
      await transfer.applySettings(parsed.settings);
      hydrateConnectionForm();
      await guardPurge(previousPurge);
      alert('Settings imported.');
    } catch (error) {
      alert(`Failed to import settings: ${error.message}`);
    }
    return;
  }

  try {
    const added = await transfer.addChats(parsed.chats);
    alert(`Successfully imported ${added} new chat(s).`);
  } catch (error) {
    alert(`Failed to import chats: ${error.message}`);
  }
}

/** The restore button of an opened video placeholder: only its original restores it. */
async function restoreVideo(target) {
  if (videos.videoUrlFor(target.hash)) return;
  const files = await pickFiles({ multiple: true, accept: 'video/*' });
  if (!files.length) return;

  const targets = files.length > 1 ? videos.placeholderVideoHashes() : [target.hash];
  const { matches, unmatched } = await videos.matchVideoFiles(files, targets);
  if (!matches.size) {
    alert(
      files.length > 1
        ? 'None of the selected videos is the original of a placeholder, so nothing was replaced.'
        : `"${files[0].name}" is not the original of this video: its contents differ, so nothing was replaced.`,
    );
    return;
  }
  videos.restoreVideos(matches);
  syncVideoFrames();
  if (unmatched.length) {
    alert(
      `Restored ${matches.size} video(s). ${unmatched.length} of the selected videos ` +
        'matched no placeholder and were ignored.',
    );
  }
}

/* ------------------------------------------------------------------ *
 * Commands
 * ------------------------------------------------------------------ */

export const commands = {
  /* ---- chrome ---- */

  'ui.toggleSidebar': () => {
    setSession({ sidebarHidden: !state.session.sidebarHidden });
    persistPrefs();
  },

  'ui.toggleTitle': () => {
    setSession({ titleHidden: !state.session.titleHidden });
    persistPrefs();
  },

  'ui.toggleTheme': () => {
    setSession({ theme: state.session.theme === 'dark' ? 'light' : 'dark' });
    persistPrefs();
  },

  /* ---- chats ---- */

  'chat.new': async ({ event } = {}) => {
    if (event?.altKey) return importFile(null);
    stopEditing();
    concealStats();
    showTranscript({}, { silent: true });
    await conversation.createChat();
    collapseSidebarOnMobile();
    emit(EVENTS.SESSION);
    $('#chat-input')?.focus();
    return undefined;
  },

  /**
   * Open a chat. From a search result on the chats page (`key`, the index of
   * the first matching message), that message is scrolled into view. The
   * chat is drawn once: the view switches silently, the chat opens, and only
   * then does the rest of the page follow.
   */
  'chat.open': async ({ event, id, key }) => {
    if (event?.altKey) {
      event.preventDefault();
      transfer.exportChat(id);
      return;
    }
    if (event?.ctrlKey || event?.metaKey) {
      event.preventDefault();
      commands['chat.copyTranscript']({ id, element: event.target });
      return;
    }
    const fromSearch = state.session.view === 'chats';
    const at = Number.parseInt(key, 10);
    stopEditing();
    if (id !== state.data.currentChatId) concealStats();

    // Already on screen: nothing to rebuild, only the place opening it puts you.
    if (state.session.view === 'chat' && id === state.data.currentChatId && !state.session.editingThinking) {
      positionAtEnd();
      collapseSidebarOnMobile();
      emit(EVENTS.SESSION);
      return;
    }

    showTranscript({}, { silent: true });
    await conversation.openChat(id);
    collapseSidebarOnMobile();
    emit(EVENTS.SESSION);

    if (fromSearch && Number.isInteger(at)) revealMessage(at);
  },

  /** Open or close the chats page: a click on the Your Chats heading. */
  'chats.toggle': () => {
    toggleChats();
  },

  /**
   * Fold or unfold one date group of the chat list, named by its heading
   * (`key`). Only the list is redrawn.
   */
  'chat.toggleGroup': ({ key }) => {
    if (!key) return;
    const collapsed = new Set(state.session.collapsedChatGroups || []);
    if (collapsed.has(key)) collapsed.delete(key);
    else collapsed.add(key);
    setSession({ collapsedChatGroups: [...collapsed] }, { silent: true });
    emit(EVENTS.CHATS);
  },

  /** The composer changed, or anything else that changes the open chat's counts. */
  'chat.revealStats': () => {
    revealStats();
  },

  'chat.copyTranscript': ({ id, element }) => {
    const chat = state.data.chats.find((entry) => entry.id === id);
    if (!chat) return;

    // The transcript is the conversation as the model sees it: no errors and
    // no reasoning, but tool calls, their results and the text written
    // alongside them included. A thinking message with none of those
    // contributes nothing.
    const body = chat.messages
      .filter(isSendable)
      .map((message) => ({ message, text: messageMarkdown(message, { reasoning: false }) }))
      .filter(({ message, text }) => text || !isThinking(message))
      .map(({ message, text }) => {
        const label = isThinking(message) ? 'TOOLS' : message.role.toUpperCase();
        return `## ${label}\n${text}\n\n`;
      })
      .join('');

    const name = chatName(chat);
    const created = chatTimestamp(chat);
    const heading = name
      ? `# ${name}`
      : created
        ? `# Chat from ${new Date(created).toLocaleString()}`
        : '# Chat';

    navigator.clipboard.writeText(`${heading}\n\n${body}`.trim()).then(() => {
      const item = element?.closest('[data-id]');
      if (!item) return;
      item.classList.add('flash');
      setTimeout(() => item.classList.remove('flash'), 150);
    });
  },

  /**
   * Name a chat, or rename it. Leaving the name empty removes it. A named
   * chat shows its name in the sidebar and is kept by Auto-Purge and Reset
   * Chats.
   */
  'chat.rename': async ({ id }) => {
    const chat = state.data.chats.find((entry) => entry.id === id);
    if (!chat) return;
    const name = prompt(
      'Name this chat. A named chat is kept by Auto-Purge and Reset Chats.\nLeave it empty to remove the name.',
      chatName(chat),
    );
    if (name === null) return;
    await conversation.renameChat(id, name);
  },

  /** Delete a chat. A named one is asked about first. */
  'chat.delete': async ({ id }) => {
    const chat = state.data.chats.find((entry) => entry.id === id);
    if (!chat) return;
    const name = chatName(chat);
    if (name && !confirm(`Delete "${name}"? This cannot be undone.`)) return;
    if (id === state.data.currentChatId) {
      stopEditing();
      concealStats();
    }
    const leaving = state.session.view === 'settings';
    if (leaving) showTranscript({}, { silent: true });
    await conversation.removeChat(id);
    if (leaving) emit(EVENTS.SESSION);
  },

  /* ---- chats page ---- */

  /** The open chat as a JSON file: Export Current Chat. */
  'chat.exportCurrent': () => {
    const id = state.data.currentChatId;
    if (id) transfer.exportChat(id);
  },

  /** Every chat as one JSON file: Export All Chats. */
  'chat.export': () => transfer.exportAllChats(),

  /** Import one chat or all chats: Import Chats. */
  'chats.import': () => importFile('chats'),

  /**
   * Delete every chat that has no name, after asking: Reset Chats. A reply
   * in progress is stopped first.
   */
  'chat.resetAll': async () => {
    const chats = state.data.chats;
    const removable = chats.filter((chat) => !chatName(chat));
    if (!removable.length) return;
    const named = chats.length - removable.length;

    const question =
      `Delete ${removable.length} chat(s)? This cannot be undone.` +
      (named ? `\n\n${named} named chat(s) are kept.` : '') +
      '\n\nUse Export All Chats first to keep a copy.';
    if (!confirm(question)) return;

    if (state.runtime.generation.active) conversation.abortGeneration();
    if (removable.some((chat) => chat.id === state.data.currentChatId)) {
      stopEditing();
      concealStats();
    }
    await conversation.removeChats(removable.map((chat) => chat.id));
  },

  /** How the search text is matched: Contains, Wildcard or Regex. */
  'chats.setSearchMode': ({ element }) => {
    const value = element?.value;
    const mode = SEARCH_MODES.some((entry) => entry.value === value) ? value : 'text';
    if (mode !== state.session.chatSearch.mode) setSearch({ mode });
  },

  'chats.toggleCase': () => {
    setSearch({ caseSensitive: !state.session.chatSearch.caseSensitive });
  },

  /* ---- composing ---- */

  'chat.send': async ({ event } = {}) => {
    if (state.runtime.generation.active) {
      conversation.abortGeneration();
      return;
    }
    const input = $('#chat-input');
    if (!input) return;
    const text = input.value ?? '';
    const pending = state.session.pendingAttachments || [];
    if (!text.trim() && !pending.length) return;

    // Shift+Send never reaches the API, so nothing is sent as a placeholder.
    const skipApi = Boolean(event?.shiftKey);
    if (!skipApi && !(await confirmPlaceholders(currentChat()?.messages || []))) {
      return;
    }

    input.value = '';
    // Submitting a message is what puts a named chat's name back.
    concealStats();
    setPendingAttachments([]);
    try {
      await conversation.sendMessage({ text, attachments: pending, skipApi });
    } catch (error) {
      input.value = text;
      setPendingAttachments(pending);
      alert(error.message);
    }
  },

  /* ---- attachments ---- */

  /**
   * The attach button: pick image files, which go wherever a paste would
   * (the message being edited, or the composer). Not while a reply is being
   * processed: the button is hidden then.
   */
  'attachments.pick': async () => {
    if (state.session.view !== 'chat' || state.session.editingThinking) return;
    if (state.runtime.generation.active) return;
    const files = await pickFiles({ multiple: true, accept: 'image/*' });
    if (files.length) await commands['attachments.add']({ files });
  },

  /**
   * Images pasted, dropped or picked. While a message is being edited they
   * are added to it; otherwise they wait in the composer for the next send.
   */
  'attachments.add': async ({ files } = {}) => {
    if (state.session.view !== 'chat') return;
    const list = [...(files || [])].filter(images.isImageFile);
    if (!list.length) return;

    const { records, errors } = await images.ingestImages(list);
    if (errors.length) alert(errors.join('\n'));
    if (!records.length) return;

    const index = state.session.editingMessageIndex;
    if (index !== null) {
      await conversation.addAttachments(index, records);
      revealStats();
      return;
    }
    setPendingAttachments([...(state.session.pendingAttachments || []), ...records]);
    revealStats();
  },

  'attachments.removePending': ({ key }) => {
    const at = Number.parseInt(key, 10);
    const list = state.session.pendingAttachments || [];
    if (!Number.isInteger(at) || !list[at]) return;
    setPendingAttachments(list.filter((_, i) => i !== at));
    revealStats();
  },

  /**
   * Open an image across its whole attachments area. Nothing is redrawn: the
   * figure is shown as open in place (`syncExpandedImage`), and stays open
   * through later redraws of its row.
   */
  'attachments.expand': ({ index, attachment: at, call }) => {
    const target = attachmentAt(index, at, call);
    if (!target) return;
    const current = state.session.expandedImage;
    if (
      current &&
      current.chatId === state.data.currentChatId &&
      current.index === index &&
      current.call === (call || null) &&
      current.at === at &&
      current.hash === target.hash
    ) {
      return;
    }
    setSession(
      {
        expandedImage: {
          chatId: state.data.currentChatId,
          index,
          call: call || null,
          at,
          hash: target.hash,
          scrollTop: 0,
        },
      },
      { silent: true },
    );
    syncExpandedImage();
    rowAt(index)?.querySelector('.attachment.expanded')?.scrollIntoView({ block: 'nearest' });
  },

  /** Close the opened image: X, or Esc. */
  'attachments.collapse': () => {
    if (!state.session.expandedImage) return;
    setSession({ expandedImage: null }, { silent: true });
    syncExpandedImage();
  },

  /** Save an image's (or video's) original as a file. A placeholder has none to save. */
  'attachments.download': async ({ index, attachment: at, call }) => {
    const target = attachmentAt(index, at, call);
    if (!target) return;
    const video = isVideo(target);
    const blob = video
      ? await videos.originalVideoBlob(target.hash)
      : await images.originalBlob(target.hash);
    if (!blob) {
      alert(
        `Only a placeholder of this ${video ? 'video' : 'image'} is stored: restore the original first.`,
      );
      return;
    }
    downloadBlob(blob, target.name);
  },

  /** Copy an image's original to the clipboard, as PNG. Videos cannot be copied. */
  'attachments.copy': async ({ index, attachment: at, call, element }) => {
    const target = attachmentAt(index, at, call);
    if (!target || isVideo(target)) return;
    try {
      await copyImageBlob(images.originalBlob(target.hash));
    } catch (error) {
      alert(`Could not copy the image: ${error.message}`);
      return;
    }
    flashCopied(element);
  },

  /** Remove an image from the message being edited. */
  'attachments.remove': async ({ index, attachment }) => {
    if (!isEditedAttachment(index, attachment)) return;
    await conversation.removeAttachment(index, attachment);
    revealStats();
  },

  /**
   * Move an image of the message being edited one place earlier (`key` -1)
   * or later (`key` 1).
   */
  'attachments.move': async ({ index, attachment: at, key }) => {
    const step = Number.parseInt(key, 10);
    if (step !== -1 && step !== 1) return;
    if (!isEditedAttachment(index, at)) return;
    await conversation.moveAttachment(index, at, at + step);
    revealStats();
  },

  /**
   * The replace button of an image in the message being edited: pick one
   * file and put it in that image's place, for good. Replacing is the point,
   * so there is no warning when the file is a different image; picking the
   * image's own original simply restores it.
   */
  'attachments.replace': async ({ index, attachment: at }) => {
    if (!isEditedAttachment(index, at)) return;
    const target = attachmentAt(index, at);

    const [file] = await pickFiles({ multiple: false, accept: 'image/*' });
    if (!file) return;

    let record;
    try {
      record = await images.ingestImage(file);
    } catch (error) {
      alert(error.message);
      return;
    }

    // The message may have changed, or the edit ended, while the picker was open.
    if (state.session.editingMessageIndex !== index) return;
    const current = attachmentAt(index, at);
    if (!current || current.hash !== target.hash) return;
    await conversation.replaceAttachment(index, at, record);
    revealStats();
  },

  /**
   * The restore button of an opened placeholder: pick files to bring back
   * originals. The placeholder may be a message's image or one a tool call
   * generated (`call`).
   *
   *   - Several files: each is matched to placeholders by hash, across every
   *     chat. Files that match nothing are ignored; if none match, nothing
   *     is replaced at all.
   *   - One file: if it is this placeholder's original, it is restored. If
   *     not, the user is warned, and may use it anyway: the attachment then
   *     becomes that image, for good. A generated image is never swapped for
   *     another: only its original restores it.
   *   - A video is only ever restored by its original.
   */
  'attachments.restore': async ({ index, attachment: at, call }) => {
    const target = attachmentAt(index, at, call);
    if (!target) return;
    if (isVideo(target)) {
      await restoreVideo(target);
      return;
    }
    if (images.imageUrlFor(target.hash)) return;

    const files = await pickFiles({ multiple: true, accept: 'image/*' });
    if (!files.length) return;

    if (files.length > 1) {
      const { matches, unmatched } = await images.matchImageFiles(files, images.placeholderHashes());
      if (!matches.size) {
        alert('None of the selected images is the original of a placeholder, so nothing was replaced.');
        return;
      }
      images.restoreOriginals(matches);
      if (unmatched.length) {
        alert(
          `Restored ${matches.size} image(s). ${unmatched.length} of the selected images ` +
            'matched no placeholder and were ignored.',
        );
      }
      return;
    }

    const [file] = files;
    const { matches } = await images.matchImageFiles([file], [target.hash]);
    if (matches.size) {
      images.restoreOriginals(matches);
      return;
    }

    if (call || target.frame) {
      alert(`"${file.name}" is not the original of this image: its contents differ, so nothing was replaced.`);
      return;
    }

    const proceed = confirm(
      `"${file.name}" is not the original of this placeholder: its contents differ.\n\n` +
        'Use it anyway? The placeholder will be replaced by this image permanently.',
    );
    if (!proceed) return;

    let record;
    try {
      record = await images.ingestImage(file);
    } catch (error) {
      alert(error.message);
      return;
    }

    // The chat may have changed while the picker was open.
    const current = attachmentAt(index, at);
    if (!current || current.hash !== target.hash) return;
    await conversation.replaceAttachment(index, at, record);
  },

  /* ---- messages ---- */

  'message.copy': ({ index, element }) => {
    const message = currentChat()?.messages[index];
    if (!message) return;

    const textToCopy = messageMarkdown(message);
    if (!textToCopy) return;

    navigator.clipboard.writeText(textToCopy).then(() => flashCopied(element));
  },

  /**
   * Enter edit mode. Nothing in the transcript moves; only the row's buttons
   * change. The user then clicks the block of the message to edit, and may
   * Shift+Click another to extend the selection to it (see
   * `message.selectBlock`), or select every block at once
   * (`message.selectAll`). A message with no blocks to click (an empty one)
   * is loaded whole straight away.
   */
  'message.edit': ({ index }) => {
    const chat = currentChat();
    const message = chat?.messages[index];
    // A thinking message is structured rounds, and a preamble belongs to the
    // calls after it: neither is text the composer could hold.
    if (!message || !isEditable(message)) return;

    const previous = state.session.editingMessageIndex;
    if (previous === index) return;
    if (previous !== null && !confirmDiscard()) return;

    stopEditing();
    setSession(
      { editingMessageIndex: index, editingThinking: false, ...NO_EDIT_RANGE },
      { silent: true },
    );
    // A text selection left over from before the edit would otherwise stay
    // highlighted across the transcript while a block is being picked.
    window.getSelection()?.removeAllRanges();
    emit(EVENTS.MESSAGE, { index, anchored: true });
    revealStats();

    const input = $('#chat-input');
    if (input) input.value = '';

    if (!sourceBlocks(message.content).length) {
      loadEditRange(message, { start: 0, end: 0, anchor: 0 });
      return;
    }
    emit(EVENTS.EDIT);
  },

  /**
   * A click on block `block` of the message being edited.
   *
   *   - A plain click selects that block alone (replacing any selection), or
   *     deselects it if it was the only one selected, returning the edit to
   *     picking.
   *   - A Shift+Click while something is selected selects every block from
   *     the one first clicked to this one, both included.
   *
   * See `nextRange`. A click that leaves the selection as it was does nothing,
   * so it cannot throw away text typed into the composer.
   */
  'message.selectBlock': ({ event, index, block }) => {
    if (index !== state.session.editingMessageIndex || !Number.isInteger(block)) return;
    const message = currentChat()?.messages[index];
    if (!message) return;

    const content = message.content || '';
    const blocks = sourceBlocks(content);
    if (block < 0 || block >= blocks.length) return;

    // A selection made on different text says nothing about this one.
    const current = state.session.editingSource === content ? state.session.editingRange : null;
    const range = nextRange(current, block, { extend: Boolean(event?.shiftKey) });
    if (range && sameRange(current, range)) return;

    if (!confirmDiscard()) return;
    if (range) loadEditRange(message, range);
    else clearEditRange();
  },

  /**
   * Select every block of the message being edited, as if the first had been
   * clicked and the last Shift+Clicked. A message with no blocks is already
   * loaded whole, and a selection that already covers everything is left
   * alone, so neither can throw away text typed into the composer.
   */
  'message.selectAll': () => {
    const index = state.session.editingMessageIndex;
    if (index === null) return;
    const message = currentChat()?.messages[index];
    if (!message) return;

    const content = message.content || '';
    const blocks = sourceBlocks(content);
    if (!blocks.length) return;

    const range = { start: 0, end: blocks.length - 1, anchor: 0 };
    const current = state.session.editingSource === content ? state.session.editingRange : null;
    if (sameRange(current, range)) return;

    if (!confirmDiscard()) return;
    loadEditRange(message, range);
  },

  /**
   * Splice the composer's text back in place of the selected blocks. With
   * nothing selected there is nothing to save, and the edit just ends. If the
   * message changed after the blocks were picked, the offsets no longer mean
   * anything: nothing is written, the text stays in the composer, and the user
   * picks again. Resolves with whether the edit ended.
   */
  'message.saveEdit': async () => {
    const index = state.session.editingMessageIndex;
    if (index === null) return false;
    const message = currentChat()?.messages[index];
    if (!message) return false;

    const { editingRange: range, editingSource: source } = state.session;

    if (!range) {
      if (!confirmDiscard()) return false;
      stopEditing();
      return true;
    }

    const content = message.content || '';
    if (content !== source) {
      setSession(NO_EDIT_RANGE, { silent: true });
      emit(EVENTS.EDIT);
      alert(
        'This message changed while you were editing it, so your edit was not saved. ' +
          'Your text is still in the composer; select the part to edit again.',
      );
      return false;
    }

    const slice = editSlice(content, sourceBlocks(content), range);
    if (!slice) return false;

    const next = applyEdit(slice, $('#chat-input')?.value ?? '');
    if (next !== content) await conversation.updateMessage(index, { content: next });

    stopEditing();
    revealStats();
    return true;
  },

  'message.cancelEdit': () => {
    stopEditing();
  },

  'message.toggleWrap': () => {
    const input = $('#chat-input');
    if (!input) return;
    const wrapped = input.style.whiteSpace === 'pre';
    input.style.whiteSpace = wrapped ? 'pre-wrap' : 'pre';
    input.style.overflowX = wrapped ? 'hidden' : 'auto';
  },

  /** Expand or collapse a thinking message, its header staying where it is on screen. */
  'message.toggleCollapsed': async ({ index }) => {
    const message = currentChat()?.messages[index];
    if (!message) return;
    await keepStill(
      () => rowPartOf(index, '.msg-meta'),
      () => conversation.setCollapsed(index, !isCollapsed(message)),
    );
  },

  /**
   * Expand or collapse one call inside a thinking message, even while it
   * streams in. The call's header stays exactly where it is on screen.
   */
  'message.toggleCall': async ({ index, call }) => {
    if (!Number.isInteger(index) || !call) return;
    await keepStill(
      () => callHeaderOf(index, call),
      () => conversation.toggleCallCollapsed(index, call),
    );
  },

  /** Open or close a message's attachments, their header staying where it is. */
  'message.toggleAttachments': async ({ index }) => {
    const message = currentChat()?.messages[index];
    if (!message) return;
    await keepStill(
      () => rowPartOf(index, '.attachments > .attachments-header'),
      () => conversation.setAttachmentsOpen(index, message.attachmentsOpen !== true),
    );
  },

  'message.fork': async ({ index }) => {
    stopEditing();
    concealStats();
    showTranscript({}, { silent: true });
    await conversation.forkChat(index);
    emit(EVENTS.SESSION);
  },

  'message.retry': async ({ index }) => {
    const chat = currentChat();
    const message = chat?.messages[index];
    if (!isRetryable(message)) return;

    // Everything up to and including this message is what gets sent.
    if (!(await confirmPlaceholders(chat.messages.slice(0, index + 1)))) return;

    stopEditing();

    if (message.role === 'user' && !isPreamble(message)) {
      const input = $('#chat-input');
      const text = message.content || '';
      const attachments = attachmentsOf(message);
      // A user message replaces itself and everything after it.
      await conversation.truncateMessages(index);
      if (input) input.value = '';
      concealStats();
      try {
        await conversation.sendMessage({ text, attachments });
      } catch (error) {
        if (input) input.value = text;
        if (attachments.length) setPendingAttachments(attachments);
        alert(error.message);
      }
    } else if (isThinking(message) || isPreamble(message)) {
      // The model's work continues where it left off: this message is kept,
      // everything AFTER it is dropped, and the turn resumes. With Retry Keeps
      // Thinking on, the reasoning shown so far goes along with it.
      await conversation.truncateMessages(index + 1);
      try {
        await conversation.regenerate({ carryReasoning: true });
      } catch (error) {
        alert(error.message);
      }
    }
  },

  'message.delete': async ({ index }) => {
    if (state.session.editingMessageIndex === index) {
      stopEditing();
    } else if (
      state.session.editingMessageIndex !== null &&
      state.session.editingMessageIndex > index
    ) {
      setSession({ editingMessageIndex: state.session.editingMessageIndex - 1 }, { silent: true });
    }
    await conversation.deleteMessage(index);
    revealStats();
  },

  'message.setRole': async ({ index, element }) => {
    await conversation.updateMessage(index, { role: element.value });
    revealStats();
  },

  /* ---- settings ---- */

  'settings.saveConnection': async () => {
    await settings.saveConnectionConfig({
      url: $('#cfg-url').value.trim(),
      key: $('#cfg-key').value.trim(),
      jsExecution: $('#cfg-js-exec').checked,
      imageGeneration: $('#cfg-image-gen')?.checked ?? false,
      videoGeneration: $('#cfg-video-gen')?.checked ?? false,
    });
    await models.refreshModels();
  },

  'settings.setModel': ({ element }) => {
    if (state.session.editingThinking) {
      state.data.config.reasoningEffort = element.value;
      persistConfig();
    } else {
      settings.setActiveModel(element.value);
    }
  },

  /** Open or close the advanced settings: a plain click on the heading, or Alt+I. */
  'settings.toggle': () => {
    toggleSettings();
  },

  /** The settings as a JSON file, without the API key: Export Settings. */
  'settings.export': () => transfer.exportSettings(),

  /** Replace the settings with an exported set, after asking: Import Settings. */
  'settings.import': () => importFile('settings'),

  /**
   * Show a page of the settings view (`key`): 'main', or one of the model
   * pickers. Toggle Image (or Video) Models has nothing to show until such a
   * model is identified. A setting open in the editor is closed (after
   * asking, if it holds an unsaved change).
   */
  'settings.openPage': ({ key }) => {
    const page = SETTINGS_PAGES.includes(key) ? key : 'main';
    if (page === state.session.settingsPage) return;
    if (page === 'imageToolModels' && !models.imageModels().length) return;
    if (page === 'videoToolModels' && !models.videoModels().length) return;
    if (hasUnsavedSetting() && !confirm('Discard your unsaved change to this setting?')) return;
    setSession({ settingsPage: page, activeSettingKey: null, settingsDraft: null });
  },

  /** Mark a model (`key`) as an image model, or unmark it: Identify Image Models. */
  'settings.toggleImageModel': async ({ key }) => {
    if (!key) return;
    await settings.toggleImageModel(key);
  },

  /** Let the image tools use an image model (`key`), or stop them: Toggle Image Models. */
  'settings.toggleImageToolModel': async ({ key }) => {
    if (!key) return;
    await settings.toggleImageToolModel(key);
  },

  /** Mark a model (`key`) as a video model, or unmark it: Identify Video Models. */
  'settings.toggleVideoModel': async ({ key }) => {
    if (!key) return;
    await settings.toggleVideoModel(key);
  },

  /** Let the video tools use a video model (`key`), or stop them: Toggle Video Models. */
  'settings.toggleVideoToolModel': async ({ key }) => {
    if (!key) return;
    await settings.toggleVideoToolModel(key);
  },

  /** Put a model (`key`) on the model filter's list, or take it off: Filter Models. */
  'settings.toggleModelFilter': async ({ key }) => {
    if (!key) return;
    await settings.toggleModelFilter(key);
  },

  /** Flip an On/Off setting (`key`): saved at once. */
  'settings.toggleBoolean': async ({ key }) => {
    if (!key) return;
    await settings.toggleSetting(key);
  },

  /** A dropdown setting (`key`) changed: saved at once, as a global value. */
  'settings.choose': async ({ key, element }) => {
    if (!key || !element) return;
    await settings.saveSetting(key, element.value);
  },

  /**
   * Pick which model the LLM Behavior values are for: a model, or nothing for
   * the defaults every model inherits. The list shows that model's values at
   * once. An LLM Behavior setting open in the editor is reloaded with its
   * value for the new choice (after asking, if it holds unsaved changes);
   * any other open setting is shared by every model and stays as it is.
   */
  'settings.selectModel': ({ element }) => {
    const model = element?.value || null;
    const previous = state.session.settingsModel;
    if (model === previous) return;

    const { activeSettingKey: key, settingsDraft: draft } = state.session;
    if (!key || !isPerModel(key)) {
      setSession({ settingsModel: model });
      return;
    }

    const loaded = settings.readEditorValue(key, settingScope(key, previous));
    const unsaved = (draft ?? loaded) !== loaded;
    if (unsaved && !confirm('Discard your unsaved change to this setting?')) {
      // Redraw, so the selector shows the model still being edited.
      setSession({});
      return;
    }

    const value = settings.readEditorValue(key, settingScope(key, model));
    setSession({ settingsModel: model, settingsDraft: value });
    setSettingsEditorValue(value);
  },

  'settings.select': ({ key }) => {
    const value = settings.readEditorValue(key, settingScope(key));
    setSession({ activeSettingKey: key, settingsDraft: value });
    setSettingsEditorValue(value);
    $('#settings-input')?.focus();
  },

  'settings.save': async () => {
    const { activeSettingKey } = state.session;
    if (!activeSettingKey) return;
    const previous = state.data.config[activeSettingKey];
    const value = $('#settings-input')?.value ?? '';
    await settings.saveSetting(activeSettingKey, value, settingScope(activeSettingKey));
    setSession({ activeSettingKey: null, settingsDraft: null });
    if (PURGE_KEYS.includes(activeSettingKey)) await guardPurge({ [activeSettingKey]: previous });
  },

  'settings.reset': async () => {
    const { activeSettingKey } = state.session;
    if (!activeSettingKey) return;
    const previous = state.data.config[activeSettingKey];
    await settings.resetSetting(activeSettingKey, settingScope(activeSettingKey));
    setSession({ activeSettingKey: null, settingsDraft: null });
    if (PURGE_KEYS.includes(activeSettingKey)) await guardPurge({ [activeSettingKey]: previous });
  },

  'settings.cancel': () => {
    setSession({ activeSettingKey: null, settingsDraft: null });
  },

  /**
   * Reset All Settings, under Quick Actions. With a model picked for LLM
   * Behavior, only that model's overrides are removed.
   */
  'settings.resetAll': async () => {
    const model = state.session.settingsModel;
    const question = model
      ? `Remove every LLM Behavior override for "${model}"? It will use the defaults again. Other settings are not changed.`
      : 'Reset ALL Advanced parameters to default? Per-model overrides, the identified image and video models and the model filter list are kept.';
    if (!confirm(question)) return;
    const previous = purgeValues();
    await settings.resetAllSettings(model);
    setSession({ activeSettingKey: null, settingsDraft: null });
    if (!model) await guardPurge(previous);
  },

  /**
   * Leave the settings. Not while a setting is being edited: the Close button
   * is disabled then, so a click meant for Save, Reset or Cancel cannot throw
   * the edit away.
   */
  'settings.close': () => {
    if (state.session.activeSettingKey) return;
    showTranscript();
  },

  /* ---- thinking levels ---- */

  'thinking.edit': () => {
    stopEditing();
    setSession({ editingThinking: true });
    const input = $('#thinking-input');
    if (input) {
      input.value = state.data.config.availableReasoningLevels || 'none\nlow\nmedium\nhigh';
      input.focus();
    }
  },

  'thinking.save': async () => {
    const input = $('#thinking-input');
    if (input) {
      state.data.config.availableReasoningLevels = input.value.trim();
      await persistConfig();
    }
    setSession({ editingThinking: false });
  },

  'thinking.cancel': () => {
    setSession({ editingThinking: false });
  },
};

export function runCommand(name, context = {}) {
  const command = commands[name];
  if (!command) {
    console.warn(`Unknown command: ${name}`);
    return undefined;
  }
  return Promise.resolve(command(context)).catch((error) => {
    console.error(`Command "${name}" failed:`, error);
  });
}
