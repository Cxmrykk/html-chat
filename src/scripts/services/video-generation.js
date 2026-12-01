import { state } from '../store/state.js';
import {
  requestVideoCreate,
  requestVideoRemix,
  requestVideoStatus,
  requestVideoContent,
} from './api/videos.js';
import { ingestVideo } from './videos.js';
import { requestedSize } from './image-cropping.js';
import { GLOBAL_SETTINGS, optionValue } from '../core/settings-schema.js';
import { pickNumber } from '../core/values.js';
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
 */

const FAILED_STATUSES = ['failed', 'cancelled', 'canceled', 'expired'];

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

/** Download a completed job's video, hold it, and resolve with its attachment record. */
export async function fetchVideo({ job, model, signal }) {
  const blob = await requestVideoContent({ config: state.data.config, id: job.id, signal });
  return ingestVideo(blob, {
    name: videoName(model || job.model),
    remoteId: job.id,
    model: model || job.model || '',
  });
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
  const record = await fetchVideo({ job: done, model: done.model || model, signal });
  return { record, notes, job: done };
}
