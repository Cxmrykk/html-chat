import { escapeHTML, formatElapsed } from '../../core/format.js';
import { isThinking, isPreamble, isEditable, roleOptionsFor } from '../../core/roles.js';
import {
  roundsOf,
  roundHasOutput,
  hasOutput,
  hasReasoning,
  isCollapsible,
} from '../../core/thinking.js';
import {
  toolCallHeadline,
  toolCallRequestMarkdown,
  toolCallMarkdown,
  callStatusOf,
} from '../../core/tools.js';
import { attachmentsOf, attachmentNote } from '../../core/attachments.js';
import {
  renderMarkdown,
  renderMarkdownBlocks,
  streamMarkdownInto,
  finishContent,
  syncCodeOverlays,
  codeCollapseState,
  restoreCodeCollapseState,
} from '../markdown.js';
import { typesetWithin } from '../typeset.js';
import { fromHTML } from '../dom.js';
import { rowAt } from '../rows.js';
import { attachmentsHTML, attachmentItemHTML } from './attachments.js';
import {
  ICON_COPY,
  ICON_EDIT,
  ICON_FORK,
  ICON_RETRY,
  ICON_SAVE,
  ICON_CANCEL,
  ICON_WRAP,
  ICON_SELECT_ALL,
  ICON_DELETE,
  ICON_CHEVRON_DOWN,
  ICON_CHEVRON_UP,
  ICON_CHECK,
  ICON_CIRCLE,
  ICON_LOADER,
  ICON_SQUARE,
  ICON_MINUS,
  ICON_ALERT,
} from '../icons.js';

/**
 * A single message row: its markup and its in-place updates.
 *
 * Markup is complete and readable on its own. Once a row is in the page it is
 * finished (`finishRow`): its math and code are typeset in the background,
 * and its long code blocks become collapsible.
 */

/** Marks a content node that has been finished. */
const FINISHED_ATTR = 'data-finished';

function isActive(message) {
  return Boolean(message?.active);
}

export function isRetryable(message) {
  if (isPreamble(message)) return !isActive(message);
  if (message?.role === 'user') return true;
  return isThinking(message) && hasOutput(message) && !isActive(message);
}

export function isCollapsed(message, { editing = false } = {}) {
  return isCollapsible(message) && !editing && message.collapsed !== false;
}

function thinkingMarkdown(message, includeReasoning) {
  return roundsOf(message)
    .map((round) => {
      const parts = [];
      if (includeReasoning && round.thinking) parts.push(round.thinking);
      if (round.text) parts.push(round.text);
      for (const call of Array.isArray(round.calls) ? round.calls : []) {
        parts.push(toolCallMarkdown(call));
      }
      return parts.join('\n\n');
    })
    .filter(Boolean)
    .join('\n\n');
}

export function messageMarkdown(message, { reasoning = true } = {}) {
  if (isThinking(message)) return thinkingMarkdown(message, reasoning);
  return [message?.content || '', ...attachmentsOf(message).map(attachmentNote)]
    .filter(Boolean)
    .join('\n\n');
}

/* ------------------------------------------------------------------ *
 * Shared pieces
 * ------------------------------------------------------------------ */

function actionsHTML(message, editing) {
  const btn = (cmd, label, icon) =>
    `<button data-command="${cmd}" title="${label}" class="icon-btn">${icon}</button>`;

  if (editing) {
    return [
      btn('message.saveEdit', 'Save', ICON_SAVE),
      btn('message.cancelEdit', 'Cancel', ICON_CANCEL),
      btn('message.selectAll', 'Select All', ICON_SELECT_ALL),
      btn('message.toggleWrap', 'Toggle Wrap', ICON_WRAP),
    ].join('');
  }

  const buttons = [];
  if (isRetryable(message)) buttons.push(btn('message.retry', 'Retry', ICON_RETRY));
  buttons.push(btn('message.copy', 'Copy', ICON_COPY));
  if (isEditable(message)) buttons.push(btn('message.edit', 'Edit', ICON_EDIT));
  buttons.push(
    btn('message.fork', 'Fork', ICON_FORK),
    btn('message.delete', 'Delete', ICON_DELETE),
  );
  return buttons.join('');
}

function actionsBarHTML(message, editing) {
  return `<div class="msg-actions-container"><div class="msg-actions">${actionsHTML(message, editing)}</div></div>`;
}

