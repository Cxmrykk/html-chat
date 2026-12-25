import { marked } from '../vendor/index.js';
import { escapeHTML } from '../core/format.js';
import { fenceFor } from '../core/tools.js';
import { createLRU, weighStrings } from '../core/lru.js';
import { state } from '../store/state.js';
import { pickBoolean, pickInteger } from '../core/values.js';
import { GLOBAL_SETTINGS } from '../core/settings-schema.js';
import { setupCollapsibleCode } from './code-collapse.js';
import { fillPieces, typesetWithin } from './typeset.js';

/**
 * Markdown rendering.
 *
 * See AGENT.md §5: output is not sanitised, deliberately.
 *
 * Parsing is quick and happens here. Math and highlighting are slow and do
 * not: each formula and code block is written as a slot that is readable at
 * once and typeset in the background (`ui/typeset.js`).
 *
 * Output depends on the source alone, so it is memoised with its slots still
 * open, and they are filled on the way out with whatever is known by then.
 *
 * A reply that streams in is patched block by block (`streamMarkdownInto`).
 * Its unfinished states are never cached: each would be a copy of the whole
 * reply, and together they would push out everything worth keeping. The same
 * goes for text being edited (`draftBlocks`, `draftBlockHTML`).
 */

/*
 * Rows are rebuilt through `components/message.js`, which reads the collapse
 * state of their code blocks from here; the blocks themselves are
 * `code-collapse.js`.
 */
export { codeCollapseState, restoreCodeCollapseState, syncCodeOverlays } from './code-collapse.js';

/** Caches, sized in characters. */
const markdownCache = createLRU({ maxEntries: 5000, maxWeight: 8_000_000, weigh: weighStrings });
const tokenCache = createLRU({ maxEntries: 20000, maxWeight: 8_000_000, weigh: weighStrings });
const bodyCache = createLRU({ maxEntries: 5000, maxWeight: 16_000_000, weigh: weighStrings });
const blocksCache = createLRU({ maxEntries: 64, weigh: () => 1 });

/**
 * Chats from before tool calling hold code the model wrote as `<run>` text.
 * Nothing parses or executes that any more, but left alone it would reach
 * `innerHTML` as an unknown element and collapse into one unreadable line.
 */
const LEGACY_RUN_BLOCK = /<run>([\s\S]*?)<\/run>/g;

/* ------------------------------------------------------------------ *
 * Slots
 * ------------------------------------------------------------------ */

/**
 * Set while rendering text that is still arriving. Its code is left plain:
 * highlighting a block again for every few characters would be wasted.
 */
let drafting = false;

/** The attribute order matters: `ui/typeset.js` finds slots by it. */
function slotHTML(tag, className, piece, source) {
  const attribute = piece ? ` data-piece="${piece}"` : '';
  return `<${tag} class="${className}"${attribute}>${escapeHTML(source)}</${tag}>`;
}

marked.use({
  // Claim `$...$` spans before marked can mangle them.
  extensions: [
    {
      name: 'math',
      level: 'inline',
      start(src) {
        return src.match(/\$/)?.index;
      },
      tokenizer(src) {
        const block = /^\$\$([\s\S]+?)\$\$/.exec(src);
        if (block) return { type: 'math', raw: block[0], display: true };
        const inline = /^\$((?:\\.|[^$\n\\])+?)\$/.exec(src);
        if (inline && inline[1].trim()) return { type: 'math', raw: inline[0], display: false };
        return undefined;
      },
      renderer(token) {
        return slotHTML('span', 'math-slot', token.display ? 'display' : 'inline', token.raw);
      },
    },
  ],
  renderer: {
    code(code, infostring) {
      const text = `${code.replace(/\n$/, '')}\n`;
      const [name] = /^\S*/.exec(infostring || '');
      if (!name) return `<pre><code>${escapeHTML(text)}</code></pre>\n`;

      const language = /^[\w-]+$/.test(name) ? name.toLowerCase() : 'none';
      const className = `language-${language}`;
      const piece = drafting || language === 'none' ? '' : `code:${language}`;
      return `<pre class="${className}" tabindex="0">${slotHTML('code', className, piece, text)}</pre>\n`;
    },
  },
});

/** Run `render` as for text that is still arriving. */
function asDraft(render) {
  drafting = true;
  try {
    return render();
  } finally {
    drafting = false;
  }
}

/** Present legacy `<run>` blocks as fenced JavaScript. Display only. */
function displayContentOf(content) {
  const source = content || '';
  if (!source.includes('<run>')) return source;
  return source.replace(LEGACY_RUN_BLOCK, (_match, code) => {
    const body = code.trim();
    const fence = fenceFor(body);
    return `\n${fence}javascript\n${body}\n${fence}`;
  });
}

/** A whole source as HTML, its slots open. */
function markdownSlots(source) {
  const hit = markdownCache.get(source);
  if (hit !== undefined) return hit;
  return markdownCache.set(source, marked.parse(displayContentOf(source)));
}

