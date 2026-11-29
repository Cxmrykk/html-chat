import { marked, Prism, renderMathInElement } from '../vendor/index.js';
import { escapeHTML } from '../core/format.js';
import { fenceFor } from '../core/tools.js';
import { createLRU, weighStrings } from '../core/lru.js';
import { state } from '../store/state.js';
import { pickBoolean, pickInteger } from '../core/values.js';
import { GLOBAL_SETTINGS } from '../core/settings-schema.js';
import { setupCollapsibleCode, syncCodeOverlays } from './code-collapse.js';

/**
 * Markdown rendering plus the KaTeX/Prism post-pass.
 *
 * See AGENT.md §5: output is not sanitised, deliberately.
 *
 * Everything here is memoised. Markdown output depends on the source alone,
 * so it is cached by source text; a message body is cached whole, and each
 * of its blocks too, so a reply that streams in only parses its newest block
 * again. The math and highlighting pass is also deterministic, so its result
 * is cached by the HTML it was run on (`cachedEnhancement`): a message seen
 * before is put back already typeset. Only code collapsing, which carries
 * the user's open/closed state, runs every time.
 */

/*
 * Rows are rebuilt through `components/message.js`, which reads the collapse
 * state of their code blocks from here; the blocks themselves are
 * `code-collapse.js`.
 */
export { codeCollapseState, restoreCodeCollapseState, syncCodeOverlays } from './code-collapse.js';

// Switch to 'mathml' to drop the KaTeX font payload entirely.
const MATH_OUTPUT = 'htmlAndMathml';

const MATH_DELIMITERS = [
  { left: '$$', right: '$$', display: true },
  { left: '$', right: '$', display: false },
];

/** Marks a content node whose math and code are already done. */
export const ENHANCED_ATTR = 'data-enhanced';

/** What the post-pass leaves behind: if none of it is there, it changed nothing. */
const ENHANCED_MARKUP =
  '.katex, .katex-error, .token, pre[class*="language-"], code[class*="language-"]';

/** Caches, sized in characters. */
const markdownCache = createLRU({ maxEntries: 5000, maxWeight: 8_000_000, weigh: weighStrings });
const tokenCache = createLRU({ maxEntries: 20000, maxWeight: 8_000_000, weigh: weighStrings });
const bodyCache = createLRU({ maxEntries: 5000, maxWeight: 16_000_000, weigh: weighStrings });
const blocksCache = createLRU({ maxEntries: 64, weigh: () => 1 });
const enhancedCache = createLRU({ maxEntries: 5000, maxWeight: 32_000_000, weigh: weighStrings });

/**
 * Chats from before tool calling hold code the model wrote as `<run>` text.
 * Nothing parses or executes that any more, but left alone it would reach
 * `innerHTML` as an unknown element and collapse into one unreadable line.
 */
const LEGACY_RUN_BLOCK = /<run>([\s\S]*?)<\/run>/g;

// Claim `$...$` spans before marked can mangle them; auto-render handles the
// actual typesetting once the HTML is in the document.
marked.use({
  extensions: [
    {
      name: 'math',
      level: 'inline',
      start(src) {
        return src.match(/\$/)?.index;
      },
      tokenizer(src) {
        const block = /^\$\$([\s\S]+?)\$\$/.exec(src);
        if (block) return { type: 'math', raw: block[0], text: block[1] };
        const inline = /^\$([^\s$](?:\\.|[^$\n])*?)\$/.exec(src);
        if (inline) return { type: 'math', raw: inline[0], text: inline[1] };
        return undefined;
      },
      renderer(token) {
        return escapeHTML(token.raw);
      },
    },
  ],
});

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

export function renderMarkdown(content) {
  const source = content || '';
  const hit = markdownCache.get(source);
  if (hit !== undefined) return hit;
  return markdownCache.set(source, marked.parse(displayContentOf(source)));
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

function renderToken(token) {
  const key = `${token.type}\u0000${token.raw}`;
  const hit = tokenCache.get(key);
  if (hit !== undefined) return hit;
  let html;
  try {
    html = marked.parser([token]);
  } catch (error) {
    console.warn('Failed to render a markdown block:', error);
    html = `<pre>${escapeHTML(token.raw)}</pre>`;
  }
  return tokenCache.set(key, html);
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
  const hit = bodyCache.get(source);
  if (hit !== undefined) return hit;
  const html = sourceBlocks(source)
    .map((block, index) => {
      const inner = block.token ? renderToken(block.token) : renderMarkdown(source);
      return `<div class="md-block" data-block="${index}">${inner}</div>`;
    })
    .join('');
  return bodyCache.set(source, html);
}

/* ------------------------------------------------------------------ *
 * Post-pass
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

function typeset(element) {
  try {
    renderMathInElement(element, {
      delimiters: MATH_DELIMITERS,
      output: MATH_OUTPUT,
      throwOnError: false,
    });
    Prism.highlightAllUnder(element);
  } catch (error) {
    console.warn('Failed to enhance markdown (math/highlighting):', error);
  }
}

function collapsible(element) {
  try {
    return setupCollapsibleCode(element, collapseOptions());
  } catch (error) {
    console.warn('Failed to set up collapsible code:', error);
    return [];
  }
}

/** The typeset HTML for `raw`, if it was typeset before. */
export function cachedEnhancement(raw) {
  return typeof raw === 'string' ? enhancedCache.get(raw) : undefined;
}

/**
 * Typeset math and highlight code in a message's content node, unless that
 * is done already, and remember the result under `raw`, the HTML it was put
 * in with. Then make its long code blocks collapsible. Returns the blocks
 * whose overlay needs placing: the caller passes them, together with any
 * other rows', to `syncCodeOverlays`.
 *
 * A message being edited is enhanced exactly like any other: editing must not
 * change how the transcript looks, so long code blocks stay collapsible (and
 * collapsed) there too.
 */
export function enhanceContent(content, raw) {
  if (!content) return [];
  if (!content.hasAttribute(ENHANCED_ATTR)) {
    typeset(content);
    content.setAttribute(ENHANCED_ATTR, '');
    // An image opened inside the body must not be remembered as open.
    if (typeof raw === 'string' && !content.querySelector('.expanded, .has-expanded')) {
      enhancedCache.set(raw, content.querySelector(ENHANCED_MARKUP) ? content.innerHTML : raw);
    }
  }
  return collapsible(content);
}

/** The whole post-pass on any element, with nothing cached. */
export function enhance(element) {
  if (!element) return;
  typeset(element);
  syncCodeOverlays(collapsible(element));
}
