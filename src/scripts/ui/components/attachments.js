import { $, fromHTML } from '../dom.js';
import { state, currentChat } from '../../store/state.js';
import { escapeHTML } from '../../core/format.js';
import { attachmentsOf, isVideo, videoSeconds, formatSeconds } from '../../core/attachments.js';
import { callAt } from '../../core/thinking.js';
import { imageUrlFor, imageStatus, requestImage } from '../../services/images.js';
import { videoUrlFor, videoStatus, requestVideo } from '../../services/videos.js';
import { rowAt } from '../rows.js';
import {
  ICON_CHEVRON_DOWN,
  ICON_CHEVRON_UP,
  ICON_DELETE,
  ICON_CANCEL,
  ICON_PAPERCLIP,
  ICON_COPY,
  ICON_DOWNLOAD,
  ICON_UPLOAD,
} from '../icons.js';

/**
 * A message's attachments: a drop-down at the bottom of the row, and inside it
 * one square per image or video, tiled in two columns. A tool call that made
 * some shows them the same way, in a strip of its own.
 *
 * A click opens one (`attachments.expand`): an image across the whole area,
 * scrolling vertically when tall; a video as a player at its own aspect
 * ratio. X closes it; download and copy (images only) sit top-right; for a
 * placeholder, a restore button comes first.
 *
 * Which one is open is session state, so after any render `syncExpandedImage`
 * finds it again by position and hash.
 */

const ICON_PLAY = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" class="icon" aria-hidden="true"><polygon points="7 4 20 12 7 20 7 4"></polygon></svg>`;

/** The figure currently shown open, if any. */
let openFigure = null;

function sizeLabel(attachment) {
  const base = `${attachment.width}×${attachment.height}`;
  const seconds = isVideo(attachment) && videoSeconds(attachment);
  return seconds ? `${base} · ${formatSeconds(seconds)}` : base;
}

function iconButton(command, title, icon, { key = '', disabled = false, extra = '' } = {}) {
  return `<button class="icon-btn${extra ? ` ${extra}` : ''}" data-command="${command}"${
    key ? ` data-key="${key}"` : ''
  } title="${escapeHTML(title)}"${disabled ? ' disabled' : ''}>${icon}</button>`;
}

function editActionsHTML(at, count) {
  return `
    <div class="attachment-actions">
      ${iconButton('attachments.move', 'Move earlier', ICON_CHEVRON_UP, { key: '-1', disabled: at === 0 })}
      ${iconButton('attachments.move', 'Move later', ICON_CHEVRON_DOWN, { key: '1', disabled: at >= count - 1 })}
      ${iconButton('attachments.replace', 'Replace this image', ICON_UPLOAD)}
      ${iconButton('attachments.remove', 'Remove this image', ICON_DELETE)}
    </div>`;
}

/** The buttons of an open attachment: close on the left, its actions on the right. */
function viewToolsHTML(placeholder, { video = false } = {}) {
  const kind = video ? 'video' : 'image';
  const notStored = `Only a placeholder of this ${kind} is stored: restore the original first`;
  return `
    <div class="attachment-view-tools">
      ${iconButton('attachments.collapse', 'Close (Esc)', ICON_CANCEL, { extra: 'attachment-close' })}
      <div class="attachment-view-actions">
        ${placeholder ? iconButton('attachments.restore', 'Restore the original from a file', ICON_UPLOAD) : ''}
        ${iconButton('attachments.download', placeholder ? notStored : 'Download', ICON_DOWNLOAD, { disabled: placeholder })}
        ${video ? '' : iconButton('attachments.copy', placeholder ? notStored : 'Copy the image', ICON_COPY, { disabled: placeholder })}
      </div>
    </div>`;
}

function captionHTML(attachment, missing) {
  return `
      <figcaption class="attachment-caption">
        <span class="attachment-tag" title="${escapeHTML(
          missing ? `${attachment.name} (placeholder: the original is not stored)` : attachment.name,
        )}">${
          missing ? '<span class="attachment-flag">(!)&nbsp;</span>' : ''
        }<span>[</span><span class="attachment-name">${escapeHTML(attachment.name)}</span><span>]</span></span>
        <span class="attachment-size">${escapeHTML(sizeLabel(attachment))}</span>
      </figcaption>`;
}

