import { $ } from '../dom.js';
import { state } from '../../store/state.js';
import { GLOBAL_SETTINGS, PER_MODEL_KEYS } from '../../core/settings-schema.js';
import { escapeHTML, truncate } from '../../core/format.js';
import { mergeModelLists } from '../../core/models.js';
import { hasOverrides } from '../../core/model-params.js';
import { settingsListHTML, selectRowHTML, actionRowHTML } from '../components/settings-list.js';
import { describeScopedSetting, readSetting } from '../../services/settings.js';
import {
  availableModels,
  listedModels,
  imageModels,
  imageToolModels,
  videoModels,
  videoToolModels,
  modelFilter,
  filterableModels,
} from '../../services/models.js';

/**
 * The advanced settings screen: Quick Actions, then every setting. More
 * pages pick models: Filter Models, Identify and Toggle Image Models, and
 * Identify and Toggle Video Models. Image and video models are only used by
 * their tools; the chat is for text models.
 *
 * Leaving the main page for one of those pages remembers how far it was
 * scrolled, and coming back puts it there again.
 */

const ALL_MODELS_LABEL = 'All models (defaults)';
const SELECT_ID = 'settings-model-select';
const IMAGE_CATEGORY = GLOBAL_SETTINGS.editMaxPixels.category;
const VIDEO_CATEGORY = GLOBAL_SETTINGS.videoCacheMB.category;
const FILTER_CATEGORY = GLOBAL_SETTINGS.modelFilterMode.category;

/** How far the main page was scrolled when one of the model pages was opened. */
let mainScroll = 0;

/* ------------------------------------------------------------------ *
 * Main page
 * ------------------------------------------------------------------ */

function quickActionsHTML(model) {
  const cards = [
    actionRowHTML({
      command: 'settings.export',
      label: 'Export Settings',
      value: 'Without API key',
      title:
        'Download every setting, per-model override, image and video model selection and the model filter as a JSON file. The API key is left out.',
    }),
    actionRowHTML({
      command: 'settings.import',
      label: 'Import Settings',
      value: 'Replaces these',
      title: 'Replace these settings with a file made by Export Settings, after asking. Your API key is kept.',
    }),
    actionRowHTML({
      command: 'settings.resetAll',
      label: 'Reset All Settings',
      value: model ? `Overrides for ${truncate(model, 20)}` : 'To defaults',
      title: model
        ? `Remove every LLM Behavior override for ${model}`
        : 'Reset every setting to its default (per-model overrides, image and video models and the model filter list are kept)',
    }),
  ];

  return `
    <div class="settings-category">
      <h3>Quick Actions</h3>
    </div>
    <div class="settings-group">${cards.join('')}</div>`;
}

function perModelCategories() {
  return new Set(PER_MODEL_KEYS.map((key) => GLOBAL_SETTINGS[key].category || 'Other'));
}

function modelChoices(selected) {
  const config = state.data.config;
  const models = mergeModelLists(
    availableModels(),
    Object.keys(config.modelParams || {}),
    selected ? [selected] : [],
  );
  return [
    { value: '', label: ALL_MODELS_LABEL },
    ...models.map((id) => ({ value: id, label: hasOverrides(config, id) ? `${id} (custom)` : id })),
  ];
}

function modelSelectorHTML(selected) {
  return selectRowHTML({
    label: 'Model',
    value: selected || '',
    options: modelChoices(selected),
    command: 'settings.selectModel',
    id: SELECT_ID,
    hint: 'Which model the LLM Behavior values below are for. All models sets the defaults every model inherits.',
    ariaLabel: 'Model the LLM Behavior values are for',
  });
}

function filterRowHTML() {
  const { mode, list } = modelFilter();
  const whitelist = mode === 'whitelist';
  const value = list.length
    ? `${list.length} ${whitelist ? 'shown' : 'hidden'}`
    : whitelist
      ? 'None shown'
      : 'None hidden';
  return actionRowHTML({
    command: 'settings.openPage',
    key: 'modelFilter',
    label: 'Filter Models',
    value,
    title: whitelist
      ? 'Choose the only models the model dropdown offers'
      : 'Choose which models the model dropdown hides',
  });
}

/** The two rows that open a kind's model pickers (image or video). */
function mediaPageRowsHTML({ kind, plural, identifyKey, toolsKey, selected, tools }) {
  const none = !selected.length;
  return [
    actionRowHTML({
      command: 'settings.openPage',
      key: identifyKey,
      label: `Identify ${kind} Models`,
      value: none ? 'None' : `${selected.length} identified`,
      title: `Choose which models are ${plural} models`,
    }),
    actionRowHTML({
      command: 'settings.openPage',
      key: toolsKey,
      label: `Toggle ${kind} Models`,
      value: none ? `No ${plural} models` : `${tools.length} of ${selected.length}`,
      title: none
        ? `Identify at least one ${plural} model first`
        : `Choose which ${plural} models the ${plural} tools may use`,
      disabled: none,
    }),
  ].join('');
}

