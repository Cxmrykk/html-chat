import { state, setModelStatus, persistConfig } from '../store/state.js';
import { fetchModelCatalog } from './api/models.js';
import { mergeModelLists, normalizeModelList, modelNamesFrom } from '../core/models.js';
import {
  normalizeCapabilities,
  reasoningChoices,
  reasoningEffortToSend,
} from '../core/capabilities.js';
import { pickBoolean } from '../core/values.js';
import { GLOBAL_SETTINGS, optionValue } from '../core/settings-schema.js';

/** Model discovery: the cached server list and capabilities, refreshed on demand. */

/**
 * Every model there is to pick from: the last list the server gave us and
 * the manual extras, whatever they can do. What Identify Image / Video
 * Models list.
 */
export function listedModels() {
  const { models, extraModels } = state.data.config;
  return mergeModelLists(normalizeModelList(models), normalizeModelList(extraModels));
}

/** The image models: identified by hand under Identify Image Models, never detected. */
export function imageModels() {
  return modelNamesFrom(state.data.config.imageModels);
}

/** The image models the image tools may use. */
export function imageToolModels() {
  const excluded = new Set(modelNamesFrom(state.data.config.imageToolExcluded));
  return imageModels().filter((id) => !excluded.has(id));
}

/** The video models: identified by hand under Identify Video Models, never detected. */
export function videoModels() {
  return modelNamesFrom(state.data.config.videoModels);
}

/** The video models the video tools may use. */
export function videoToolModels() {
  const excluded = new Set(modelNamesFrom(state.data.config.videoToolExcluded));
  return videoModels().filter((id) => !excluded.has(id));
}

/** Whether `id` is identified as an image or video model: used only by the tools. */
export function isMediaModel(id) {
  return Boolean(id) && (imageModels().includes(id) || videoModels().includes(id));
}

/** The model filter: `{ mode, list }`. */
export function modelFilter() {
  const config = state.data.config;
  return {
    mode: optionValue('modelFilterMode', config.modelFilterMode),
    list: modelNamesFrom(config.modelFilterList),
  };
}

/** Whether the filter lets `id` be offered and used. */
export function passesModelFilter(id, filter = modelFilter()) {
  const listed = filter.list.includes(id);
  return filter.mode === 'whitelist' ? listed : !listed;
}

/**
 * The text models the dropdown could offer before the filter: the last list
 * the server gave us, minus models it says cannot chat and every identified
 * image or video model, plus manual extras. What Filter Models lists.
 */
export function filterableModels() {
  const { models, extraModels, modelCapabilities } = state.data.config;
  const media = new Set([...imageModels(), ...videoModels()]);
  const chatModels = normalizeModelList(models).filter(
    (id) => modelCapabilities?.[id]?.chat !== false && !media.has(id),
  );
  const extras = normalizeModelList(extraModels).filter((id) => !media.has(id));
  return mergeModelLists(chatModels, extras);
}

/** What the dropdown offers: the text models the filter lets through. */
export function availableModels() {
  const filter = modelFilter();
  return filterableModels().filter((id) => passesModelFilter(id, filter));
}

export function capabilitiesFor(model = state.data.config.lastModel) {
  return normalizeCapabilities(state.data.config.modelCapabilities?.[model]);
}

export function reasoningChoicesFor(model = state.data.config.lastModel) {
  return reasoningChoices(capabilitiesFor(model), state.data.config.availableReasoningLevels);
}

export function reasoningEffortFor(model = state.data.config.lastModel) {
  const config = state.data.config;
  return reasoningEffortToSend(
    config.reasoningEffort,
    capabilitiesFor(model),
    config.availableReasoningLevels,
  );
}

/**
 * Point `lastModel` at something that exists. An empty list changes nothing,
 * so a failed first fetch does not forget the user's choice, unless that
 * choice is an image or video model, which is never a chat model.
 */
export function ensureActiveModel() {
  const models = availableModels();
  const config = state.data.config;
  if (models.includes(config.lastModel)) return false;
  if (!models.length) {
    if (!isMediaModel(config.lastModel)) return false;
    config.lastModel = '';
    return true;
  }
  config.lastModel = models[0];
  return true;
}

export async function refreshModels() {
  const config = state.data.config;
  if (!config.url?.trim()) return;

  state.runtime.modelsAbort?.abort();
  const controller = new AbortController();
  state.runtime.modelsAbort = controller;
  setModelStatus({ loading: true, error: null });

  const probe = pickBoolean(
    true,
    config.probeCapabilities,
    GLOBAL_SETTINGS.probeCapabilities.default,
  );

  let error = null;
  try {
    const catalog = await fetchModelCatalog(config, { signal: controller.signal, probe });
    if (controller.signal.aborted) return;
    config.models = catalog.ids;
    config.modelCapabilities = catalog.capabilities;
    ensureActiveModel();
    await persistConfig();
  } catch (failure) {
    if (failure.name === 'AbortError') return;
    error = failure.message;
  } finally {
    if (state.runtime.modelsAbort === controller) {
      state.runtime.modelsAbort = null;
      setModelStatus({ loading: false, error });
    }
  }
}
