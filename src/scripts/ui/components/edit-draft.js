import { fromHTML } from '../dom.js';
import { escapeHTML } from '../../core/format.js';
import { pieceKey, requestTypeset } from '../../services/typesetter.js';
import {
  draftBlocks,
  draftBlockHTML,
  finishContent,
  codeCollapseState,
  restoreCodeCollapseState,
  syncCodeOverlays,
} from '../markdown.js';
import { typesetWithin } from '../typeset.js';
import { holdPreviewScroll, releasePreview } from '../code-collapse.js';

/**
 * The selected blocks of the message being edited, shown as the composer has
 * them now rather than as they are saved.
 *
 * Only the selected region is rendered again, and in it only the blocks that
 * changed. The region is rendered on its own, so half-typed markdown (a code
 * fence not closed yet, say) never disturbs the rest of the message.
 *
 * A new version goes in once its math and code are typeset, so highlighting
 * never flickers while typing. Until then the version before it stays up;
 * one version is prepared at a time, and the latest text always comes next.
 *
 * The original elements are kept, and put back when the region is closed.
 */

/** Shown when the draft is empty, so there is still a line to put the cursor on. */
const EMPTY_HTML = '<p><br></p>';
const EMPTY_KEY = '\u0000empty';

/**
 * `{ content, range, originals, changed, text, parts, pending }`, where each
 * part is `{ key, element, start, end, token }` with offsets into `text`.
 */
let region = null;

function keyOf(token, text) {
  return token ? `${token.type}\u0000${token.raw}` : `whole\u0000${text}`;
}

function blockElement(inner) {
  return fromHTML(`<div class="md-block">${inner}</div>`);
}

/** The element right after the region, or null when it ends the message. */
function afterRegion() {
  const last = region.parts[region.parts.length - 1];
  return last ? last.element.nextElementSibling : null;
}

/**
 * Take over the blocks in `range` of a rendered message body. `blocks` are
 * the message's (`sourceBlocks`), `text` the source they cover, which starts
 * at `base` in the message.
 */
export function openRegion({ content, range, blocks, text, base }) {
  const elements = [...content.children].filter((child) => child.classList.contains('md-block'));
  const parts = [];
  for (let i = range.start; i <= range.end; i++) {
    const block = blocks[i];
    if (!block || !elements[i]) continue;
    parts.push({
      key: keyOf(block.token, text),
      element: elements[i],
      start: block.start - base,
      end: Math.min(text.length, block.end - base),
      token: block.token,
    });
  }
  region = {
    content,
    range,
    originals: parts.map((part) => part.element),
    changed: false,
    text,
    parts,
    pending: null,
  };
}

/** Put the original blocks back, if anything else is shown, and let go of them. */
export function closeRegion() {
  if (!region) return;
  const { content, range, originals, changed, parts } = region;

  if (changed && content.isConnected) {
    const next = afterRegion();
    for (const part of parts) part.element.remove();
    originals.forEach((element, i) => {
      element.dataset.block = String(range.start + i);
      content.insertBefore(element, next);
      // Results that arrived while it was out of the page passed it by.
      typesetWithin(element);
      const pres = [...element.querySelectorAll('pre.collapsible-code')];
      pres.forEach(holdPreviewScroll);
      syncCodeOverlays(pres);
    });
  }
  region = null;
}

/** The text shown right now, and the parts showing it. */
export function shownDraft() {
  return region ? { text: region.text, parts: region.parts } : { text: '', parts: [] };
}

/** The elements of the region inside `content`, or null when it has none open. */
export function regionElements(content) {
  if (!region || region.content !== content) return null;
  return region.parts.map((part) => part.element);
}

/* ------------------------------------------------------------------ *
 * Showing another version
 * ------------------------------------------------------------------ */

/** Ask for every piece of `elements` still to be typeset, and return their keys. */
function requestPieces(elements) {
  const missing = new Set();
  for (const element of elements) {
    for (const slot of element.querySelectorAll('[data-piece]')) {
      const { piece } = slot.dataset;
      const source = slot.textContent;
      missing.add(pieceKey(piece, escapeHTML(source)));
      requestTypeset(piece, source);
    }
  }
  return missing;
}

