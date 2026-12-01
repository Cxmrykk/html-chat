import { EVENTS } from '../store/events.js';
import { state, emit } from '../store/state.js';
import { GLOBAL_SETTINGS } from '../core/settings-schema.js';
import { pickNumber } from '../core/values.js';
import { allImagesOf, isVideo, normalizeAttachment, videoSeconds } from '../core/attachments.js';
import * as videoCache from '../data/video-cache.js';
import { contentHash, placeholderFrom, matchFiles } from './images.js';

/**
 * Original videos: taking them in, keeping them for the session and, within
 * Video Cache, across reloads, restoring them from files, and extracting
 * their frames. Held exactly as `services/images.js` holds images, in a
 * cache of their own. A video's placeholder is its first frame, as a
 * thumbnail. Status changes are announced with `EVENTS.IMAGES`, which every
 * view of an attachment follows.
 */

const DEFAULT_CACHE_MB = 700;
/** How large a video thumbnail may be: bigger than an image placeholder, so it reads. */
const THUMBNAIL_LIMITS = { width: 256, maxPixels: 256 * 256 };
const LOAD_TIMEOUT_MS = 20000;
/** How far before its end the last frame is read from, so the seek lands on a frame. */
const LAST_FRAME_BACKOFF_S = 0.05;

const originals = new Map();
const lookups = new Map();
const pendingLookups = new Map();

function announce(hash) {
  emit(EVENTS.IMAGES, { hash });
}

export function isVideoFile(file) {
  return Boolean(file) && typeof file.type === 'string' && file.type.startsWith('video/');
}

/* ------------------------------------------------------------------ *
 * Holding originals
 * ------------------------------------------------------------------ */

export function videoCacheCapBytes() {
  const mb = pickNumber(
    DEFAULT_CACHE_MB,
    state.data.config.videoCacheMB,
    GLOBAL_SETTINGS.videoCacheMB.default,
  );
  return Math.max(0, mb) * 1024 * 1024;
}

function hold(hash, blob) {
  if (originals.has(hash)) return;
  originals.set(hash, { blob, url: URL.createObjectURL(blob) });
  lookups.delete(hash);
}

/** Keep `blob` as the video of `hash`: in memory now, and in the cache if it fits. */
export function keepVideo(hash, blob) {
  hold(hash, blob);
  videoCache.putVideo(hash, blob, videoCacheCapBytes());
  announce(hash);
}

export function trimVideoCache() {
  return videoCache.trimVideos(videoCacheCapBytes());
}

export function videoUrlFor(hash) {
  return originals.get(hash)?.url ?? null;
}

/** 'original' | 'checking' | 'missing' | 'unknown'. */
export function videoStatus(hash) {
  if (originals.has(hash)) return 'original';
  return lookups.get(hash) || 'unknown';
}

/** The video's bytes, from memory or the cache, or null when only its thumbnail is left. */
export function originalVideoBlob(hash) {
  const held = originals.get(hash);
  if (held) return Promise.resolve(held.blob);
  if (lookups.get(hash) === 'missing') return Promise.resolve(null);

  if (!pendingLookups.has(hash)) {
    lookups.set(hash, 'checking');
    pendingLookups.set(
      hash,
      (async () => {
        const blob = await videoCache.getVideo(hash);
        pendingLookups.delete(hash);
        if (originals.has(hash)) return originals.get(hash).blob;
        if (blob) hold(hash, blob);
        else lookups.set(hash, 'missing');
        announce(hash);
        return blob;
      })(),
    );
  }
  return pendingLookups.get(hash);
}

export function requestVideo(hash) {
  if (videoStatus(hash) === 'unknown') originalVideoBlob(hash);
}

/* ------------------------------------------------------------------ *
 * Decoding
 * ------------------------------------------------------------------ */

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function loadVideo(url) {
  return withTimeout(
    new Promise((resolve, reject) => {
      const video = document.createElement('video');
      video.preload = 'auto';
      video.muted = true;
      video.playsInline = true;
      video.addEventListener('loadeddata', () => resolve(video), { once: true });
      video.addEventListener('error', () => reject(new Error('The video could not be read.')), {
        once: true,
      });
      video.src = url;
    }),
    LOAD_TIMEOUT_MS,
    'The video took too long to load.',
  );
}

