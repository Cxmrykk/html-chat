import { state } from '../store/state.js';
import {
  requestVideoCreate,
  requestVideoRemix,
  requestVideoStatus,
  requestVideoContent,
} from './api/videos.js';
import { ingestVideo } from './videos.js';
import { requestedSize } from './image-cropping.js';
import { normalizeAttachment, formatSeconds } from '../core/attachments.js';
import { GLOBAL_SETTINGS, optionValue } from '../core/settings-schema.js';
import { pickBoolean, pickNumber } from '../core/values.js';
import { TOOL_VIDEO_OPTIONS } from '../core/tools.js';

/**
 * Making videos with a video model, for the video tools.
 *
 *   - Auto-scaling: an image a video starts from is fitted to the requested
 *     size first (Auto-Scale Reference Image), since video models want it at
 *     exactly that size. Only the copy sent is scaled.
 *   - Long jobs: a job is polled until it finishes, every Video Poll
 *     Interval. Where it stands is reported (`onJob`), so the transcript can
 *     show its progress and keep its id, and a reload can pick it up again.
 *   - Auto-trimming: a video slightly longer than requested is trimmed to
 *     the requested length, losslessly, by recording where playback ends
 *     (`trimEnd`). The file is kept whole.
 */

const FAILED_STATUSES = ['failed', 'cancelled', 'canceled', 'expired'];
/** Lengths closer than this to the request count as matching it. */
const MATCH_SECONDS = 0.1;

const FIT_LABELS = { cover: 'filled and cropped', contain: 'fitted and letterboxed', stretch: 'stretched' };

/** The extra fields of a request from a video tool: only the options the call set. */
export function toolVideoParams(options = {}) {
  const params = {};
  for (const key of TOOL_VIDEO_OPTIONS) {
    const value = options?.[key];
    if (typeof value === 'string' && value.trim()) params[key] = value.trim();
    else if (typeof value === 'number' && Number.isFinite(value)) params[key] = String(value);
  }
  return params;
}

/** A job reduced to what the transcript keeps of it, filling gaps from `previous`. */
export function videoJobState(job, previous = {}) {
  const progress = Number(job?.progress);
  return {
    id: typeof job?.id === 'string' ? job.id : previous.id || '',
    model: typeof job?.model === 'string' && job.model ? job.model : previous.model || '',
    status: typeof job?.status === 'string' ? job.status : previous.status || '',
    progress: Number.isFinite(progress)
      ? Math.max(0, Math.min(100, Math.round(progress)))
      : (previous.progress ?? 0),
    seconds:
      job?.seconds !== undefined && job?.seconds !== null ? String(job.seconds) : previous.seconds || '',
    ...(previous.error ? { error: previous.error } : {}),
  };
}

function pollMs() {
  const seconds = pickNumber(
    5,
    state.data.config.videoPollSeconds,
    GLOBAL_SETTINGS.videoPollSeconds.default,
  );
  return Math.max(1, seconds) * 1000;
}

function abortError() {
  return new DOMException('Aborted', 'AbortError');
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/* ------------------------------------------------------------------ *
 * Auto-trim
 * ------------------------------------------------------------------ */

export function trimSettings() {
  const config = state.data.config;
  return {
    enabled: pickBoolean(true, config.autoTrimVideo, GLOBAL_SETTINGS.autoTrimVideo.default),
    tolerance: Math.max(
      0,
      pickNumber(10, config.autoTrimTolerance, GLOBAL_SETTINGS.autoTrimTolerance.default),
    ),
  };
}

function percent(fraction) {
  return (fraction * 100).toFixed(1).replace(/\.0$/, '');
}

/**
 * Where a video of `duration` seconds should stop for a request of
 * `requested` seconds, and a note for the model saying what was done.
 */
export function trimDecision(duration, requested, settings = trimSettings()) {
  const wanted = Number.parseFloat(requested);
  if (!(wanted > 0) || !(duration > 0)) return { trimEnd: null, note: '' };

  const got = formatSeconds(duration);
  const asked = formatSeconds(wanted);
  if (Math.abs(duration - wanted) < MATCH_SECONDS) return { trimEnd: null, note: '' };
  if (duration < wanted) {
    return { trimEnd: null, note: `returned at ${got}, shorter than the requested ${asked}; left as it is` };
  }

  const excess = (duration - wanted) / wanted;
  if (!settings.enabled) {
    return {
      trimEnd: null,
      note: `returned at ${got} instead of the requested ${asked}; Auto-Trim is off, so it was left as it is`,
    };
  }
  if (excess * 100 > settings.tolerance + 1e-9) {
    return {
      trimEnd: null,
      note: `returned at ${got}, ${percent(excess)}% longer than the requested ${asked}, beyond the ${settings.tolerance}% Auto-Trim allowance; left as it is`,
    };
  }
  return {
    trimEnd: wanted,
    note: `returned at ${got}; trimmed to the requested ${asked} (playback and its last frame end there; the file is kept whole)`,
  };
}

/* ------------------------------------------------------------------ *
 * Auto-scale
 * ------------------------------------------------------------------ */

function encodePng(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Could not encode the reference image.'))),
      'image/png',
    );
  });
}

