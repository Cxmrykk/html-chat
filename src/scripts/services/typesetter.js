import TypesetWorker from '../workers/typeset.worker.js?worker&inline';
import { typesetPiece } from '../workers/typeset-core.js';
import { EVENTS } from '../store/events.js';
import { emit } from '../store/state.js';
import { escapeHTML } from '../core/format.js';
import { createLRU, weighStrings } from '../core/lru.js';

/**
 * Math and code typesetting, off the main thread.
 *
 * A piece (`workers/typeset-core.js`) is known by a key: its kind and its
 * escaped source. Finished pieces are cached by key and announced with
 * `EVENTS.TYPESET`. Urgent requests (what is on screen) go before the rest,
 * and a piece asked for twice is only worked on once.
 *
 * Workers start one at a time as work piles up, leaving a core for the page.
 * If they cannot run here at all, the page does the work itself in short
 * slices.
 */

const MAX_WORKERS = 4;
const BATCH_PIECES = 12;
const BATCH_CHARS = 40000;
const LOCAL_SLICE_MS = 8;

const cache = createLRU({ maxEntries: 20000, maxWeight: 32_000_000, weigh: weighStrings });

/** key -> job, for every piece queued or being worked on. */
const jobs = new Map();
let urgentQueue = [];
let laterQueue = [];

/** `{ worker, batch }` per running worker; `batch` is null while it is idle. */
let slots = [];
let workersFailed = false;
let localTimer = null;

export function pieceKey(piece, escapedSource) {
  return `${piece}\u0000${escapedSource}`;
}

/** The HTML of a piece typeset before, or undefined. */
export function typesetByKey(key) {
  return cache.get(key);
}

function poolSize() {
  const cores = navigator.hardwareConcurrency || 2;
  return Math.max(1, Math.min(MAX_WORKERS, cores - 1));
}

function takeBatch() {
  const batch = [];
  let chars = 0;
  while (batch.length < BATCH_PIECES && chars < BATCH_CHARS) {
    const job = urgentQueue.shift() || laterQueue.shift();
    if (!job) break;
    batch.push(job);
    chars += job.source.length;
  }
  return batch;
}

function deliver(batch, results) {
  const entries = batch.map((job, i) => {
    const html = typeof results[i] === 'string' ? results[i] : escapeHTML(job.source);
    jobs.delete(job.key);
    cache.set(job.key, html);
    return [job.key, html];
  });
  if (entries.length) emit(EVENTS.TYPESET, { entries });
}

/* ------------------------------------------------------------------ *
 * In the page
 * ------------------------------------------------------------------ */

function runLocally() {
  localTimer = null;
  const started = performance.now();
  const batch = [];
  const results = [];
  while (performance.now() - started < LOCAL_SLICE_MS) {
    const job = urgentQueue.shift() || laterQueue.shift();
    if (!job) break;
    batch.push(job);
    results.push(typesetPiece(job.piece, job.source));
  }
  deliver(batch, results);
  pump();
}

/* ------------------------------------------------------------------ *
 * In workers
 * ------------------------------------------------------------------ */

function giveUpOnWorkers(error) {
  if (workersFailed) return;
  workersFailed = true;
  console.warn('Typesetting in the page: workers are unavailable.', error);
  for (const slot of slots) {
    slot.worker.terminate();
    if (slot.batch) urgentQueue.unshift(...slot.batch);
  }
  slots = [];
  pump();
}

function startWorker() {
  let worker;
  try {
    worker = new TypesetWorker();
  } catch (error) {
    giveUpOnWorkers(error);
    return null;
  }

  const slot = { worker, batch: null };
  worker.addEventListener('message', ({ data }) => {
    const { batch } = slot;
    slot.batch = null;
    if (batch) deliver(batch, Array.isArray(data) ? data : []);
    pump();
  });
  worker.addEventListener('error', (event) => {
    event.preventDefault();
    giveUpOnWorkers(event.message);
  });
  slots.push(slot);
  return slot;
}

/** Hand out queued work to whoever is free. */
function pump() {
  while (urgentQueue.length || laterQueue.length) {
    if (workersFailed) {
      if (localTimer === null) localTimer = setTimeout(runLocally, 0);
      return;
    }
    let slot = slots.find((entry) => !entry.batch);
    if (!slot) {
      if (slots.length >= poolSize()) return;
      slot = startWorker();
      if (!slot) return;
    }
    slot.batch = takeBatch();
    slot.worker.postMessage(slot.batch.map((job) => [job.piece, job.source]));
  }
}

/* ------------------------------------------------------------------ *
 * Requests
 * ------------------------------------------------------------------ */

/** Requests made in one go are handed out together, so batches fill up. */
let pumpQueued = false;

function pumpSoon() {
  if (pumpQueued) return;
  pumpQueued = true;
  queueMicrotask(() => {
    pumpQueued = false;
    pump();
  });
}

/** Have a piece typeset; `EVENTS.TYPESET` says when it is done. */
export function requestTypeset(piece, source, { urgent = true } = {}) {
  const key = pieceKey(piece, escapeHTML(source));
  const known = jobs.get(key);
  if (known) {
    if (urgent && !known.urgent) {
      known.urgent = true;
      const at = laterQueue.indexOf(known);
      if (at !== -1) {
        laterQueue.splice(at, 1);
        urgentQueue.push(known);
      }
    }
    return;
  }

  const job = { key, piece, source, urgent };
  jobs.set(key, job);
  (urgent ? urgentQueue : laterQueue).push(job);
  pumpSoon();
}

/** Start the first worker ahead of time, so the first chat does not wait for it. */
export function warmTypesetter() {
  if (!workersFailed && !slots.length) startWorker();
}