/**
 * One video: its thumbnail with a play mark in the grid, and once opened,
 * a player (when its original is stored). A trimmed video stops at its trim.
 */
function videoItemHTML(attachment, at, { editing, count }) {
  let url = videoUrlFor(attachment.hash);
  if (!url) requestVideo(attachment.hash);
  url = videoUrlFor(attachment.hash);
  const placeholder = !url;
  const missing = placeholder && videoStatus(attachment.hash) === 'missing';

  const ratio = `aspect-ratio: ${attachment.width} / ${attachment.height}`;
  const hint = placeholder
    ? 'Placeholder: click to open it, and restore the original from there'
    : 'Click to open and play';
  const poster = `<img class="attachment-image video-poster" src="${escapeHTML(attachment.placeholder)}"
      alt="${escapeHTML(attachment.name)}" style="${ratio}" draggable="false"
      data-command="attachments.expand" title="${escapeHTML(hint)}">`;

  const trim = attachment.trimEnd;
  const player = url
    ? `<video class="attachment-video" src="${escapeHTML(url + (trim ? `#t=0,${trim}` : ''))}"
        poster="${escapeHTML(attachment.placeholder)}" style="${ratio}" controls playsinline
        preload="none"${trim ? ` data-trim-end="${trim}"` : ''}></video>`
    : '';

  const classes = ['attachment', 'is-video'];
  if (placeholder) classes.push('is-placeholder');
  if (missing) classes.push('is-missing');
  if (editing) classes.push('is-editable');

  return `
    <figure class="${classes.join(' ')}" data-attachment="${at}"
            data-hash="${escapeHTML(attachment.hash)}">
      <div class="attachment-frame">
        <div class="attachment-viewer">${poster}${player}</div>
        <span class="attachment-play" aria-hidden="true">${ICON_PLAY}</span>
        ${editing ? editActionsHTML(at, count) : ''}
        ${viewToolsHTML(placeholder, { video: true })}
      </div>
      ${captionHTML(attachment, missing)}
    </figure>`;
}

/**
 * One image (or video), `at` of `count`. Looks for its original the first
 * time it is drawn.
 */
export function attachmentItemHTML(attachment, at, { editing = false, count = 1 } = {}) {
  if (isVideo(attachment)) return videoItemHTML(attachment, at, { editing, count });

  let url = imageUrlFor(attachment.hash);
  if (!url) requestImage(attachment.hash);
  url = imageUrlFor(attachment.hash);
  const placeholder = !url;
  const missing = placeholder && imageStatus(attachment.hash) === 'missing';

  const hint = placeholder
    ? 'Placeholder: click to open it, and restore the original from there'
    : 'Click to open';

  const image = `<img class="attachment-image${placeholder ? ' pixelated' : ''}"
      src="${escapeHTML(url || attachment.placeholder)}" alt="${escapeHTML(attachment.name)}"
      style="aspect-ratio: ${attachment.width} / ${attachment.height}" draggable="false"
      data-command="attachments.expand" title="${escapeHTML(hint)}">`;

  const classes = ['attachment'];
  if (placeholder) classes.push('is-placeholder');
  if (missing) classes.push('is-missing');
  if (editing) classes.push('is-editable');

  return `
    <figure class="${classes.join(' ')}" data-attachment="${at}"
            data-hash="${escapeHTML(attachment.hash)}">
      <div class="attachment-frame">
        <div class="attachment-viewer">${image}</div>
        ${editing ? editActionsHTML(at, count) : ''}
        ${viewToolsHTML(placeholder)}
      </div>
      ${captionHTML(attachment, missing)}
    </figure>`;
}

/** The drop-down, or nothing for a message without attachments. */
export function attachmentsHTML(message, { editing = false } = {}) {
  const list = attachmentsOf(message);
  if (!list.length) return '';

  const open = message.attachmentsOpen === true;
  const hint = open ? 'Hide attachments' : 'Show attachments';
  const body = open
    ? `<div class="attachments-body">${list
        .map((attachment, at) => attachmentItemHTML(attachment, at, { editing, count: list.length }))
        .join('')}</div>`
    : '';

  return `
    <div class="attachments${open ? ' open' : ''}">
      <button class="attachments-header" data-command="message.toggleAttachments"
              aria-expanded="${open ? 'true' : 'false'}" title="${hint}">
        <span class="attachments-icon" aria-hidden="true">${ICON_PAPERCLIP}</span>
        <span class="attachments-label">Attachments (${list.length})</span>
        ${open ? ICON_CHEVRON_UP : ICON_CHEVRON_DOWN}
      </button>
      ${body}
    </div>`;
}

/* ------------------------------------------------------------------ *
 * The open attachment
 * ------------------------------------------------------------------ */

function expandedFigure(container) {
  const wanted = state.session.expandedImage;
  if (!wanted || state.session.view !== 'chat') return null;
  if (wanted.chatId !== state.data.currentChatId) return null;

  const row = rowAt(wanted.index, container);
  if (!row) return null;
  const grid = wanted.call
    ? row.querySelector(`.tool-call[data-call="${CSS.escape(wanted.call)}"] > .tool-call-images`)
    : row.querySelector(':scope > .attachments > .attachments-body');
  const figure = grid?.querySelector(`:scope > .attachment[data-attachment="${wanted.at}"]`);
  return figure && figure.dataset.hash === wanted.hash ? figure : null;
}

function syncScrollbarInset(figure) {
  const viewer = figure.querySelector('.attachment-viewer');
  if (!viewer) return;
  const width = Math.max(0, viewer.offsetWidth - viewer.clientWidth - viewer.clientLeft * 2);
  const value = `${width}px`;
  if (figure.style.getPropertyValue('--scrollbar-width') !== value) {
    figure.style.setProperty('--scrollbar-width', value);
  }
}

/** Show the open attachment as open, and the one shown before as not. Idempotent. */
export function syncExpandedImage() {
  const container = $('#chat-container');
  if (!container) return;

  const target = expandedFigure(container);
  if (openFigure && openFigure !== target) {
    openFigure.classList.remove('expanded');
    openFigure.parentElement?.classList.remove('has-expanded');
    openFigure.querySelector('video')?.pause();
    openFigure = null;
  }
  if (!target) return;

  if (!target.classList.contains('expanded')) {
    target.classList.add('expanded');
    target.parentElement?.classList.add('has-expanded');
    const viewer = target.querySelector('.attachment-viewer');
    if (viewer) viewer.scrollTop = state.session.expandedImage?.scrollTop || 0;
  }
  openFigure = target;
  syncScrollbarInset(target);
}

export function rememberExpandedScroll(viewer) {
  const wanted = state.session.expandedImage;
  if (wanted && viewer?.closest('.attachment.expanded')) wanted.scrollTop = viewer.scrollTop;
}

/**
 * Redraw every shown attachment with one of these hashes, after its original
 * was found, found missing, or restored.
 */
export function syncAttachmentImages(hashes) {
  const container = $('#chat-container');
  if (!container) return;
  const wanted = new Set(typeof hashes === 'string' ? [hashes] : hashes);
  if (!wanted.size) return;
  const messages = currentChat()?.messages || [];

  for (const figure of container.querySelectorAll('.attachment')) {
    if (!wanted.has(figure.dataset.hash)) continue;
    const row = figure.closest('.msg[data-index]');
    const index = Number.parseInt(row?.dataset.index, 10);
    const at = Number.parseInt(figure.dataset.attachment, 10);
    const callKey = figure.closest('[data-call]')?.dataset.call;
    const holder = callKey ? callAt(messages[index], callKey) : messages[index];
    const list = attachmentsOf(holder);
    const attachment = list[at];
    if (!attachment) continue;
    const editing = !callKey && state.session.editingMessageIndex === index;
    if (figure === openFigure) openFigure = null;
    figure.replaceWith(
      fromHTML(attachmentItemHTML(attachment, at, { editing, count: list.length })),
    );
  }
  syncExpandedImage();
}

/** The composer's images waiting to be sent, as removable chips. */
export function composerAttachmentsHTML(list) {
  return list
    .map((attachment, at) => {
      const url = imageUrlFor(attachment.hash);
      return `
        <span class="composer-attachment" title="${escapeHTML(`${attachment.name} (${sizeLabel(attachment)})`)}">
          <img src="${escapeHTML(url || attachment.placeholder)}" alt=""
               class="${url ? '' : 'pixelated'}" draggable="false">
          <span class="composer-attachment-name">${escapeHTML(attachment.name)}</span>
          <button data-command="attachments.removePending" data-key="${at}" title="Remove">${ICON_CANCEL}</button>
        </span>`;
    })
    .join('');
}