function roleSelectHTML(message) {
  const options = roleOptionsFor(message);
  if (options.length === 1) {
    return `<span>${escapeHTML(options[0])}</span>`;
  }
  const optionsHTML = options
    .map((value) => {
      const selected = value === message.role ? ' selected' : '';
      return `<option value="${escapeHTML(value)}"${selected}>${escapeHTML(value)}</option>`;
    })
    .join('');
  return `<select class="role-select">${optionsHTML}</select>`;
}

function liveElapsedHTML(startedAt) {
  const seconds = (Date.now() - startedAt) / 1000;
  return `<span class="elapsed" data-started-at="${startedAt}">${escapeHTML(formatElapsed(seconds))}</span>`;
}

function elapsedHTML(seconds) {
  return `<span class="elapsed">${escapeHTML(formatElapsed(seconds))}</span>`;
}

function contentHTML(message) {
  const body = isThinking(message)
    ? thinkingBodyHTML(message)
    : renderMarkdownBlocks(message?.content || '');
  return `<div class="msg-content">${body}</div>`;
}

/* ------------------------------------------------------------------ *
 * Tool calls
 * ------------------------------------------------------------------ */

function toolCallStatusIcon(status) {
  switch (status) {
    case 'pending': return ICON_CIRCLE;
    case 'running': return ICON_LOADER;
    case 'done': return ICON_CHECK;
    case 'error': return ICON_CANCEL;
    case 'stopped': return ICON_SQUARE;
    case 'skipped': return ICON_MINUS;
    case 'interrupted': return ICON_ALERT;
    default: return '';
  }
}

/** Where a video job stands, e.g. "queued" or "42%". Empty for any other call. */
function videoJobLabel(call) {
  const job = call?.videoJob;
  if (!job?.status) return '';
  if (job.status === 'queued') return 'queued';
  if (job.status === 'in_progress') return `${job.progress || 0}%`;
  return '';
}

function callTimeHTML(call, status) {
  const took = Number.isFinite(call.seconds) ? elapsedHTML(call.seconds) : '';
  switch (status) {
    case 'running': {
      const job = escapeHTML(videoJobLabel(call));
      const live = Number.isFinite(call.startedAt) ? liveElapsedHTML(call.startedAt) : '';
      return [job, live].filter(Boolean).join(' · ');
    }
    case 'done':
      return took;
    case 'error':
      return took ? `failed · ${took}` : 'failed';
    case 'stopped':
      return took ? `stopped · ${took}` : 'stopped';
    case 'skipped':
      return 'not run';
    case 'interrupted':
      if (call.videoJob?.status === 'failed') return 'video failed';
      return call.videoJob?.id ? `interrupted · ${escapeHTML(videoJobLabel(call) || 'resuming')}` : 'interrupted';
    default:
      return '';
  }
}

/**
 * What an opened call shows: its request and its result. A call with no
 * result shows nothing more, since its header already says where it stands;
 * only a failed video job adds the error it reported.
 */
function toolCallBodyHTML(call) {
  const parts = [];
  const request = toolCallRequestMarkdown(call);
  if (request) {
    // A pending call is still arriving: its request changes with every update.
    const draft = callStatusOf(call) === 'pending';
    parts.push(`<div class="tool-call-request">${renderMarkdown(request, { draft })}</div>`);
  }

  if (typeof call.result === 'string') {
    parts.push(`<div class="tool-call-result">${renderMarkdown(call.result || '*Empty result.*')}</div>`);
  } else if (call.videoJob?.error) {
    parts.push(`<p class="tool-call-note">${escapeHTML(`The video job failed: ${call.videoJob.error}`)}</p>`);
  }
  return parts.join('');
}

function toolCallImagesHTML(call) {
  const list = attachmentsOf(call);
  if (!list.length) return '';
  const items = list
    .map((attachment, at) => attachmentItemHTML(attachment, at, { count: list.length }))
    .join('');
  return `<div class="tool-call-images">${items}</div>`;
}

