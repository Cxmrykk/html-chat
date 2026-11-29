import { $ } from './dom.js';
import { state } from '../store/state.js';
import { formatElapsed } from '../core/format.js';

/**
 * Live elapsed-time counters. Any element in the transcript carrying
 * `data-started-at` (a timestamp in milliseconds) shows how long ago that was;
 * this keeps its text current while a turn runs.
 *
 * Deliberately outside the store: a tick changes nothing but a few text nodes,
 * so it must not emit, re-render or persist anything. Renders write the first
 * frame themselves, so a counter is correct the moment it appears.
 *
 * Only the turn in progress counts, and it is always at the end of the
 * transcript, so only the last rows are looked at: a long chat costs no more
 * than a short one.
 */

const INTERVAL_MS = 100;
/** How many rows from the end may hold a live counter. */
const SCAN_ROWS = 30;
let interval = null;

function tick() {
  if (state.session.view !== 'chat') return;
  const container = $('#chat-container');
  if (!container) return;

  const now = Date.now();
  let row = container.lastElementChild;
  for (let checked = 0; row && checked < SCAN_ROWS; checked++, row = row.previousElementSibling) {
    for (const element of row.querySelectorAll('[data-started-at]')) {
      const startedAt = Number(element.dataset.startedAt);
      if (!Number.isFinite(startedAt)) continue;
      const text = formatElapsed((now - startedAt) / 1000);
      if (element.textContent !== text) element.textContent = text;
    }
  }
}

/** Run the ticker while a turn may be counting, and only then. */
export function syncTicker(active) {
  if (active && interval === null) {
    tick();
    interval = setInterval(tick, INTERVAL_MS);
  } else if (!active && interval !== null) {
    clearInterval(interval);
    interval = null;
  }
}
