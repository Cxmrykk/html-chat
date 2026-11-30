import { EVENTS } from '../store/events.js';
import { state, emit } from '../store/state.js';
import { GLOBAL_SETTINGS } from '../core/settings-schema.js';
import { pickBoolean } from '../core/values.js';
import { CHARS_PER_TOKEN } from '../core/tokens.js';

/**
 * How fast the model writes text, per chat, while it streams: estimated
 * tokens (`CHARS_PER_TOKEN` characters each) per second over the last
 * window, worked out every `WINDOW_MS` and announced with `EVENTS.SPEED`.
 * Only text counts (reasoning, answer, tool-call arguments); a round's
 * meter starts at its first character and stops when its request settles,
 * so waiting and running tools never count.
 */

const WINDOW_MS = 3000;

/** chatId -> { timer, markAt, markChars, chars, tps } */
const meters = new Map();

/** Whether Generation Speed is on. */
export function speedShown() {
  return pickBoolean(
    true,
    state.data.config.showGenerationSpeed,
    GLOBAL_SETTINGS.showGenerationSpeed.default,
  );
}

function tick(chatId) {
  const meter = meters.get(chatId);
  if (!meter) return;
  const now = performance.now();
  const seconds = (now - meter.markAt) / 1000;
  const tokens = Math.max(0, meter.chars - meter.markChars) / CHARS_PER_TOKEN;
  meter.tps = seconds > 0 ? tokens / seconds : 0;
  meter.markAt = now;
  meter.markChars = meter.chars;
  emit(EVENTS.SPEED, { chatId });
}

/** `chars`: everything the request in progress has written so far. */
export function sampleSpeed(chatId, chars) {
  if (!chatId) return;
  const meter = meters.get(chatId);
  if (meter) {
    meter.chars = Math.max(meter.chars, chars);
    return;
  }
  meters.set(chatId, {
    timer: setInterval(() => tick(chatId), WINDOW_MS),
    markAt: performance.now(),
    markChars: chars,
    chars,
    tps: null,
  });
}

/** The request settled: no speed until text arrives again. */
export function stopSpeed(chatId) {
  const meter = meters.get(chatId);
  if (!meter) return;
  clearInterval(meter.timer);
  meters.delete(chatId);
  if (meter.tps !== null) emit(EVENTS.SPEED, { chatId });
}

/** Tokens per second last measured for a chat, or null while there is none. */
export function generationSpeed(chatId) {
  return meters.get(chatId)?.tps ?? null;
}