function seekTo(video, time) {
  return withTimeout(
    new Promise((resolve) => {
      video.addEventListener('seeked', () => resolve(), { once: true });
      video.currentTime = time;
    }),
    LOAD_TIMEOUT_MS,
    'The video could not be sought.',
  );
}

/** The video's length; some WebM files only learn it once the end is sought. */
async function durationOf(video) {
  if (Number.isFinite(video.duration) && video.duration > 0) return video.duration;
  try {
    await seekTo(video, 1e9);
  } catch {
    return null;
  }
  return Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null;
}

function release(video) {
  if (!video) return;
  video.removeAttribute('src');
  video.load();
}

function frameBlob(video) {
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext('2d').drawImage(video, 0, 0);
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Could not encode the frame.'))),
      'image/png',
    );
  });
}

/* ------------------------------------------------------------------ *
 * Taking videos in
 * ------------------------------------------------------------------ */

/**
 * Hash, measure and hold one video, and resolve with its attachment record:
 * its size, length, and first frame as its thumbnail.
 */
export async function ingestVideo(blob, { name = 'video.mp4', remoteId = '', model = '' } = {}) {
  const typed = blob.type.startsWith('video/') ? blob : new Blob([blob], { type: 'video/mp4' });
  const hash = await contentHash(await typed.arrayBuffer());
  const url = URL.createObjectURL(typed);

  let video = null;
  let width = 0;
  let height = 0;
  let duration = null;
  let placeholder = '';
  try {
    video = await loadVideo(url);
    width = video.videoWidth;
    height = video.videoHeight;
    duration = await durationOf(video);
    await seekTo(video, 0);
    placeholder = placeholderFrom(video, width, height, THUMBNAIL_LIMITS);
  } finally {
    release(video);
    URL.revokeObjectURL(url);
  }

  const record = normalizeAttachment({
    kind: 'video',
    hash,
    name,
    type: typed.type,
    width,
    height,
    size: typed.size,
    duration,
    placeholder,
    remoteId,
    model,
  });
  if (!record) throw new Error('The generated video could not be read.');
  keepVideo(record.hash, typed);
  return record;
}

/**
 * The first or last frame (`which`) of a video attachment, as a PNG blob, or
 * null when its original is not stored. The last frame is read just before
 * the video's end.
 */
export async function extractFrame(attachment, which) {
  const blob = await originalVideoBlob(attachment.hash);
  if (!blob) return null;
  const url = URL.createObjectURL(blob);
  let video = null;
  try {
    video = await loadVideo(url);
    if (which === 'last') {
      const end = videoSeconds(attachment) || (await durationOf(video));
      if (!end) return null;
      await seekTo(video, Math.max(0, end - LAST_FRAME_BACKOFF_S));
    } else {
      await seekTo(video, 0);
    }
    if (!video.videoWidth || !video.videoHeight) return null;
    return await frameBlob(video);
  } finally {
    release(video);
    URL.revokeObjectURL(url);
  }
}

/* ------------------------------------------------------------------ *
 * Restoring
 * ------------------------------------------------------------------ */

/** Every video hash, in any chat, whose original is not held right now. */
export function placeholderVideoHashes() {
  const hashes = new Set();
  for (const chat of state.data.chats) {
    for (const message of chat.messages) {
      for (const attachment of allImagesOf(message)) {
        if (isVideo(attachment) && !originals.has(attachment.hash)) hashes.add(attachment.hash);
      }
    }
  }
  return hashes;
}

export function matchVideoFiles(files, targets) {
  return matchFiles(files, targets, isVideoFile);
}

export function restoreVideos(matches) {
  for (const [hash, file] of matches) keepVideo(hash, file);
}
