import { typesetPiece } from './typeset-core.js';

/**
 * Typesets batches of pieces: receives `[[piece, source], ...]` and answers
 * each batch with an array of HTML strings in the same order.
 */
self.addEventListener('message', ({ data }) => {
  self.postMessage(data.map(([piece, source]) => typesetPiece(piece, source)));
});
