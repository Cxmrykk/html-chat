import { EVENTS } from '../store/events.js';
import { state, emit, persistConfig } from '../store/state.js';
import {
  GLOBAL_SETTINGS,
  PER_MODEL_KEYS,
  isPerModel,
  describeSetting,
} from '../core/settings-schema.js';
import { coerceForStorage, pickBoolean } from '../core/values.js';
import { modelNamesFrom } from '../core/models.js';
import {
  coerceOverride,
  modelOverride,
  isOmitted,
  withOverride,
  withoutModel,
} from '../core/model-params.js';
import { refreshModels, ensureActiveModel, imageModels, videoModels } from './models.js';
import { trimImageCache } from './images.js';
import { trimVideoCache } from './videos.js';
import { syncVideoFrames } from './video-frames.js';

/**
 * The global advanced settings, the per-model overrides of the LLM
 * parameters among them, and the hand-picked model lists.
 *
 * Every setting function takes an optional `model`. Without one (or for a
 * setting that is not per-model) it works on the global value; with one it
 * works on that model's override.
 */

/** Settings that change what model discovery asks for, so the list is fetched again. */
const DISCOVERY_KEYS = ['probeCapabilities'];
/** Settings (and lists) that change which models the dropdown offers. */
const MODEL_LIST_KEYS = [
  'extraModels',
  'imageModels',
  'videoModels',
  'modelFilterMode',
  'modelFilterList',
];
const IMAGE_CACHE_KEYS = ['imageCacheMB'];
const VIDEO_CACHE_KEYS = ['videoCacheMB'];
/** Settings that change which video frames are attached. */
const FRAME_KEYS = ['videoFirstFrame', 'videoLastFrame'];
/** Settings that change how the chat lists are drawn. */
const CHAT_LIST_KEYS = [
  'chatDateGroups',
  'sendGeneratedImages',
  'showCountsWhileEditing',
  'showGenerationSpeed',
];

function isScoped(key, model) {
  return Boolean(model) && isPerModel(key);
}

export function readSetting(key) {
  return state.data.config[key];
}

export function describeScopedSetting(key, model = null) {
  const config = state.data.config;
  const global = describeSetting(GLOBAL_SETTINGS, key, config[key]);
  if (!isScoped(key, model)) return global;

  const override = modelOverride(config, model, key);
  if (override === undefined) return `Inherit (${global})`;
  if (isOmitted(override)) return 'Not sent';
  return describeSetting(GLOBAL_SETTINGS, key, override);
}

export function readEditorValue(key, model = null) {
  const entry = GLOBAL_SETTINGS[key];
  if (!entry) return '';

  if (isScoped(key, model)) {
    const override = modelOverride(state.data.config, model, key);
    return override === undefined ? '' : String(override);
  }

  const value = state.data.config[key];
  return value !== undefined && value !== '' ? String(value) : entry.default;
}

async function afterMutation(keys) {
  const touches = (list) => keys.some((key) => list.includes(key));
  if (touches(MODEL_LIST_KEYS)) ensureActiveModel();
  await persistConfig();
  emit(EVENTS.MODELS);
  if (touches(DISCOVERY_KEYS)) refreshModels();
  if (touches(IMAGE_CACHE_KEYS)) trimImageCache();
  if (touches(VIDEO_CACHE_KEYS)) trimVideoCache();
  if (touches(FRAME_KEYS)) {
    syncVideoFrames().catch((error) => console.error('Could not extract video frames:', error));
  }
  if (touches(CHAT_LIST_KEYS)) emit(EVENTS.CHATS);
}

function setOverride(model, key, value) {
  const config = state.data.config;
  config.modelParams = withOverride(config.modelParams, model, key, value);
}

export async function saveSetting(key, rawValue, model = null) {
  const entry = GLOBAL_SETTINGS[key];
  if (!entry) return;
  if (isScoped(key, model)) {
    setOverride(model, key, coerceOverride(rawValue, entry.type));
  } else {
    state.data.config[key] = coerceForStorage(rawValue, entry.type);
  }
  await afterMutation([key]);
}

