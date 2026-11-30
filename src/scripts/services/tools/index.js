import { state } from '../../store/state.js';
import {
  TOOL_NAMES,
  DEFAULT_JS_TOOL_DESCRIPTION,
  javascriptToolSchema,
  imageToolSchemas,
  videoToolSchemas,
  isImageToolName,
  isVideoToolName,
} from '../../core/tools.js';
import { parseToolArguments, clampToolResult } from '../../core/tool-calls.js';
import { normalizeAttachments } from '../../core/attachments.js';
import { pick, pickNumber } from '../../core/values.js';
import { GLOBAL_SETTINGS } from '../../core/settings-schema.js';
import { capabilitiesFor, imageToolModels, videoToolModels } from '../models.js';
import { runJavaScript } from './javascript.js';
import { listImageModels, generateImage, editImage } from './images.js';
import { listVideoModels, generateVideo, remixVideo } from './videos.js';

/** Which tools requests offer, and the running of the calls that come back. */

/**
 * Every executor takes `(args, { signal, chatId, onJob })` and resolves with
 * `{ content, failed, attachments? }`. `onJob` is for long-running jobs
 * (videos) to report where they stand.
 */
const EXECUTORS = {
  [TOOL_NAMES.javascript]: runJavaScript,
  [TOOL_NAMES.listImageModels]: listImageModels,
  [TOOL_NAMES.generateImage]: generateImage,
  [TOOL_NAMES.editImage]: editImage,
  [TOOL_NAMES.listVideoModels]: listVideoModels,
  [TOOL_NAMES.generateVideo]: generateVideo,
  [TOOL_NAMES.remixVideo]: remixVideo,
};

const failure = (content) => ({ content, failed: true });

/**
 * The tools the user has switched on: JavaScript execution, and the image
 * and video tools, which also need at least one model they may use.
 */
function enabledTools() {
  const config = state.data.config;
  const tools = [];

  if (config.jsExecution) {
    tools.push(javascriptToolSchema(pick(config.jsToolDescription, DEFAULT_JS_TOOL_DESCRIPTION)));
  }
  if (config.imageGeneration && imageToolModels().length) {
    tools.push(...imageToolSchemas());
  }
  if (config.videoGeneration && videoToolModels().length) {
    tools.push(...videoToolSchemas());
  }

  return tools;
}

/** The tools a request to `model` carries, unless the endpoint said it cannot call tools. */
export function toolSchemasFor(model = state.data.config.lastModel) {
  if (capabilitiesFor(model).tools === false) return [];
  return enabledTools();
}

/** Whether a request to `model` offers tools that take image ids, so its images need ids. */
export function offersImageTools(model = state.data.config.lastModel) {
  return toolSchemasFor(model).some(
    (tool) => isImageToolName(tool.function.name) || isVideoToolName(tool.function.name),
  );
}

/**
 * Run one call and resolve with `{ content, failed, attachments }`. Only an
 * enabled tool will run. Every failure comes back as text for the model;
 * only the user's abort propagates.
 */
export async function runToolCall(call, { signal, chatId, onJob } = {}) {
  const offered = enabledTools().some((tool) => tool.function.name === call.name);
  const execute = EXECUTORS[call.name];
  if (!offered || !execute) return failure(`Error: the tool "${call.name}" is not available.`);

  const parsed = parseToolArguments(call.arguments);
  if (!parsed.ok) return failure(`Error: ${parsed.error}`);

  let outcome;
  try {
    outcome = await execute(parsed.value, { signal, chatId, onJob });
  } catch (error) {
    if (error.name === 'AbortError' || signal?.aborted) throw error;
    return failure(`Error: ${error.message}`);
  }

  const content = typeof outcome?.content === 'string' ? outcome.content : '';
  const failed = Boolean(outcome?.failed);

  const cap = pickNumber(
    4000,
    state.data.config.toolResultMaxTokens,
    GLOBAL_SETTINGS.toolResultMaxTokens.default,
  );
  return {
    content: clampToolResult(content, cap),
    failed,
    attachments: normalizeAttachments(outcome?.attachments),
  };
}
