/**
 * The tab icon, in three states:
 *
 *   - idle:     the page's own icon, as `index.html` declares it;
 *   - loading:  the page's mark filled grey, shown while a reply is in
 *               progress (thinking, writing, running tools);
 *   - complete: the page's mark filled orange, shown when a reply finished
 *               while the user was away, until they return.
 *
 * Every drawn state is the page's mark with another fill, painted once on a
 * canvas and set as a PNG data URL, which every browser accepts as an icon
 * (not all of them take SVG). Nothing animates.
 */

const MARK_PATH =
  'M248,46L256,55L238,72L256,89L248,98L224,77V67Z M274,30H286L270,114H258Z M296,46L288,55L306,72L288,89L296,98L320,77V67Z';
const MARK_VIEW = { x: 222, y: 27, width: 100, height: 90 };
const OUTLINE = '#282828';
const LOADING_FILL = '#999999';
const COMPLETE_FILL = '#ff8800';

const SIZE = 64;

let link = null;
let idleHref = '';
let idleType = '';
let mode = 'idle';
let canvas = null;
let installed = false;

/** The marks drawn so far, by fill. */
const marks = new Map();

function isPresent() {
  return document.visibilityState === 'visible' && document.hasFocus();
}

function iconLink() {
  if (link?.isConnected) return link;
  link = document.querySelector('link[rel~="icon"]');
  if (!link) {
    link = document.createElement('link');
    link.rel = 'icon';
    document.head.appendChild(link);
  }
  return link;
}

function setIcon(href, type) {
  const element = iconLink();
  if (element.getAttribute('href') === href) return;
  if (type) element.type = type;
  else element.removeAttribute('type');
  element.href = href;
}

function context() {
  if (!canvas) {
    canvas = document.createElement('canvas');
    canvas.width = SIZE;
    canvas.height = SIZE;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, SIZE, SIZE);
  return ctx;
}

/** The page's mark, as the declared icon draws it, filled with `fill`. */
function drawMark(fill) {
  const ctx = context();
  const scale = SIZE / Math.max(MARK_VIEW.width, MARK_VIEW.height);
  ctx.translate((SIZE - MARK_VIEW.width * scale) / 2, (SIZE - MARK_VIEW.height * scale) / 2);
  ctx.scale(scale, scale);
  ctx.translate(-MARK_VIEW.x, -MARK_VIEW.y);
  const path = new Path2D(MARK_PATH);
  ctx.fillStyle = fill;
  ctx.fill(path, 'evenodd');
  ctx.strokeStyle = OUTLINE;
  ctx.lineWidth = 1;
  ctx.lineJoin = 'round';
  ctx.stroke(path);
  return canvas.toDataURL('image/png');
}

/** The mark filled `fill`, as a data URL: painted once, then cached. */
function markURL(fill) {
  if (!marks.has(fill)) marks.set(fill, drawMark(fill));
  return marks.get(fill);
}

function show(next) {
  mode = next;
  if (next === 'loading' || next === 'complete') {
    try {
      setIcon(markURL(next === 'loading' ? LOADING_FILL : COMPLETE_FILL), 'image/png');
      return;
    } catch {
      // No canvas here: nothing to draw, back to the declared icon.
      mode = 'idle';
    }
  }
  setIcon(idleHref, idleType);
}

function install() {
  if (installed) return;
  installed = true;
  const element = iconLink();
  idleHref = element.getAttribute('href') || '';
  idleType = element.getAttribute('type') || '';

  const returned = () => {
    if (mode === 'complete' && isPresent()) show('idle');
  };
  document.addEventListener('visibilitychange', returned);
  window.addEventListener('focus', returned);
}

/**
 * Follow whether a reply is in progress. While one runs the icon is the grey
 * mark; when it ends while the user is away, the orange one until they come
 * back.
 */
export function syncFavicon(active) {
  install();
  if (active) {
    if (mode !== 'loading') show('loading');
    return;
  }
  if (mode === 'loading') show(isPresent() ? 'idle' : 'complete');
}
