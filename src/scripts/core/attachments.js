import { roundsOf } from './thinking.js';

/**
 * Images (and videos) attached to a message. A chat only ever stores a
 * stand-in:
 *
 *   { hash, name, type, width, height, size, placeholder,
 *     kind?, duration?, trimEnd?, remoteId?, model?, frame?, source? }
 *
 * `hash` identifies the original's bytes (`<algorithm>-<hex>`), `width` and
 * `height` are its pixel size, and `placeholder` is a tiny image data URL of
 * it: a pixelated copy of an image, or a video's first frame. The original
 * lives only in memory and in a capped cache (`services/images.js`,
 * `services/videos.js`). When neither has it, the placeholder is what is
 * shown and, for an image, scaled up to the original size, what is sent.
 *
 * A video has `kind: 'video'`, its length (`duration`, seconds), where
 * Auto-Trim ends its playback (`trimEnd`), the server's id of the job that
 * made it (`remoteId`, for remixing) and the model that made it. A record
 * without `kind` is an image. An image extracted from a video (its first or
 * last frame) names that video (`source`) and which frame it is (`frame`).
 *
 * Images also come from the model: an image (or video) tool call carries what
 * it made as the call's own `attachments`, and the answer that ends the turn
 * carries copies of every one the turn's calls made, so they show at the end
 * of the reply (`turnImagesBefore`). Model-made images are sent back only
 * when Send Generated Images is on, each once, and never as assistant
 * content: `core/tool-calls.js` sends them in a user message of their own.
 * Videos are never sent; their frames, as images, can be.
 *
 * Every attachment has a short id, `img_` (or `vid_`) and the start of its
 * hash, which is how the model names one to the tools.
 */

const PLACEHOLDER_PREFIX = /^data:image\/[a-z0-9.+-]+;base64,/i;
const HASH_PATTERN = /^[a-z0-9]+-[0-9a-f]+$/i;

/** Hex digits of the hash an id carries. */
const REF_LENGTH = 12;
/** The fewest hex digits an id may be cut to and still be looked up. */
const MIN_REF_LENGTH = 6;

/** Which frames of a video can be attached as images. */
export const VIDEO_FRAMES = ['first', 'last'];

function positiveInt(value) {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
}

function positiveSeconds(value) {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed * 1000) / 1000 : null;
}

/** An attachment reduced to known fields, or null if it cannot be shown. */
export function normalizeAttachment(value) {
  if (!value || typeof value !== 'object') return null;
  if (typeof value.hash !== 'string' || !HASH_PATTERN.test(value.hash)) return null;
  if (typeof value.placeholder !== 'string' || !PLACEHOLDER_PREFIX.test(value.placeholder)) {
    return null;
  }

  const width = positiveInt(value.width);
  const height = positiveInt(value.height);
  if (!width || !height) return null;

  const video = value.kind === 'video';
  const prefix = video ? 'video/' : 'image/';
  const fallbackName = video ? 'video' : 'image';

  const record = {
    hash: value.hash.toLowerCase(),
    name: typeof value.name === 'string' && value.name.trim() ? value.name.trim() : fallbackName,
    type:
      typeof value.type === 'string' && value.type.startsWith(prefix)
        ? value.type
        : video
          ? 'video/mp4'
          : 'image/png',
    width,
    height,
    size: positiveInt(value.size) || 0,
    placeholder: value.placeholder,
  };

  if (video) {
    record.kind = 'video';
    const duration = positiveSeconds(value.duration);
    if (duration) record.duration = duration;
    const trimEnd = positiveSeconds(value.trimEnd);
    if (trimEnd && (!duration || trimEnd < duration)) record.trimEnd = trimEnd;
    if (typeof value.remoteId === 'string' && value.remoteId) record.remoteId = value.remoteId;
    if (typeof value.model === 'string' && value.model) record.model = value.model;
  } else if (
    VIDEO_FRAMES.includes(value.frame) &&
    typeof value.source === 'string' &&
    HASH_PATTERN.test(value.source)
  ) {
    record.frame = value.frame;
    record.source = value.source.toLowerCase();
  }

  return record;
}

export function normalizeAttachments(list) {
  if (!Array.isArray(list)) return [];
  return list.map(normalizeAttachment).filter(Boolean);
}

/** Whether an attachment is a video. */
export function isVideo(attachment) {
  return attachment?.kind === 'video';
}

/** Whether an attachment is an image. */
export function isImage(attachment) {
  return Boolean(attachment) && !isVideo(attachment);
}