/** `reference` (`{ blob, name }`) fitted to `size`, and a note saying what was done. */
async function fitReference(reference, size) {
  const mode = optionValue('videoReferenceFit', state.data.config.videoReferenceFit);
  const target = requestedSize(size);
  if (mode === 'off' || !target || typeof createImageBitmap !== 'function') {
    return { reference, note: '' };
  }

  let bitmap;
  try {
    bitmap = await createImageBitmap(reference.blob);
  } catch {
    return { reference, note: '' };
  }

  try {
    const { width: w, height: h } = bitmap;
    if (w === target.width && h === target.height) return { reference, note: '' };

    const canvas = document.createElement('canvas');
    canvas.width = target.width;
    canvas.height = target.height;
    const context = canvas.getContext('2d');
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';

    if (mode === 'stretch') {
      context.drawImage(bitmap, 0, 0, target.width, target.height);
    } else {
      const scale =
        mode === 'contain'
          ? Math.min(target.width / w, target.height / h)
          : Math.max(target.width / w, target.height / h);
      const dw = w * scale;
      const dh = h * scale;
      if (mode === 'contain') {
        context.fillStyle = '#000';
        context.fillRect(0, 0, target.width, target.height);
      }
      context.drawImage(bitmap, (target.width - dw) / 2, (target.height - dh) / 2, dw, dh);
    }

    const blob = await encodePng(canvas);
    const base = String(reference.name || 'reference').replace(/\.[a-z0-9]+$/i, '') || 'reference';
    return {
      reference: { blob, name: `${base}.png` },
      note: `the image it started from (${w}×${h}) was ${FIT_LABELS[mode] || 'scaled'} to ${target.width}×${target.height}`,
    };
  } catch {
    return { reference, note: '' };
  } finally {
    bitmap.close?.();
  }
}

/* ------------------------------------------------------------------ *
 * Jobs
 * ------------------------------------------------------------------ */

/**
 * Poll job `id` (starting from `initial`, if given) until it completes, and
 * resolve with it. `onJob` hears every state it passes through. A job that
 * fails is an error.
 */
export async function waitForVideo({ id, initial = null, signal, onJob }) {
  const config = state.data.config;
  let job = initial || (await requestVideoStatus({ config, id, signal }));
  for (;;) {
    onJob?.(job);
    if (job.status === 'completed') return job;
    if (FAILED_STATUSES.includes(job.status)) {
      throw new Error(job.error?.message || `The video job ${job.status}.`);
    }
    await delay(pollMs(), signal);
    job = await requestVideoStatus({ config, id, signal });
  }
}

function videoName(model) {
  const base =
    String(model || 'video')
      .split('/')
      .pop()
      .replace(/[^a-z0-9._-]+/gi, '-')
      .replace(/^-+|-+$/g, '') || 'video';
  return `${base}-${Date.now()}.mp4`;
}

/**
 * Download a completed job's video, hold it, and resolve with
 * `{ record, note }`: its attachment record, trimmed to `requestedSeconds`
 * when Auto-Trim allows, and what was done about its length.
 */
export async function fetchVideo({ job, model, requestedSeconds, signal }) {
  const blob = await requestVideoContent({ config: state.data.config, id: job.id, signal });
  const record = await ingestVideo(blob, {
    name: videoName(model || job.model),
    remoteId: job.id,
    model: model || job.model || '',
  });
  const { trimEnd, note } = trimDecision(record.duration, requestedSeconds ?? job.seconds);
  return { record: trimEnd ? normalizeAttachment({ ...record, trimEnd }) || record : record, note };
}

/**
 * Generate (`reference` optional) or remix (`remixOf`, a server job id) a
 * video, wait for it, and resolve with `{ record, notes, job }`.
 */
export async function createVideo({
  model,
  prompt,
  params = {},
  reference = null,
  remixOf = null,
  signal,
  onJob,
}) {
  const config = state.data.config;
  const notes = [];

  let job;
  if (remixOf) {
    job = await requestVideoRemix({ config, id: remixOf, prompt, signal });
  } else {
    let fitted = null;
    if (reference) {
      const result = await fitReference(reference, params.size);
      fitted = result.reference;
      if (result.note) notes.push(result.note);
    }
    job = await requestVideoCreate({ config, model, prompt, params, reference: fitted, signal });
  }

  const done = await waitForVideo({ id: job.id, initial: job, signal, onJob });
  const { record, note } = await fetchVideo({
    job: done,
    model: done.model || model,
    requestedSeconds: params.seconds ?? done.seconds,
    signal,
  });
  if (note) notes.push(note);
  return { record, notes, job: done };
}
