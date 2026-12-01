import { CHARACTER } from '../config.js';
import { createPlayGate } from '../startup/playGate.js';
import { BOOT_TEXT } from '../startup/startupText.js';
import { fitMascotInSlot, getIntroArrangement } from '../startup/introLayout.js';
import { FADE_MS } from './BootScreen.js';
import SettingsPanel from './SettingsPanel.js';

// The title-screen interface that sits on top of the live view of Orisun Close.
//
// It is plain DOM, owned by this file, and knows nothing about the world, the camera, the
// player, money, missions or saves. The scene that shows it (a later step) supplies:
//   - onPlay: what to do when the player presses Play (called at most once)
//   - the save notice (from saveNotice.js), if there is one
//   - the mascot image, once the sprite sheet (or the drawn placeholder) is available
//
// Settings reuse the game's own SettingsPanel; opening it never starts the game.
// Everything this file adds to the page is removed again by destroy().

const MASCOT_FPS_FALLBACK = 2;

// What a screen does when the page has nowhere to mount it (never in the real page). The scene
// should treat `active: false` as "skip the intro and start the game".
const INERT_SCREEN = Object.freeze({
  active: false,
  play() {
    return false;
  },
  setNotice() {},
  showMascot() {
    return false;
  },
  layout() {},
  dismiss() {},
  destroy() {},
});