/** `draft` is for text that is still arriving: nothing is cached. */
export function renderMarkdown(content, { draft = false } = {}) {
  const source = content || '';
  const html = draft
    ? asDraft(() => marked.parse(displayContentOf(source)))
    : markdownSlots(source);
  return fillPieces(html);
}

/* ------------------------------------------------------------------ *
 * Blocks
 * ------------------------------------------------------------------ */

/**
 * The source as marked's lexer sees it, and where each of its characters came
 * from. The lexer (marked 12) normalises before it tokenises: every line
 * ending becomes `\n`, and a run of tabs following a line's leading spaces
 * becomes four spaces per tab. Token `raw` strings are slices of that
 * normalised text, so mapping them back to the stored content needs the same
 * transform with its origins recorded. `origin` has one entry more than the
 * text: the end of the source.
 */
function lexerView(source) {
  const chars = [];
  const origin = [];
  /** Where on the line we are: 'spaces' (leading), 'tabs' (the run after them), 'done'. */
  let phase = 'spaces';

  for (let i = 0; i < source.length; i++) {
    const char = source[i];

    if (char === '\r' || char === '\n') {
      chars.push('\n');
      origin.push(i);
      if (char === '\r' && source[i + 1] === '\n') i++;
      phase = 'spaces';
      continue;
    }

    if (char === '\t' && phase !== 'done') {
      chars.push('    ');
      origin.push(i, i, i, i);
      phase = 'tabs';
      continue;
    }

    if (!(char === ' ' && phase === 'spaces')) phase = 'done';
    chars.push(char);
    origin.push(i);
  }

  origin.push(source.length);
  return { text: chars.join(''), origin };
}

function computeSourceBlocks(source) {
  const whole = [{ start: 0, end: source.length, token: null }];
  if (displayContentOf(source) !== source) return whole;

  let tokens;
  try {
    tokens = marked.lexer(source);
  } catch {
    return whole;
  }
  if (!tokens.every((token) => typeof token.raw === 'string')) return whole;

  const { text, origin } = lexerView(source);
  if (tokens.map((token) => token.raw).join('') !== text) return whole;

  const blocks = [];
  let offset = 0;
  for (const token of tokens) {
    const next = offset + token.raw.length;
    if (token.type !== 'space') {
      blocks.push({ start: origin[offset], end: origin[next], token });
    }
    offset = next;
  }
  return blocks.length ? blocks : whole;
}

/**
 * A message's top-level markdown blocks — paragraphs, headings, lists, code
 * blocks, tables — each with its span of the source (`start` and `end`,
 * character offsets, end exclusive) and its token. Blank lines between blocks
 * belong to none of them.
 *
 * The spans are only trusted when the tokens account for every character of
 * the source. The lexer drops some text (reference-link definitions) and a few
 * of its merges invent some; whenever the check fails, the whole message is
 * one block with no token. Selection gets coarser, but an edit can never land
 * in the wrong place.
 *
 * The same goes for legacy `<run>` blocks, which are rewritten before display
 * and so no longer line up with the source — but only when the rewrite
 * actually changes something. The mere text `<run>` (in a code block quoting
 * this very file, say) is ordinary content and splits into blocks as usual.
 *
 * Empty or whitespace-only content has no blocks. The result is shared and
 * must not be changed.
 */
export function sourceBlocks(content) {
  const source = typeof content === 'string' ? content : '';
  if (!source.trim()) return [];
  const hit = blocksCache.get(source);
  if (hit !== undefined) return hit;
  return blocksCache.set(source, computeSourceBlocks(source));
}

function parseToken(token) {
  try {
    return marked.parser([token]);
  } catch (error) {
    console.warn('Failed to render a markdown block:', error);
    return `<pre>${escapeHTML(token.raw)}</pre>`;
  }
}

/** One finished block as HTML, its slots open. */
function tokenSlots(token) {
  const key = `${token.type}\u0000${token.raw}`;
  const hit = tokenCache.get(key);
  if (hit !== undefined) return hit;
  return tokenCache.set(key, parseToken(token));
}

function wrapBlock(inner, index) {
  return `<div class="md-block" data-block="${index}">${inner}</div>`;
}

/**
 * A message body, one wrapper per top-level block, so a click can be traced
 * back to the text that produced it. Every message renders this way, editing
 * or not, so starting an edit never re-lays out the transcript. The wrappers
 * carry no padding or border: margins collapse through them exactly as they
 * would without them.
 */
export function renderMarkdownBlocks(content) {
  const source = typeof content === 'string' ? content : '';
  let html = bodyCache.get(source);
  if (html === undefined) {
    html = sourceBlocks(source)
      .map((block, index) =>
        wrapBlock(block.token ? tokenSlots(block.token) : markdownSlots(source), index),
      )
      .join('');
    bodyCache.set(source, html);
  }
  return fillPieces(html);
}

