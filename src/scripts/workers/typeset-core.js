import { katex } from '../vendor/katex.js';
import { Prism } from '../vendor/prism.js';
import { escapeHTML } from '../core/format.js';

/**
 * Typesetting one piece of a message, text in and HTML out. Touches no DOM,
 * so it runs in a worker, or in the page when workers are unavailable.
 *
 * A piece is one of:
 *
 *   'inline'     a formula, with its `$` delimiters
 *   'display'    a formula, with its `$$` delimiters
 *   'code:<id>'  source code in the Prism language `<id>`
 *
 * Never throws: what cannot be typeset comes back as escaped text.
 */

// Switch to 'mathml' to drop the KaTeX font payload entirely.
const MATH_OUTPUT = 'htmlAndMathml';

const CODE_PREFIX = 'code:';

function typesetMath(source, displayMode) {
  const size = displayMode ? 2 : 1;
  return katex.renderToString(source.slice(size, -size), {
    displayMode,
    output: MATH_OUTPUT,
    throwOnError: false,
  });
}

function highlight(source, language) {
  const grammar = Prism.languages[language];
  if (!grammar || typeof grammar !== 'object') return escapeHTML(source);
  return Prism.highlight(source, grammar, language);
}

export function typesetPiece(piece, source) {
  try {
    if (piece === 'inline') return typesetMath(source, false);
    if (piece === 'display') return typesetMath(source, true);
    if (piece.startsWith(CODE_PREFIX)) return highlight(source, piece.slice(CODE_PREFIX.length));
  } catch (error) {
    console.warn('Failed to typeset (math/highlighting):', error);
  }
  return escapeHTML(source);
}
