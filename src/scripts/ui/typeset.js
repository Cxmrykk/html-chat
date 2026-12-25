import { escapeHTML } from '../core/format.js';
import { pieceKey, typesetByKey, requestTypeset } from '../services/typesetter.js';

/**
 * Putting typeset math and code into rendered markdown.
 *
 * `ui/markdown.js` writes each formula and code block as a slot: an element
 * with a `data-piece` attribute, holding its source as escaped text. That is
 * readable as it stands, so it can be shown at once. A slot whose result is
 * already known is filled before the HTML reaches the page (`fillPieces`);
 * any other is filled in place when its result arrives (`applyTypeset`).
 */

const SLOT = /(<(?:span|code) class="[^"]*") data-piece="([^"]+)">([^<]*)/g;

/** key -> the elements waiting for that piece. */
const waiting = new Map();

function unescapeHTML(text) {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

/** `html` with every slot whose result is known already filled. */
export function fillPieces(html) {
  if (!html.includes('data-piece=')) return html;
  return html.replace(SLOT, (match, head, piece, text) => {
    const done = typesetByKey(pieceKey(piece, text));
    return done === undefined ? match : `${head}>${done}`;
  });
}

function fill(element, html) {
  element.innerHTML = html;
  element.removeAttribute('data-piece');
}

/** Fill every slot under `root`, now if its result is known, otherwise when it is. */
export function typesetWithin(root, { urgent = true } = {}) {
  for (const element of root.querySelectorAll('[data-piece]')) {
    const { piece } = element.dataset;
    const source = element.textContent;
    const key = pieceKey(piece, escapeHTML(source));
    const done = typesetByKey(key);
    if (done !== undefined) {
      fill(element, done);
      continue;
    }
    if (!waiting.has(key)) waiting.set(key, new Set());
    waiting.get(key).add(element);
    requestTypeset(piece, source, { urgent });
  }
}

/** Fill the slots waiting for these results: `[[key, html], ...]`. */
export function applyTypeset(entries) {
  for (const [key, html] of entries) {
    const elements = waiting.get(key);
    if (!elements) continue;
    waiting.delete(key);
    for (const element of elements) {
      if (element.isConnected && element.hasAttribute('data-piece')) fill(element, html);
    }
  }
}

/** Have the slots of some HTML typeset before it is ever shown. */
export function prewarmPieces(html) {
  for (const [, , piece, text] of html.matchAll(SLOT)) {
    if (typesetByKey(pieceKey(piece, text)) === undefined) {
      requestTypeset(piece, unescapeHTML(text), { urgent: false });
    }
  }
}
