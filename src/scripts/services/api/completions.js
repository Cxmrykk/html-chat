import { GLOBAL_SETTINGS } from '../../core/settings-schema.js';
import { isBlank } from '../../core/values.js';
import {
  reasoningOf,
  resolveReply,
  thinkingBlocksOf,
  createThinkingBlockAccumulator,
} from '../../core/reasoning.js';
import { reasoningEffortToSend } from '../../core/capabilities.js';
import { effectiveParam, isOmitted } from '../../core/model-params.js';
import { createToolCallAccumulator, toolCallsOf } from '../../core/tool-calls.js';

/**
 * Chat completions client. Responses are always streamed: `onDelta` fires with
 * `{ thinking, content, toolCalls, replay }` — the full reasoning to display,
 * the full answer, every tool call accumulated so far, and the reasoning as
 * the provider may need it back (`{ text, blocks }`: the raw reasoning field
 * and the thinking blocks, signed or still arriving) — and the promise
 * resolves with the complete set.
 *
 * Some servers (LiteLLM, among others) answer a request they cannot serve —
 * images sent to a model that cannot see, say — with HTTP 200 and an error
 * inside the stream. That error is thrown like any other, never mistaken for
 * an empty reply.
 */

/**
 * Build the sampling parameters from whichever schema entries are set, for
 * `model`: its own override where it has one (`core/model-params.js`), the
 * global default otherwise. An override of `none` sends nothing. The
 * reasoning effort is checked against what the endpoint reported for `model`
 * (see `core/capabilities.js`), so a level the model does not take is never
 * sent to it.
 */
function buildParameters(config, model) {
  const params = {};
  for (const [key, entry] of Object.entries(GLOBAL_SETTINGS)) {
    if (!entry.payloadKey) continue;
    const raw = effectiveParam(config, model, key);
    if (isBlank(raw) || isOmitted(raw)) continue;
    const value = entry.integer ? Number.parseInt(raw, 10) : Number.parseFloat(raw);
    if (Number.isFinite(value)) params[entry.payloadKey] = value;
  }

  const effort = reasoningEffortToSend(
    config.reasoningEffort,
    config.modelCapabilities?.[model],
    config.availableReasoningLevels,
  );
  if (effort) params.reasoning_effort = effort;

  return params;
}

/**
 * The tool fields of the request. `tools` is left out entirely when empty,
 * because some servers reject an empty array. `forceAnswer` keeps the
 * definitions (the history may still refer to them) but forbids another call.
 * `none` is also one of the two choices Anthropic allows while thinking.
 */
function buildToolFields(tools, forceAnswer) {
  if (!tools?.length) return {};
  return forceAnswer ? { tools, tool_choice: 'none' } : { tools };
}

/**
 * Not every OpenAI-compatible server honours `stream: true`; a few answer with
 * a single JSON completion regardless. SSE never carries a JSON content type,
 * so this distinguishes the two without a user-facing setting.
 */
function isEventStream(response) {
  if (!response.body) return false;
  return !(response.headers.get('content-type') || '').includes('application/json');
}

/** The text of an error a server put in a frame or a body, whatever its shape. */
function errorMessageOf(error) {
  if (!error) return '';
  if (typeof error === 'string') return error;
  if (typeof error.message === 'string' && error.message) return error.message;
  if (typeof error.detail === 'string' && error.detail) return error.detail;
  try {
    return JSON.stringify(error);
  } catch {
    return 'The server reported an error.';
  }
}

/** The reply shape every caller sees, from whatever has been accumulated. */
function replyOf({ reasoning, content, blocks, toolCalls }, options) {
  return {
    ...resolveReply({ reasoning, content, blocks }, options),
    toolCalls,
    replay: { text: reasoning, blocks },
  };
}

/**
 * Consume an SSE body, accumulating reasoning, content, thinking-block and
 * tool-call deltas separately.
 *
 * `onDelta` fires at most once per network read, and only when something
 * actually grew, so keepalive frames cannot trigger pointless re-renders. A
 * signature arriving counts as growth: it changes what the round replays even
 * though nothing on screen moves. A frame carrying an `error` ends the stream
 * with that error.
 */
async function parseStream(response, onDelta, idPrefix) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const toolCalls = createToolCallAccumulator({ idPrefix });
  const thinkingBlocks = createThinkingBlockAccumulator();
  let buffer = '';
  let reasoning = '';
  let content = '';
  let streamError = '';

  const snapshot = (options) =>
    replyOf(
      { reasoning, content, blocks: thinkingBlocks.list(), toolCalls: toolCalls.list() },
      options,
    );

  const consume = (rawLine) => {
    if (streamError) return;
    const line = rawLine.trim();
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let frame;
    try {
      frame = JSON.parse(payload);
    } catch {
      /* partial or non-JSON keepalive frame */
      return;
    }
    if (frame?.error) {
      streamError = errorMessageOf(frame.error) || 'The server reported an error.';
      return;
    }
    const delta = frame?.choices?.[0]?.delta;
    if (!delta) return;
    reasoning += reasoningOf(delta);
    // Servers send `content: null` alongside reasoning and tool-call deltas.
    if (typeof delta.content === 'string') content += delta.content;
    thinkingBlocks.add(thinkingBlocksOf(delta));
    toolCalls.add(delta.tool_calls);
  };

  const received = () =>
    reasoning.length + content.length + thinkingBlocks.size() + toolCalls.size();

  const flush = (lines) => {
    const before = received();
    for (const line of lines) consume(line);
    if (received() !== before) onDelta?.(snapshot());
  };

  const failIfErrored = async () => {
    if (!streamError) return;
    await reader.cancel().catch(() => {});
    throw new Error(streamError);
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    // The tail may be half a line; keep it until the next read completes it.
    buffer = lines.pop() ?? '';
    flush(lines);
    await failIfErrored();
  }

  // Whatever the server sent without a trailing newline still counts.
  buffer += decoder.decode();
  flush(buffer.split('\n'));
  await failIfErrored();

  // `final` releases anything held back as a possible opening `<think>` tag.
  return snapshot({ final: true });
}

export async function requestCompletion({
  config,
  model,
  messages,
  tools = [],
  forceAnswer = false,
  signal,
  onDelta,
}) {
  const response = await fetch(`${config.url}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.key}`,
    },
    body: JSON.stringify({
      model,
      messages,
      stream: true,
      ...buildParameters(config, model),
      ...buildToolFields(tools, forceAnswer),
    }),
    signal,
  });

  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    throw new Error(errorMessageOf(detail.error) || `HTTP ${response.status}`);
  }

  // Ids for calls the server did not name must not collide across requests:
  // the transcript pairs each result with its call by id.
  const idPrefix = `call_${Date.now().toString(36)}`;

  if (!isEventStream(response)) {
    const payload = await response.json();
    if (payload?.error) throw new Error(errorMessageOf(payload.error));
    const message = payload.choices?.[0]?.message;
    const thinkingBlocks = createThinkingBlockAccumulator();
    thinkingBlocks.add(thinkingBlocksOf(message));

    const reply = replyOf(
      {
        reasoning: reasoningOf(message),
        content: typeof message?.content === 'string' ? message.content : '',
        blocks: thinkingBlocks.list(),
        toolCalls: toolCallsOf(message, { idPrefix }),
      },
      { final: true },
    );
    onDelta?.(reply);
    return reply;
  }

  return parseStream(response, onDelta, idPrefix);
}
