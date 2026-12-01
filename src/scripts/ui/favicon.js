/**
 * The tab icon, in three states:
 *
 *   - idle:     the page's own icon, as `index.html` declares it;
 *   - loading:  a white spinner, the one tool calls show, turning while a
 *               reply is in progress (thinking, writing, running tools);
 *   - complete: the page's icon filled orange instead of white, shown when a
 *               reply finished while the user was away, until they return.
 *
 * Every drawn state is painted on a canvas and set as a PNG data URL, which
 * every browser accepts as an icon (not all of them take SVG). The spinner
 * is animated by redrawing it, a frame at a time.
 */

const MARK_PATH =
  'M248,46L256,55L238,72L256,89L248,98L224,77V67Z M274,30H286L270,114H258Z M296,46L288,55L306,72L288,89L296,98L320,77V67Z';
const MARK_VIEW = { x: 222, y: 27, width: 100, height: 90 };
const OUTLINE = '#282828';
const COMPLETE_FILL = '#ff8800';
const SPINNER_FILL = '#fff';

const SIZE = 64;
const FRAME_MS = 66;
const TURN_MS = 1000;
const SPOKES = 8;

let link = null;
let idleHref = '';
let idleType = '';
let mode = 'idle';
let timer = null;
let startedAt = 0;
let canvas = null;
let completeHref = null;
let installed = false;

function reducedMotion() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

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

/** The page's mark, as the declared icon draws it, with another fill. */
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

/** The tool-call spinner (`ICON_LOADER`), turned by `angle`, white with a dark edge. */
function drawSpinner(angle) {
  const ctx = context();
  const unit = SIZE / 24;
  ctx.translate(SIZE / 2, SIZE / 2);
  ctx.rotate(angle);
  ctx.lineCap = 'round';

  const spokes = (width, color) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    for (let i = 0; i < SPOKES; i++) {
      const a = (i * 2 * Math.PI) / SPOKES;
      ctx.moveTo(Math.cos(a) * 6 * unit, Math.sin(a) * 6 * unit);
      ctx.lineTo(Math.cos(a) * 10 * unit, Math.sin(a) * 10 * unit);
    }
    ctx.stroke();
  };

  spokes(2 * unit + 3, OUTLINE);
  spokes(2 * unit, SPINNER_FILL);
  return canvas.toDataURL('image/png');
}

function stopAnimation() {
  clearInterval(timer);
  timer = null;
}

function frame() {
  try {
    const angle = reducedMotion()
      ? 0
      : (((performance.now() - startedAt) % TURN_MS) / TURN_MS) * 2 * Math.PI;
    setIcon(drawSpinner(angle), 'image/png');
  } catch {
    stopAnimation();
    setIcon(idleHref, idleType);
  }
}

function show(next) {
  mode = next;
  stopAnimation();

  if (next === 'loading') {
    startedAt = performance.now();
    frame();
    if (!reducedMotion()) timer = setInterval(frame, FRAME_MS);
    return;
  }

  if (next === 'complete') {
    try {
      completeHref ??= drawMark(COMPLETE_FILL);
      setIcon(completeHref, 'image/png');
      return;
    } catch {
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
 * Follow whether a reply is in progress. When one ends while the user is
 * away, the icon turns orange until they come back.
 */
export function syncFavicon(active) {
  install();
  if (active) {
    if (mode !== 'loading') show('loading');
    return;
  }
  if (mode === 'loading') show(isPresent() ? 'idle' : 'complete');
}
