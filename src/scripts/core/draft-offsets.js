/**
 * Where a position in an edited text falls in the text it was edited from.
 *
 * What the two share at the start and at the end maps exactly. What lies
 * between was changed: positions in it are spread evenly over what it
 * replaced. The result is a function from an offset (a float) in `draft` to
 * one in `loaded`, continuous and never decreasing.
 */
export function draftToLoaded(loaded, draft) {
  if (loaded === draft) return (offset) => offset;

  const shortest = Math.min(loaded.length, draft.length);
  let prefix = 0;
  while (prefix < shortest && loaded[prefix] === draft[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < shortest - prefix &&
    loaded[loaded.length - 1 - suffix] === draft[draft.length - 1 - suffix]
  ) {
    suffix++;
  }

  const added = draft.length - prefix - suffix;
  const removed = loaded.length - prefix - suffix;

  return (offset) => {
    if (offset <= prefix) return offset;
    if (offset >= draft.length - suffix) return offset - draft.length + loaded.length;
    return prefix + ((offset - prefix) / added) * removed;
  };
}

