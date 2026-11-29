/**
 * Finding a message's row in the transcript without searching the whole
 * document. Rows are the direct children of `#chat-container`, in message
 * order, possibly after the JavaScript execution banner, and possibly
 * starting part-way through the chat while older rows are still being
 * built (`ui/views/chat-view.js`). So the row for an index is almost always
 * found by position; anything unexpected falls back to a walk over the
 * container's children, never over their descendants.
 */
export function rowAt(index, container = document.getElementById('chat-container')) {
  if (!container || !Number.isInteger(index)) return null;
  const rows = container.children;

  let offset = 0;
  let first = rows[0];
  if (first && !first.hasAttribute('data-index')) {
    offset = 1;
    first = rows[1];
  }
  if (first && first.hasAttribute('data-index')) {
    const guess = rows[offset + index - Number(first.dataset.index)];
    if (guess && guess.hasAttribute('data-index') && Number(guess.dataset.index) === index) {
      return guess;
    }
  }

  for (const row of rows) {
    if (row.hasAttribute('data-index') && Number(row.dataset.index) === index) return row;
  }
  return null;
}