function toolCallHTML(call, key) {
  const status = callStatusOf(call);
  const collapsed = call.collapsed !== false;
  const { verb, detail, scope } = toolCallHeadline(call);
  const hint = collapsed ? 'Show details' : 'Hide details';
  const title = `${verb}${scope ? ` in ${scope}` : ''}${detail ? ':' : ''}`;
  const time = callTimeHTML(call, status);

  const header = `
    <button class="tool-call-header" data-command="message.toggleCall"
            aria-expanded="${collapsed ? 'false' : 'true'}" title="${hint}">
      <span class="tool-call-status" aria-hidden="true">${toolCallStatusIcon(status)}</span>
      <span class="tool-call-text"><span class="tool-call-verb">${escapeHTML(title)}</span>${
        detail ? ` <span class="tool-call-detail">${escapeHTML(detail)}</span>` : ''
      }</span>
      ${time ? `<span class="tool-call-time">${time}</span>` : ''}
      ${collapsed ? ICON_CHEVRON_DOWN : ICON_CHEVRON_UP}
    </button>`;

  const details = collapsed ? '' : toolCallBodyHTML(call);
  const body = details ? `<div class="tool-call-body">${details}</div>` : '';

  return `
    <div class="tool-call status-${status}${collapsed ? ' collapsed' : ''}" data-call="${escapeHTML(key)}">
      ${header}
      ${body}
      ${toolCallImagesHTML(call)}
    </div>`;
}

/* ------------------------------------------------------------------ *
 * Thinking message
 * ------------------------------------------------------------------ */

const ROUND_NOTES = { stopped: 'Stopped here.', failed: 'Failed here.' };

function roundHTML(round, roundIndex) {
  if (!roundHasOutput(round)) return '';

  const parts = [];
  if (round.thinking) {
    parts.push(`<div class="thinking-reasoning">${renderMarkdown(round.thinking)}</div>`);
  }
  if (round.text) {
    parts.push(`<div class="thinking-text">${renderMarkdown(round.text)}</div>`);
  }

  const calls = Array.isArray(round.calls) ? round.calls : [];
  if (calls.length) {
    const rows = calls.map((call, callIndex) => toolCallHTML(call, `${roundIndex}.${callIndex}`));
    parts.push(`<div class="tool-calls">${rows.join('')}</div>`);
  }

  const note = ROUND_NOTES[round.outcome];
  if (note) parts.push(`<p class="round-note">${escapeHTML(note)}</p>`);

  return `<div class="thinking-round">${parts.join('')}</div>`;
}

function thinkingBodyHTML(message) {
  return roundsOf(message).map(roundHTML).join('');
}

function isWaiting(message) {
  return (
    Number.isFinite(message.startedAt) && !Number.isFinite(message.seconds) && !message.outcome
  );
}

const WAIT_OUTCOMES = { stopped: 'Stopped after', failed: 'Failed after' };

function thinkingLabelHTML(message) {
  if (isWaiting(message)) return `Thinking... ${liveElapsedHTML(message.startedAt)}`;
  if (message.outcome === 'interrupted') return 'Interrupted';
  const reasoned = hasReasoning(message);
  if (Number.isFinite(message.seconds)) {
    const verb = WAIT_OUTCOMES[message.outcome] || (reasoned ? 'Thought for' : 'Responded after');
    return `${verb} ${elapsedHTML(message.seconds)}`;
  }
  return reasoned ? 'Thought' : 'Thinking';
}

function thinkingRowHTML(message, index) {
  const expandable = isCollapsible(message);
  const collapsed = isCollapsed(message);
  const showBody = expandable && !collapsed;
  const label = `<span class="collapse-label">${thinkingLabelHTML(message)}</span>`;

  let meta;
  if (expandable) {
    const hint = collapsed ? 'Show thinking' : 'Hide thinking';
    meta = `
      <div class="msg-meta" data-command="message.toggleCollapsed" title="${hint}">
        <button class="collapse-toggle" data-command="message.toggleCollapsed"
                aria-expanded="${collapsed ? 'false' : 'true'}" title="${hint}">
          ${label}${collapsed ? ICON_CHEVRON_DOWN : ICON_CHEVRON_UP}
        </button>
      </div>`;
  } else {
    meta = `<div class="msg-meta">${label}</div>`;
  }

  const actions = expandable && !isActive(message) ? actionsBarHTML(message, false) : '';

  const classes = ['msg', 'thinking', expandable ? 'collapsible' : 'static'];
  if (collapsed) classes.push('collapsed');
  if (!showBody) classes.push('headline-only');

  return `
    <div class="${classes.join(' ')}" data-index="${index}">
      ${actions}
      ${meta}
      ${showBody ? contentHTML(message) : ''}
    </div>`;
}

/* ------------------------------------------------------------------ *
 * Preamble
 * ------------------------------------------------------------------ */

function preambleRowHTML(message, index) {
  const actions = isActive(message) ? '' : actionsBarHTML(message, false);
  return `
    <div class="msg thinking preamble" data-index="${index}">
      ${actions}
      <div class="msg-meta"><span>Assistant</span></div>
      ${contentHTML(message)}
    </div>`;
}