/** The next version, off the page: unchanged blocks at either end are reused. */
function prepare(text) {
  const old = region.parts;
  const blocks = draftBlocks(text);
  const parts = blocks.length
    ? blocks.map(({ start, end, token }) => ({
        key: keyOf(token, text),
        element: null,
        start,
        end,
        token,
      }))
    : [{ key: EMPTY_KEY, element: null, start: 0, end: 0, token: null }];

  const shortest = Math.min(old.length, parts.length);
  let head = 0;
  while (head < shortest && old[head].key === parts[head].key) {
    parts[head].element = old[head].element;
    head++;
  }
  let tail = 0;
  while (
    tail < shortest - head &&
    old[old.length - 1 - tail].key === parts[parts.length - 1 - tail].key
  ) {
    parts[parts.length - 1 - tail].element = old[old.length - 1 - tail].element;
    tail++;
  }

  const fresh = parts.slice(head, parts.length - tail);
  for (const part of fresh) {
    part.element = blockElement(
      part.key === EMPTY_KEY ? EMPTY_HTML : draftBlockHTML(part, text),
    );
  }

  return {
    text,
    parts,
    head,
    tail,
    missing: requestPieces(fresh.map((part) => part.element)),
  };
}

/** How each code block of `element` is open or closed, long enough to fold or not. */
function collapseStatesOf(element) {
  const known = codeCollapseState(element);
  return [...element.querySelectorAll('pre')].map((pre) =>
    pre.hasAttribute('data-collapsible')
      ? known.shift()
      : { text: '', collapsed: false, scrollTop: 0, scrollLeft: pre.scrollLeft, openedAt: null },
  );
}

function commit({ text, parts, head, tail }) {
  const { content, range } = region;
  const old = region.parts;
  const removed = old.slice(head, old.length - tail).map((part) => part.element);
  const added = parts.slice(head, parts.length - tail).map((part) => part.element);
  const next = tail ? old[old.length - tail].element : afterRegion();

  const states = removed.flatMap(collapseStatesOf);
  for (const element of added) content.insertBefore(element, next);
  for (const element of removed) {
    // It may be an original, which goes back later as it was.
    element.querySelectorAll('pre').forEach(releasePreview);
    element.remove();
  }

  // The first code block stands in for the first one it replaced, and so on:
  // their code differs, so they cannot be told apart by it.
  for (const element of added) {
    const pending = finishContent(element);
    const inherited = [];
    for (const pre of element.querySelectorAll('pre')) {
      const state = states.shift();
      if (state) inherited.push({ ...state, text: pre.textContent || '' });
    }
    restoreCodeCollapseState(element, inherited);
    syncCodeOverlays(pending);
  }

  // A click on the region still has to name blocks of the saved message.
  parts.forEach((part, i) => {
    part.element.dataset.block = String(Math.min(range.start + i, range.end));
  });

  region.text = text;
  region.parts = parts;
  region.changed = true;
}

/**
 * Show `text` in the region, now if everything in it is typeset, otherwise as
 * soon as it is (`draftTypeset`). Returns whether the page changed.
 */
export function showDraft(text) {
  if (!region) return false;
  let changed = false;

  if (region.pending && !region.pending.missing.size) {
    const ready = region.pending;
    region.pending = null;
    commit(ready);
    changed = true;
  }

  if (!region.pending && region.text !== text) {
    const next = prepare(text);
    if (next.missing.size) {
      region.pending = next;
    } else {
      commit(next);
      changed = true;
    }
  }
  return changed;
}

/** Note finished pieces (`[[key, html], ...]`). Returns whether a version is now ready. */
export function draftTypeset(entries) {
  const pending = region?.pending;
  if (!pending) return false;
  for (const [key] of entries) pending.missing.delete(key);
  return !pending.missing.size;
}

