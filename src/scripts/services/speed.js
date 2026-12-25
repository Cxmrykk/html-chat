import { EVENTS } from '../store/events.js';
import { state, emit } from '../store/state.js';
import { GLOBAL_SETTINGS } from '../core/settings-schema.js';
import { pickBoolean } from '../core/values.js';
import { CHARS_PER_TOKEN } from '../core/tokens.js';

/**
 * How fast the model writes text, per chat, for the whole of a turn:
 * estimated tokens (`CHARS_PER_TOKEN` characters each) per second, worked
 * out every `TICK_MS` and announced with `EVENTS.SPEED`.
 *
 * A meter runs from the start of a turn to its end (`startSpeed`,
 * `stopSpeed`). Only text counts (reasoning, answer, tool-call arguments),
 * and only while it streams in. Whenever it does not — before the first word
 * of a request, while the stream stalls, between requests, while a tool call
 * runs — there is no speed to show, and the chat keeps its name or its
 * counts. A pause reaches the screen at the next tick, like every other
 * change here, so nothing moves between two ticks; the turn ending is
 * immediate (`stopSpeed`).
 *
 * Each request reports what it has written so far (`sampleSpeed`), from zero
 * again after `resetSpeedRequest`, and `pauseSpeed` when it settles.
 */

const TICK_MS = 1000;
/** A window shorter than this says too little to measure. */
const MIN_WINDOW_S = 0.25;

/** chatId -> { timer, total, request, markAt, markTotal, idle, revert, tps } */
const meters = new Map();

/** Whether Generation Speed is on. */
export function speedShown() {
  return pickBoolean(
    true,
    state.data.config.showGenerationSpeed,
    GLOBAL_SETTINGS.showGenerationSpeed.default,
  );
}

function announce(chatId) {
  emit(EVENTS.SPEED, { chatId });
}

/**
 * The speed since the last mark, if long enough has passed; then a new mark.
 * A window in which nothing was written has no speed: the meter goes idle
 * until text arrives again.
 */
function measure(meter, now) {
  const seconds = (now - meter.markAt) / 1000;
  if (seconds < MIN_WINDOW_S) return false;
  const written = meter.total - meter.markTotal;
  if (written > 0) {
    meter.tps = written / CHARS_PER_TOKEN / seconds;
  } else {
    meter.tps = null;
    meter.idle = true;
  }
  meter.markAt = now;
  meter.markTotal = meter.total;
  return true;
}

function tick(chatId) {
  const meter = meters.get(chatId);
  if (!meter) return;

  // A pause that arrived after the last tick reads here, at most a second late.
  if (meter.revert) {
    meter.revert = false;
    meter.tps = null;
    announce(chatId);
    return;
  }

  if (meter.idle) return;
  if (measure(meter, performance.now())) announce(chatId);
}

/** A turn started: measure until `stopSpeed`. */
export function startSpeed(chatId) {
  if (!chatId || meters.has(chatId)) return;
  meters.set(chatId, {
    timer: setInterval(() => tick(chatId), TICK_MS),
    total: 0,
    request: 0,
    markAt: 0,
    markTotal: 0,
    idle: true,
    revert: false,
    tps: null,
  });
  announce(chatId);
}

/** A new request of the turn started: what it writes counts from zero. */
export function resetSpeedRequest(chatId) {
  const meter = meters.get(chatId);
  if (meter) meter.request = 0;
}

/** `chars`: everything the request in progress has written so far. */
export function sampleSpeed(chatId, chars) {
  const meter = meters.get(chatId);
  if (!meter) return;
  const grown = chars - meter.request;
  if (grown <= 0) return;
  meter.request = chars;
  meter.total += grown;
  if (meter.idle) {
    // Waiting is not writing: the window starts with the first text.
    meter.idle = false;
    meter.revert = false;
    meter.markAt = performance.now();
    meter.markTotal = meter.total;
  }
}

/**
 * The request settled: text stops arriving until the next one, so the speed
 * is dropped. What is shown changes at the next tick, not here.
 */
export function pauseSpeed(chatId) {
  const meter = meters.get(chatId);
  if (!meter || meter.idle) return;
  meter.idle = true;
  meter.revert = true;
}

/** The turn ended: no speed any more, whatever the last tick left pending. */
export function stopSpeed(chatId) {
  const meter = meters.get(chatId);
  if (!meter) return;
  clearInterval(meter.timer);
  meters.delete(chatId);
  announce(chatId);
}

/** Whether a turn is being measured for a chat. */
export function isMeasuringSpeed(chatId) {
  return meters.has(chatId);
}

/** Tokens per second to show for a chat, or null while there is none. */
export function generationSpeed(chatId) {
  return meters.get(chatId)?.tps ?? null;
}