/* ------------------------------------------------------------------ *
 * Streaming
 * ------------------------------------------------------------------ */

/** Stands for a round whose reasoning is streamed into place. */
const STREAMED_ROUND = Symbol('streamed round');

/** content node -> per shown round, the HTML it was built from, or `STREAMED_ROUND`. */
const shownRounds = new WeakMap();

function isOnlyReasoning(round) {
  const calls = Array.isArray(round.calls) ? round.calls : [];
  return Boolean(round.thinking) && !round.text && !calls.length;
}

function putRound(content, at, element) {
  const existing = content.children[at];
  if (existing) existing.replaceWith(element);
  else content.appendChild(element);
}

/** Bring an open thinking box up to date, touching only the rounds that changed. */
function streamThinking(content, message) {
  let known = shownRounds.get(content);
  if (!known) {
    known = [];
    shownRounds.set(content, known);
    content.textContent = '';
  }

  const shown = roundsOf(message)
    .map((round, index) => ({ round, index }))
    .filter(({ round }) => roundHasOutput(round));

  shown.forEach(({ round, index }, at) => {
    if (at === shown.length - 1 && isOnlyReasoning(round)) {
      if (known[at] !== STREAMED_ROUND) {
        putRound(
          content,
          at,
          fromHTML('<div class="thinking-round"><div class="thinking-reasoning"></div></div>'),
        );
        known[at] = STREAMED_ROUND;
      }
      streamMarkdownInto(content.children[at].firstElementChild, round.thinking, { wrap: false });
      return;
    }

    const html = roundHTML(round, index);
    if (known[at] === html) return;
    const element = fromHTML(html);
    putRound(content, at, element);
    typesetWithin(element);
    known[at] = html;
  });

  known.length = shown.length;
  while (content.children.length > shown.length) content.lastElementChild.remove();
}

/* ------------------------------------------------------------------ *
 * Public API
 * ------------------------------------------------------------------ */

export function messageHTML(message, index, { editing = false } = {}) {
  if (isThinking(message)) return thinkingRowHTML(message, index);
  if (isPreamble(message)) return preambleRowHTML(message, index);

  return `
    <div class="msg ${escapeHTML(message.role)}${editing ? ' editing' : ''}" data-index="${index}">
      ${actionsBarHTML(message, editing)}
      <div class="msg-meta">
        ${roleSelectHTML(message)}
      </div>
      ${contentHTML(message)}
      ${attachmentsHTML(message, { editing })}
    </div>`;
}

/** Whether a row has been finished, or has no content to finish. */
export function isRowFinished(row) {
  const content = row?.querySelector(':scope > .msg-content');
  return !content || content.hasAttribute(FINISHED_ATTR);
}

/**
 * Typeset a row that is in the page and make its long code collapsible.
 * Returns the code blocks to pass to `syncCodeOverlays`.
 */
export function finishRow(row, options) {
  const content = row?.querySelector(':scope > .msg-content');
  if (!content) return [];
  content.setAttribute(FINISHED_ATTR, '');
  return finishContent(content, options);
}

export function mountMessage(container, message, index, options) {
  const element = fromHTML(messageHTML(message, index, options));
  container.appendChild(element);
  syncCodeOverlays(finishRow(element));
  return element;
}

export function hasMessageElement(index) {
  return Boolean(rowAt(index));
}

/**
 * Show what has arrived so far of a message that is still being written.
 * Only what changed is redrawn. Null when the row has no content to update.
 */
export function streamMessageContent(index, message) {
  const content = rowAt(index)?.querySelector(':scope > .msg-content');
  if (!content) return null;
  if (isThinking(message)) streamThinking(content, message);
  else streamMarkdownInto(content, message?.content || '');
  return content;
}

/**
 * Replace a whole message element. Code blocks keep their open/closed state,
 * and the new row starts at the old one's height: a row the browser has not
 * laid out yet would otherwise count as its 160px placeholder for a moment
 * (`content-visibility`), and the transcript would jump.
 */
export function replaceMessage(message, index, options) {
  const existing = rowAt(index);
  if (!existing) return null;

  const codeState = codeCollapseState(existing);
  const height = existing.offsetHeight;

  const element = fromHTML(messageHTML(message, index, options));
  if (height > 0) element.style.containIntrinsicSize = `auto ${height}px`;
  existing.replaceWith(element);
  syncCodeOverlays(finishRow(element));
  restoreCodeCollapseState(element, codeState);
  return element;
}