export async function toggleSetting(key) {
  const entry = GLOBAL_SETTINGS[key];
  if (!entry || entry.type !== 'boolean') return;
  const current = pickBoolean(pickBoolean(false, entry.default), state.data.config[key]);
  state.data.config[key] = !current;
  await afterMutation([key]);
}

export async function resetSetting(key, model = null) {
  const entry = GLOBAL_SETTINGS[key];
  if (!entry) return;
  if (isScoped(key, model)) setOverride(model, key, undefined);
  else state.data.config[key] = entry.default;
  await afterMutation([key]);
}

export async function resetAllSettings(model = null) {
  const config = state.data.config;
  if (model) {
    config.modelParams = withoutModel(config.modelParams, model);
    await afterMutation(PER_MODEL_KEYS);
    return;
  }
  for (const [key, entry] of Object.entries(GLOBAL_SETTINGS)) {
    config[key] = entry.default;
  }
  await afterMutation(Object.keys(GLOBAL_SETTINGS));
}

/* ------------------------------------------------------------------ *
 * Model lists
 * ------------------------------------------------------------------ */

/** Toggle `id` in the list under `listKey`; unmarking also clears it from `excludedKey`. */
async function toggleMediaModel(id, listKey, excludedKey) {
  if (!id) return;
  const config = state.data.config;
  const selected = modelNamesFrom(config[listKey]);
  if (selected.includes(id)) {
    config[listKey] = selected.filter((entry) => entry !== id);
    config[excludedKey] = modelNamesFrom(config[excludedKey]).filter((entry) => entry !== id);
  } else {
    config[listKey] = [...selected, id];
  }
  await afterMutation([listKey]);
}

async function toggleToolExclusion(id, known, excludedKey) {
  if (!id || !known.includes(id)) return;
  const config = state.data.config;
  const excluded = modelNamesFrom(config[excludedKey]);
  config[excludedKey] = excluded.includes(id)
    ? excluded.filter((entry) => entry !== id)
    : [...excluded, id];
  await afterMutation([excludedKey]);
}

/** Mark `id` as an image model, or unmark it (Identify Image Models). */
export function toggleImageModel(id) {
  return toggleMediaModel(id, 'imageModels', 'imageToolExcluded');
}

/** Let the image tools use image model `id`, or stop them (Toggle Image Models). */
export function toggleImageToolModel(id) {
  return toggleToolExclusion(id, imageModels(), 'imageToolExcluded');
}

/** Mark `id` as a video model, or unmark it (Identify Video Models). */
export function toggleVideoModel(id) {
  return toggleMediaModel(id, 'videoModels', 'videoToolExcluded');
}

/** Let the video tools use video model `id`, or stop them (Toggle Video Models). */
export function toggleVideoToolModel(id) {
  return toggleToolExclusion(id, videoModels(), 'videoToolExcluded');
}

/** Add `id` to the model filter's list, or take it off (Filter Models). */
export async function toggleModelFilter(id) {
  if (!id) return;
  const config = state.data.config;
  const list = modelNamesFrom(config.modelFilterList);
  config.modelFilterList = list.includes(id)
    ? list.filter((entry) => entry !== id)
    : [...list, id];
  await afterMutation(['modelFilterList']);
}

/* ------------------------------------------------------------------ *
 * Connection
 * ------------------------------------------------------------------ */

/** Save connection configuration options, and the sidebar's tool switches. */
export async function saveConnectionConfig({ url, key, jsExecution, imageGeneration, videoGeneration }) {
  Object.assign(state.data.config, {
    url,
    key,
    jsExecution: Boolean(jsExecution),
    imageGeneration: Boolean(imageGeneration),
    videoGeneration: Boolean(videoGeneration),
  });
  await persistConfig();
  emit(EVENTS.SESSION);
}

export function setActiveModel(model) {
  state.data.config.lastModel = model;
  emit(EVENTS.MODELS);
  return persistConfig();
}
