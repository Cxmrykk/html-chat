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
 * and only while it streams in: between requests, while tools run, and
 * while the model thinks without showing it, the last speed measured stays.
 * Each request reports what it has written so far (`sampleSpeed`), from zero
 * again after `resetSpeedRequest`, and `pauseSpeed` when it settles.
 */

const TICK_MS = 1000;
/** A window shorter than this says too little to measure. */
const MIN_WINDOW_S = 0.25;

/** chatId -> { timer, total, request, markAt, markTotal, idle, tps } */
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

/** The speed since the last mark, if long enough has passed; then a new mark. */
function measure(meter, now) {
  const seconds = (now - meter.markAt) / 1000;
  if (seconds < MIN_WINDOW_S) return false;
  meter.tps = (meter.total - meter.markTotal) / CHARS_PER_TOKEN / seconds;
  meter.markAt = now;
  meter.markTotal = meter.total;
  return true;
}

function tick(chatId) {
  const meter = meters.get(chatId);
  if (!meter || meter.idle) return;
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
    meter.markAt = performance.now();
    meter.markTotal = meter.total;
  }
}

/** The request settled: the speed holds until text arrives again. */
export function pauseSpeed(chatId) {
  const meter = meters.get(chatId);
  if (!meter || meter.idle) return;
  const measured = meter.total > meter.markTotal && measure(meter, performance.now());
  meter.idle = true;
  if (measured) announce(chatId);
}

/** The turn ended: no speed any more. */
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

/** Tokens per second last measured for a chat, or null while there is none. */
export function generationSpeed(chatId) {
  return meters.get(chatId)?.tps ?? null;
}