function mainPageHTML() {
  const model = state.session.settingsModel;
  const selector = modelSelectorHTML(model);
  const leadRows = Object.fromEntries([...perModelCategories()].map((category) => [category, selector]));
  leadRows[IMAGE_CATEGORY] =
    (leadRows[IMAGE_CATEGORY] || '') +
    mediaPageRowsHTML({
      kind: 'Image',
      plural: 'image',
      identifyKey: 'imageModels',
      toolsKey: 'imageToolModels',
      selected: imageModels(),
      tools: imageToolModels(),
    });
  leadRows[VIDEO_CATEGORY] =
    (leadRows[VIDEO_CATEGORY] || '') +
    mediaPageRowsHTML({
      kind: 'Video',
      plural: 'video',
      identifyKey: 'videoModels',
      toolsKey: 'videoToolModels',
      selected: videoModels(),
      tools: videoToolModels(),
    });
  const trailRows = { [FILTER_CATEGORY]: filterRowHTML() };

  return `
    <div class="settings-panel" data-page="main">
      <div class="settings-header">
        <h2>Super Secret Settings</h2>
      </div>
      ${quickActionsHTML(model)}
      ${settingsListHTML({
        schema: GLOBAL_SETTINGS,
        activeKey: state.session.activeSettingKey,
        describe: (key) => describeScopedSetting(key, model),
        read: readSetting,
        leadRows,
        trailRows,
      })}
    </div>`;
}

/* ------------------------------------------------------------------ *
 * Model pickers
 * ------------------------------------------------------------------ */

function noteHTML(text) {
  return `<p class="settings-note">${escapeHTML(text)}</p>`;
}

function choiceRowHTML({ command, id, name, on, onLabel, offLabel, title }) {
  return `
    <button class="setting-row setting-choice${on ? ' is-on' : ''}" data-command="${command}"
            data-key="${escapeHTML(id)}" aria-pressed="${on ? 'true' : 'false'}" title="${escapeHTML(title)}">
      <span class="setting-choice-name">${escapeHTML(name)}</span>
      <span class="setting-value">${escapeHTML(on ? onLabel : offLabel)}</span>
    </button>`;
}

const NO_MODELS = 'No models are listed yet. Check the connection settings, or add some under Extra Models.';

function modelFilterRowsHTML() {
  const { mode, list } = modelFilter();
  const candidates = filterableModels();
  const models = mergeModelLists(candidates, list);
  if (!models.length) return noteHTML(NO_MODELS);

  const whitelist = mode === 'whitelist';
  return models
    .map((id) => {
      const on = list.includes(id);
      const shown = whitelist ? on : !on;
      return choiceRowHTML({
        command: 'settings.toggleModelFilter',
        id,
        name: candidates.includes(id) ? id : `${id} (not listed)`,
        on,
        onLabel: whitelist ? 'Shown' : 'Hidden',
        offLabel: whitelist ? 'Hidden' : 'Shown',
        title: shown ? `Hide ${id} from the model dropdown` : `Offer ${id} in the model dropdown`,
      });
    })
    .join('');
}

function modelFilterNote() {
  return modelFilter().mode === 'whitelist'
    ? 'Whitelist: the model dropdown offers only the models marked Shown. Click a model to mark or unmark it. ' +
        'With none marked, no model is offered. Switch to a blacklist with Model Filter Mode, under API & Connections.'
    : 'Blacklist: the model dropdown hides the models marked Hidden. Click a model to hide it, and again to show it. ' +
        'Switch to a whitelist with Model Filter Mode, under API & Connections.';
}

/** Every listed model, plus any identified one the server no longer lists. */
function identifyRowsHTML({ selected, command, onLabel, plural }) {
  const listed = listedModels();
  const models = mergeModelLists(listed, selected);
  if (!models.length) return noteHTML(NO_MODELS);

  return models
    .map((id) => {
      const on = selected.includes(id);
      return choiceRowHTML({
        command,
        id,
        name: listed.includes(id) ? id : `${id} (not listed)`,
        on,
        onLabel,
        offLabel: 'Off',
        title: on ? `Stop treating ${id} as a ${plural} model` : `Treat ${id} as a ${plural} model`,
      });
    })
    .join('');
}