/* ------------------------------------------------------------------ *
 * Text being edited
 * ------------------------------------------------------------------ */

/** `sourceBlocks` for text that changes with every key: nothing is cached. */
export function draftBlocks(source) {
  return source.trim() ? computeSourceBlocks(source) : [];
}

/**
 * One block of `draftBlocks(source)` as HTML, without its wrapper. Unlike text
 * that streams in, its code keeps its slots: the user is looking right at it.
 */
export function draftBlockHTML(block, source) {
  return fillPieces(
    block.token ? parseToken(block.token) : marked.parse(displayContentOf(source)),
  );
}

/* ------------------------------------------------------------------ *
 * Streaming
 * ------------------------------------------------------------------ */

/**
 * How many blocks at the end may still change as text arrives. The last one
 * is unfinished, and what follows a list may turn out to belong to it ("2"
 * becoming "2. next"), so the one before it is not settled either.
 */
const UNSETTLED_BLOCKS = 2;

/** host element -> { source, blocks, parts: [{ html, nodes }] } */
const streams = new WeakMap();

/** The blocks of `source`, and how many of them are unchanged since `memo`. */
function streamedBlocks(source, memo) {
  if (memo && memo.blocks.length > UNSETTLED_BLOCKS && source.startsWith(memo.source)) {
    const kept = memo.blocks.length - UNSETTLED_BLOCKS;
    const from = memo.blocks[kept].start;
    const tail = computeSourceBlocks(source.slice(from));
    if (tail.every((block) => block.token)) {
      const moved = tail.map(({ start, end, token }) => ({
        start: start + from,
        end: end + from,
        token,
      }));
      return { blocks: [...memo.blocks.slice(0, kept), ...moved], kept };
    }
  }
  return { blocks: source.trim() ? computeSourceBlocks(source) : [], kept: 0 };
}

function streamedBlockHTML(block, source, last) {
  if (!block.token) return renderMarkdown(source, { draft: true });
  return fillPieces(last ? asDraft(() => parseToken(block.token)) : tokenSlots(block.token));
}

/**
 * Show `source`, text that is still arriving, in `host`. Only the blocks that
 * changed since the last call are parsed and replaced, so a long reply costs
 * no more per update than a short one. Finished blocks are typeset as soon as
 * the next one begins. `wrap` puts each block in the wrapper
 * `renderMarkdownBlocks` uses.
 */
export function streamMarkdownInto(host, content, { wrap = true } = {}) {
  const source = content || '';
  const memo = streams.get(host);
  if (!memo) host.textContent = '';

  const known = memo?.parts || [];
  const { blocks, kept } = streamedBlocks(source, memo);
  const parts = known.slice(0, kept);
  for (let i = kept; i < blocks.length; i++) {
    const inner = streamedBlockHTML(blocks[i], source, i === blocks.length - 1);
    parts.push({ html: wrap ? wrapBlock(inner, i) : inner, nodes: [] });
  }

  let same = kept;
  while (same < parts.length && known[same]?.html === parts[same].html) {
    parts[same] = known[same];
    same++;
  }

  for (let i = same; i < known.length; i++) {
    for (const node of known[i].nodes) node.remove();
  }
  for (let i = same; i < parts.length; i++) {
    const template = document.createElement('template');
    template.innerHTML = parts[i].html;
    parts[i].nodes = [...template.content.childNodes];
    typesetWithin(template.content);
    host.append(template.content);
  }

  streams.set(host, { source, blocks, parts });
}

/* ------------------------------------------------------------------ *
 * Code blocks
 * ------------------------------------------------------------------ */

function collapseOptions() {
  const config = state.data.config;
  return {
    autoCollapse: pickBoolean(true, config.autoCollapseCode, GLOBAL_SETTINGS.autoCollapseCode.default),
    threshold: pickInteger(
      20,
      config.codeCollapseThreshold,
      GLOBAL_SETTINGS.codeCollapseThreshold.default,
    ),
    previewLines: pickInteger(
      5,
      config.codeCollapsePreviewLines,
      GLOBAL_SETTINGS.codeCollapsePreviewLines.default,
    ),
    showHint: pickBoolean(
      true,
      config.showCodeCollapseHint,
      GLOBAL_SETTINGS.showCodeCollapseHint.default,
    ),
  };
}

/**
 * What a message's content node needs once it is in the page: its open slots
 * typeset, and its long code blocks made collapsible. Returns the blocks
 * whose overlay needs placing: the caller passes them, together with any
 * other rows', to `syncCodeOverlays`.
 *
 * A message being edited is treated exactly like any other: editing must not
 * change how the transcript looks, so long code blocks stay collapsible (and
 * collapsed) there too.
 */
export function finishContent(content, { urgent = true } = {}) {
  if (!content) return [];
  typesetWithin(content, { urgent });
  try {
    return setupCollapsibleCode(content, collapseOptions());
  } catch (error) {
    console.warn('Failed to set up collapsible code:', error);
    return [];
  }
}