/** How long a video plays: to where it was trimmed, or its whole length. Null when unknown. */
export function videoSeconds(attachment) {
  return attachment?.trimEnd || attachment?.duration || null;
}

/** A length in seconds as it reads, e.g. "4s" or "4.2s". */
export function formatSeconds(seconds) {
  return `${Number(Number(seconds).toFixed(1))}s`;
}

/** The attachments of anything that may carry them: a message, or a tool call. */
export function attachmentsOf(holder) {
  return Array.isArray(holder?.attachments) ? holder.attachments : [];
}

/** The attachments the tool calls of a thinking message made. */
export function callImagesOf(message) {
  return roundsOf(message).flatMap((round) =>
    (Array.isArray(round?.calls) ? round.calls : []).flatMap(attachmentsOf),
  );
}

/** Every attachment a message holds: its own, and those of its tool calls. */
export function allImagesOf(message) {
  return [...attachmentsOf(message), ...callImagesOf(message)];
}

/** `list` with each attachment once, by hash, keeping the first. */
export function uniqueImages(list) {
  const seen = new Set();
  const out = [];
  for (const attachment of list || []) {
    if (!attachment || seen.has(attachment.hash)) continue;
    seen.add(attachment.hash);
    out.push(attachment);
  }
  return out;
}

/**
 * The attachments the tool calls of a turn made before message `end`: those
 * of every thinking message back to the latest user message, oldest first,
 * each once. What the answer at `end` carries at its end.
 */
export function turnImagesBefore(messages, end) {
  const list = Array.isArray(messages) ? messages : [];
  const groups = [];
  for (let i = Math.min(end, list.length) - 1; i >= 0; i--) {
    if (list[i]?.role === 'user') break;
    groups.unshift(callImagesOf(list[i]));
  }
  return uniqueImages(groups.flat());
}

/** Whether a message's own images go out with it. */
export function sendsImages(message) {
  return message?.role === 'user';
}

/**
 * The images a request built from this message sends: a user message's own,
 * and with `generated`, what the model made (an assistant message's
 * attachments, the images of tool calls). Never a video.
 */
export function imagesToSend(message, { generated = false } = {}) {
  let list;
  if (sendsImages(message)) list = attachmentsOf(message);
  else if (!generated) return [];
  else if (message?.role === 'assistant') list = attachmentsOf(message);
  else list = callImagesOf(message);
  return list.filter(isImage);
}

/** The id the model knows an attachment by, e.g. `img_1a2b3c4d5e6f` or `vid_...`. */
export function imageRef(attachment) {
  const hash = String(attachment?.hash || '');
  const hex = hash.slice(hash.indexOf('-') + 1);
  return `${isVideo(attachment) ? 'vid' : 'img'}_${hex.slice(0, REF_LENGTH)}`;
}

/** How an attachment is introduced to the model, ahead of its pixels. */
export function imageLabel(attachment) {
  const seconds = isVideo(attachment) && videoSeconds(attachment);
  return `[${imageRef(attachment)}: ${attachment.name || 'image'}, ${attachment.width}×${attachment.height}${
    seconds ? `, ${formatSeconds(seconds)}` : ''
  }]`;
}

function findByRef(list, ref, video) {
  const wanted = String(ref ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\[/, '')
    .split(/[:\]\s]/)[0]
    .replace(/^(img|vid)[_-]?/, '');
  if (wanted.length < MIN_REF_LENGTH) return null;

  for (const attachment of list || []) {
    if (!attachment || isVideo(attachment) !== video) continue;
    const hash = String(attachment.hash || '').toLowerCase();
    const hex = hash.slice(hash.indexOf('-') + 1);
    if (hash === wanted || hex.startsWith(wanted)) return attachment;
  }
  return null;
}

/**
 * The image in `list` that `ref` names: an id, the id with its label still on
 * it, or a full hash. Null when none matches. Videos are never matched.
 */
export function findImageByRef(list, ref) {
  return findByRef(list, ref, false);
}

/** The video in `list` that `ref` names, as `findImageByRef` does for images. */
export function findVideoByRef(list, ref) {
  return findByRef(list, ref, true);
}

/** How an attachment reads in copied or exported markdown. */
export function attachmentNote(attachment) {
  if (isVideo(attachment)) {
    const seconds = videoSeconds(attachment);
    return `*[Video: ${attachment.name || 'video'} (${attachment.width}×${attachment.height}${
      seconds ? `, ${formatSeconds(seconds)}` : ''
    })]*`;
  }
  return `*[Image: ${attachment.name || 'image'} (${attachment.width}×${attachment.height})]*`;
}