function element(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function prefersReducedMotion(win) {
  try {
    return Boolean(win && typeof win.matchMedia === 'function' && win.matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch (_) {
    return false;
  }
}

// True on desktops and laptops (and anything with a mouse or stylus); false on touch-only phones and tablets.
function hasFinePointer(win) {
  try {
    if (!win || typeof win.matchMedia !== 'function') return true;
    return win.matchMedia('(any-pointer: fine)').matches === true;
  } catch (_) {
    return true;
  }
}

// The two standing frames of the sheet's front view (breathing), as source rectangles.
export function idleFrameRects(character = CHARACTER) {
  const size = character.frameSize;
  const y = character.rowOfView.front * size;
  return character.animations.idle.frames.map((column) => ({ x: column * size, y, size }));
}

/**
 * @param {object} options
 * @param {() => void} options.onPlay          called once when Play is pressed
 * @param {HTMLElement} [options.host]         where the screen is mounted (default: #app)
 * @param {{text:string,tone:string}|null} [options.notice]  from describeSaveStatus()
 * @param {boolean} [options.reducedMotion]    default: the browser's setting
 * @param {(opts:{buttonHost:HTMLElement,panelHost:HTMLElement}) => {destroy:Function}} [options.createSettingsPanel]
 * @param {Document} [options.doc]
 * @param {Window} [options.win]
 */
export function createIntroScreen({
  onPlay,
  host,
  notice = null,
  reducedMotion,
  createSettingsPanel = (opts) => new SettingsPanel(opts),
  doc = globalThis.document,
  win = globalThis.window,
} = {}) {
  const mountPoint = host === undefined ? doc?.getElementById?.('app') : host;
  if (!mountPoint || typeof onPlay !== 'function') return INERT_SCREEN;

  const reduced = reducedMotion === undefined ? prefersReducedMotion(win) : reducedMotion === true;

  /* ------------------------------------------------------------- markup */

  const root = element(doc, 'div', 'intro');
  root.id = 'intro-screen';
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', BOOT_TEXT.title);
  root.dataset.motion = reduced ? 'reduced' : 'full';

  const shade = element(doc, 'div', 'intro-shade'); // darkens the world a little so the text is readable
  shade.setAttribute('aria-hidden', 'true');

  const settingsHost = element(doc, 'div', 'intro-settings'); // SettingsPanel puts its gear button here

  const content = element(doc, 'main', 'intro-content');
  const stage = element(doc, 'div', 'intro-stage'); // an empty slot; the mascot is drawn inside it
  const mascot = element(doc, 'canvas', 'intro-mascot');
  mascot.setAttribute('aria-hidden', 'true');
  stage.appendChild(mascot);

  const title = element(doc, 'h1', 'intro-title', BOOT_TEXT.title.toUpperCase());
  const playButton = element(doc, 'button', 'intro-play', BOOT_TEXT.play);
  playButton.type = 'button';
  const noticeLine = element(doc, 'p', 'intro-notice');
  noticeLine.setAttribute('role', 'status');
  noticeLine.hidden = true;
  const brand = element(doc, 'p', 'intro-brand', BOOT_TEXT.brandLine);

  content.append(stage, title, playButton, noticeLine, brand);
  root.append(shade, settingsHost, content);
  mountPoint.appendChild(root);

  /* ---------------------------------------------------------- settings */

  // The existing settings panel, unchanged. It stores its own button/panel, and writes only the
  // player's control preferences (never saved progress).
  let settingsPanel = null;
  try {
    settingsPanel = createSettingsPanel({ buttonHost: settingsHost, panelHost: root });
  } catch (error) {
    console.error('[Intro] The settings panel could not start.', error);
  }

  /* -------------------------------------------------------------- play */

  let destroyed = false;
  let fadeTimer = null;
  let idleTimer = null;
  let mascotShown = false;

  const gate = createPlayGate(() => {
    playButton.disabled = true; // a second tap cannot even land
    root.setAttribute('aria-busy', 'true');
    onPlay();
  });

  function play() {
    if (destroyed) return false;
    try {
      return gate.press();
    } catch (error) {
      // onPlay failed: the gate has re-opened, so give the button back and carry on.
      console.error('[Intro] Play could not start the game.', error);
      playButton.disabled = false;
      root.removeAttribute?.('aria-busy');
      return false;
    }
  }

  const onPlayClick = () => {
    play();
  };
  playButton.addEventListener('click', onPlayClick);

  /* ------------------------------------------------------------- notice */

  function setNotice(next) {
    if (destroyed) return;
    if (next && typeof next.text === 'string' && next.text.trim() !== '') {
      noticeLine.textContent = next.text;
      noticeLine.dataset.tone = next.tone === 'info' ? 'info' : 'warning';
      noticeLine.hidden = false;
    } else {
      noticeLine.textContent = '';
      delete noticeLine.dataset.tone;
      noticeLine.hidden = true;
    }
  }
  setNotice(notice);

  /* ------------------------------------------------------------ mascot */

  let drawFrame = null; // draws frame n (or the whole image for the placeholder)

  // Sizes the mascot inside its slot (never distorted, never blown up past the artwork's crispness).
  function layout() {
    if (destroyed) return;
    root.dataset.arrangement = getIntroArrangement({ width: win?.innerWidth, height: win?.innerHeight });
    if (!mascotShown || typeof stage.getBoundingClientRect !== 'function') return;
    const slot = stage.getBoundingClientRect();
    const fit = fitMascotInSlot({
      slotWidth: slot.width,
      slotHeight: slot.height,
      devicePixelRatio: win?.devicePixelRatio,
      frameSize: CHARACTER.frameSize,
    });
    if (!fit) return;
    mascot.style.width = `${Math.round(fit.displayWidth)}px`;
    mascot.style.height = `${Math.round(fit.displayHeight)}px`;
  }

  // `image` is the sprite sheet image (sheet: true) or the drawn placeholder image (sheet: false).
  function showMascot(image, { sheet = true } = {}) {
    if (destroyed || !image) return false;
    try {
      const size = CHARACTER.frameSize;
      if (typeof mascot.getContext !== 'function') return false;
      mascot.width = size;
      mascot.height = size;
      const context = mascot.getContext('2d');
      if (!context) return false;

      if (sheet) {
        const frames = idleFrameRects();
        drawFrame = (index) => {
          const f = frames[index % frames.length];
          context.clearRect(0, 0, size, size);
          context.drawImage(image, f.x, f.y, f.size, f.size, 0, 0, size, size);
        };
        drawFrame(0);
        // A gentle two-frame breath, unless the player prefers reduced motion.
        const fps = CHARACTER.animations.idle.fps || MASCOT_FPS_FALLBACK;
        if (!reduced && frames.length > 1 && typeof win?.setInterval === 'function') {
          let index = 0;
          idleTimer = win.setInterval(() => drawFrame((index = (index + 1) % frames.length)), 1000 / fps);
        }
      } else {
        // The drawn placeholder is one picture: fit it inside the frame without distortion.
        const w = image.width || size;
        const h = image.height || size;
        const scale = Math.min(size / w, size / h);
        context.clearRect(0, 0, size, size);
        context.drawImage(image, (size - w * scale) / 2, size - h * scale, w * scale, h * scale);
      }
      mascotShown = true;
      mascot.classList.add('is-visible');
      layout();
      return true;
    } catch (_) {
      return false; // the mascot is decoration; the screen works without it
    }
  }

  const onResize = () => layout();
  win?.addEventListener?.('resize', onResize);
  layout();

  // Enter / Space starts the game for keyboard players. Touch-only phones skip this, so no
  // keyboard focus ring is drawn around Play before anyone has used a keyboard.
  if (hasFinePointer(win)) {
    try {
      playButton.focus({ preventScroll: true });
    } catch (_) {
      /* focus is a nicety */
    }
  }

  /* ---------------------------------------------------------- teardown */

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    playButton.removeEventListener('click', onPlayClick);
    win?.removeEventListener?.('resize', onResize);
    if (idleTimer !== null) {
      win.clearInterval(idleTimer);
      idleTimer = null;
    }
    if (fadeTimer !== null) {
      win.clearTimeout(fadeTimer);
      fadeTimer = null;
    }
    releaseSettings();
    root.remove();
  }

  // The settings panel is the game's own and the game builds a fresh one when it starts, so ours
  // must be gone first (no two panels, no duplicate ids or key listeners).
  function releaseSettings() {
    try {
      settingsPanel?.destroy();
    } catch (_) {
      /* keep tearing down */
    }
    settingsPanel = null;
  }

  // A short fade (<= 200 ms, instant with reduced motion), then everything is removed.
  function dismiss() {
    if (destroyed || fadeTimer !== null) return;
    releaseSettings(); // right away, before the fade: the game is about to build its own panel
    root.setAttribute('aria-hidden', 'true');
    if (reduced || typeof win?.setTimeout !== 'function') {
      destroy();
      return;
    }
    root.classList.add('is-leaving');
    fadeTimer = win.setTimeout(destroy, FADE_MS + 20);
  }

  return {
    active: true,
    root,
    playButton,
    settingsHost,
    get settingsPanel() {
      return settingsPanel;
    },
    get played() {
      return gate.entered;
    },
    play,
    setNotice,
    showMascot,
    layout,
    dismiss,
    destroy,
  };
}