/** The identified models, each allowed for the tools unless switched off. */
function toolRowsHTML({ selected, tools, command, plural, identifyLabel }) {
  if (!selected.length) {
    return noteHTML(`No ${plural} models are identified. Identify some under ${identifyLabel} first.`);
  }
  return selected
    .map((id) => {
      const on = tools.includes(id);
      return choiceRowHTML({
        command,
        id,
        name: id,
        on,
        onLabel: 'Tool',
        offLabel: 'Off',
        title: on ? `Stop the ${plural} tools from using ${id}` : `Let the ${plural} tools use ${id}`,
      });
    })
    .join('');
}

const PAGES = {
  modelFilter: {
    title: 'Filter Models',
    note: modelFilterNote,
    rows: modelFilterRowsHTML,
  },
  imageModels: {
    title: 'Identify Image Models',
    note: () =>
      'Click a model to mark it as an image model, and again to unmark it. Image models are used only by the image tools ' +
      '(Image Manipulation, in the sidebar), through the Images API (/images/generations and /images/edits). They are never ' +
      'offered in the model dropdown: the chat is for text models. Nothing is detected: only the models marked here are image models.',
    rows: () =>
      identifyRowsHTML({
        selected: imageModels(),
        command: 'settings.toggleImageModel',
        onLabel: 'Image model',
        plural: 'image',
      }),
  },
  imageToolModels: {
    title: 'Toggle Image Models',
    note: () =>
      'The image tools (Image Manipulation, in the sidebar) may use every identified image model unless it is switched off here. ' +
      'Click a model to switch it off, and again to switch it back on.',
    rows: () =>
      toolRowsHTML({
        selected: imageModels(),
        tools: imageToolModels(),
        command: 'settings.toggleImageToolModel',
        plural: 'image',
        identifyLabel: 'Identify Image Models',
      }),
  },
  videoModels: {
    title: 'Identify Video Models',
    note: () =>
      'Click a model to mark it as a video model, and again to unmark it. Video models are used only by the video tools ' +
      '(Video Manipulation, in the sidebar), through the Videos API (/videos). They are never offered in the model dropdown. ' +
      'Nothing is detected: only the models marked here are video models.',
    rows: () =>
      identifyRowsHTML({
        selected: videoModels(),
        command: 'settings.toggleVideoModel',
        onLabel: 'Video model',
        plural: 'video',
      }),
  },
  videoToolModels: {
    title: 'Toggle Video Models',
    note: () =>
      'The video tools (Video Manipulation, in the sidebar) may use every identified video model unless it is switched off here. ' +
      'Click a model to switch it off, and again to switch it back on.',
    rows: () =>
      toolRowsHTML({
        selected: videoModels(),
        tools: videoToolModels(),
        command: 'settings.toggleVideoToolModel',
        plural: 'video',
        identifyLabel: 'Identify Video Models',
      }),
  },
};

function subPageHTML(name, page) {
  return `
    <div class="settings-panel" data-page="${escapeHTML(name)}">
      <div class="settings-header">
        <h2>${escapeHTML(page.title)}</h2>
        <button data-command="settings.openPage" data-key="main" title="Back to the settings">Back</button>
      </div>
      ${noteHTML(page.note())}
      <div class="settings-group">${page.rows()}</div>
    </div>`;
}

/* ------------------------------------------------------------------ *
 * Rendering
 * ------------------------------------------------------------------ */

function focusedControl(container) {
  const element = document.activeElement;
  if (!element || !container.contains(element)) return null;
  return {
    id: element.id || '',
    command: element.dataset?.command || '',
    key: element.dataset?.key ?? '',
  };
}

function restoreFocus(container, saved) {
  if (!saved) return;
  let target = saved.id ? container.querySelector(`#${CSS.escape(saved.id)}`) : null;
  if (!target && saved.command) {
    target = [...container.querySelectorAll('[data-command]')].find(
      (element) =>
        element.dataset.command === saved.command && (element.dataset.key ?? '') === saved.key,
    );
  }
  target?.focus({ preventScroll: true });
}

/**
 * Where the page about to be drawn should be scrolled: where it was, when it
 * is redrawn; where the main page was left, when coming back to it from a
 * model page; otherwise the top.
 */
function scrollFor(container, previous, name) {
  if (previous === 'main' && name !== 'main') mainScroll = container.scrollTop;
  if (previous === name) return container.scrollTop;
  if (name === 'main' && PAGES[previous]) return mainScroll;
  return 0;
}

export function renderSettingsView() {
  const container = $('#chat-container');
  if (!container) return;

  const requested = state.session.settingsPage;
  const name = PAGES[requested] ? requested : 'main';

  const previous = container.querySelector(':scope > .settings-panel')?.dataset.page;
  const scroll = scrollFor(container, previous, name);
  const focus = focusedControl(container);

  container.innerHTML = name === 'main' ? mainPageHTML() : subPageHTML(name, PAGES[name]);

  container.scrollTop = scroll;
  if (previous === name) restoreFocus(container, focus);
}
