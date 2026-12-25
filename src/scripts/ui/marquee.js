/**
 * Single-line labels that scroll, one character at a time, when they do not
 * fit their box.
 *
 * A label that fits is shown as it is. One that does not is cut to the
 * available width and ended with an ellipsis; every `STEP_MS` the start
 * moves one character on, until the rest fits, then it pauses for
 * `END_PAUSE_MS` and starts again.
 *
 * Text is measured on a canvas with the element's own font, and the ellipsis
 * is written into the text itself. Whatever is measured against must never
 * be sized by the text written into it: a select is given an explicit width,
 * and a text element must be stretched by its container.
 *
 * Reading an element's width after writing to another makes the browser lay
 * the page out again, so labels set together (`setMarqueeTexts`) are all
 * measured first and written afterwards: one layout, not one per label.
 *
 * Labels that are rebuilt often (the chat list) leave old elements behind;
 * `pruneMarquees` lets go of every one no longer in the document.
 */

const STEP_MS = 250;
const END_PAUSE_MS = 1500;
const ELLIPSIS = '…';
const SAFETY_PX = 1;
const SELECT_ARROW_PX = 28;

const entries = new Map();
const wiredSelects = new WeakSet();
let context = null;
let observer = null;

function reducedMotion() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

function px(value) {
  return Number.parseFloat(value) || 0;
}

function fontOf(element) {
  const style = getComputedStyle(element);
  return `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
}

function measure(text, font) {
  if (!context) context = document.createElement('canvas').getContext('2d');
  context.font = font;
  return context.measureText(text).width;
}

function fitFrom(chars, offset, width, font) {
  const rest = chars.slice(offset).join('');
  if (measure(rest, font) <= width) return { text: rest, end: true };

  let low = 0;
  let high = chars.length - offset;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    const candidate = chars.slice(offset, offset + mid).join('').trimEnd() + ELLIPSIS;
    if (measure(candidate, font) <= width) low = mid;
    else high = mid - 1;
  }
  return { text: chars.slice(offset, offset + low).join('').trimEnd() + ELLIPSIS, end: false };
}

function stop(entry) {
  clearTimeout(entry.timer);
  entry.timer = null;
}

function forget(entry) {
  stop(entry);
  entries.delete(entry.element);
  observer?.unobserve(entry.element);
}

/** Stop tracking every element that has left the document. */
export function pruneMarquees() {
  for (const entry of [...entries.values()]) {
    if (!entry.element.isConnected) forget(entry);
  }
}

function schedule(entry, delay) {
  stop(entry);
  entry.timer = setTimeout(() => advance(entry), delay);
}

function advance(entry) {
  entry.timer = null;
  if (!entry.element.isConnected) {
    forget(entry);
    return;
  }
  if (entry.paused) return;
  entry.offset = entry.atEnd ? 0 : entry.offset + 1;
  render(entry);
}

/** Everything read from the page to draw an entry. */
function metricsOf(entry) {
  return { width: entry.available() - SAFETY_PX, font: fontOf(entry.element) };
}

function render(entry, { width, font } = metricsOf(entry)) {
  stop(entry);

  if (entry.paused || width <= 0 || measure(entry.full, font) <= width) {
    entry.offset = 0;
    entry.atEnd = false;
    entry.write(entry.full);
    return;
  }

  const still = reducedMotion();
  if (still) entry.offset = 0;

  const { text, end } = fitFrom(entry.chars, entry.offset, width, font);
  entry.write(text);
  entry.atEnd = end;
  if (!still) schedule(entry, end ? END_PAUSE_MS : STEP_MS);
}

/** Draw several entries: every measurement first, then every write. */
function renderAll(list) {
  const metrics = list.map(metricsOf);
  list.forEach((entry, i) => render(entry, metrics[i]));
}

function observe(element) {
  if (typeof ResizeObserver === 'undefined') return;
  if (!observer) {
    observer = new ResizeObserver((records) => {
      renderAll(records.map((record) => entries.get(record.target)).filter(Boolean));
    });
  }
  observer.observe(element);
}

/** The entry of an element, holding what it should read. Draws nothing. */
function track(element, full, write, available) {
  let entry = entries.get(element);
  if (!entry) {
    entry = {
      element,
      full: null,
      chars: [],
      offset: 0,
      atEnd: false,
      paused: false,
      timer: null,
    };
    entries.set(element, entry);
    observe(element);
  }

  entry.write = write;
  entry.available = available;
  if (entry.full !== full) {
    entry.full = full;
    entry.chars = Array.from(full);
    entry.offset = 0;
    entry.atEnd = false;
  }
  return entry;
}

/* ------------------------------------------------------------------ *
 * Text elements
 * ------------------------------------------------------------------ */

function trackText(element, text) {
  return track(
    element,
    String(text ?? ''),
    (value) => {
      if (element.textContent !== value) element.textContent = value;
    },
    () => {
      const style = getComputedStyle(element);
      return element.clientWidth - px(style.paddingLeft) - px(style.paddingRight);
    },
  );
}

/** Set several labels at once: `[[element, text], ...]`. */
export function setMarqueeTexts(pairs) {
  renderAll(pairs.filter(([element]) => element).map(([element, text]) => trackText(element, text)));
}

export function setMarqueeText(element, text) {
  setMarqueeTexts([[element, text]]);
}

/* ------------------------------------------------------------------ *
 * Native selects
 * ------------------------------------------------------------------ */

function sizeSelect(select, options) {
  const style = getComputedStyle(select);
  const font = fontOf(select);
  const widest = options.reduce((max, option) => Math.max(max, measure(option.dataset.label, font)), 0);
  const chrome =
    px(style.paddingLeft) +
    px(style.paddingRight) +
    px(style.borderLeftWidth) +
    px(style.borderRightWidth) +
    SELECT_ARROW_PX +
    SAFETY_PX * 2;
  const width = `${Math.ceil(widest + chrome)}px`;
  if (select.style.width !== width) select.style.width = width;
}

function setPaused(element, paused) {
  const entry = entries.get(element);
  if (!entry || entry.paused === paused) return;
  entry.paused = paused;
  entry.offset = 0;
  render(entry);
}

function wireSelect(select) {
  if (wiredSelects.has(select)) return;
  wiredSelects.add(select);

  select.addEventListener('focus', () => setPaused(select, true));
  select.addEventListener('pointerdown', () => {
    if (document.activeElement === select) setPaused(select, true);
  });
  select.addEventListener('blur', () => setPaused(select, false));
  select.addEventListener('change', () => {
    const entry = entries.get(select);
    if (entry) entry.paused = false;
    syncSelectMarquee(select);
  });
}

export function syncSelectMarquee(select) {
  if (!select) return;
  wireSelect(select);

  const options = [...select.options];
  for (const option of options) {
    if (option.dataset.label === undefined) option.dataset.label = option.textContent;
  }

  const selected = select.options[select.selectedIndex] || null;
  for (const option of options) {
    if (option !== selected && option.textContent !== option.dataset.label) {
      option.textContent = option.dataset.label;
    }
  }

  sizeSelect(select, options);

  render(
    track(
      select,
      selected?.dataset.label ?? '',
      (value) => {
        const current = select.options[select.selectedIndex];
        if (current && current.textContent !== value) current.textContent = value;
      },
      () => {
        const style = getComputedStyle(select);
        return select.clientWidth - px(style.paddingLeft) - px(style.paddingRight) - SELECT_ARROW_PX;
      },
    ),
  );
}
