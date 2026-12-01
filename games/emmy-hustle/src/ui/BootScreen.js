import { ACTION, PHASE } from '../startup/loadProgress.js';

// The boot screen: the first thing the player sees, drawn by the static markup in
// index.html (so it is on screen before any JavaScript runs) and driven from here.
//
// This file has two independent parts, both free of Phaser imports so they can be tested:
//   1. createBootScreen()  the VIEW. Shows whatever LoadTracker.getView() says.
//   2. connectLoader()     the WIRING. Feeds Phaser loader events into a LoadTracker.
// The decisions (progress maths, stall detection, which buttons to offer) live in
// src/startup/loadProgress.js. Nothing here touches saves, money, missions or settings.

export const BOOT_ROOT_ID = 'boot-screen';
export const BOOT_ACTIVE_CLASS = 'boot-active'; // on <body> while the boot screen owns the page
export const FADE_MS = 160; // the hand-off fade; kept under 200 ms

const KNOWN_ACTIONS = new Set(Object.values(ACTION));

function part(root, name) {
  return root.querySelector(`[data-boot="${name}"]`);
}

function prefersReducedMotion(win) {
  try {
    return Boolean(win && typeof win.matchMedia === 'function' && win.matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch (_) {
    return false;
  }
}

// What the screen does when index.html has no boot markup (never in the real page).
// Same shape, does nothing, so the loading code never needs to check.
const INERT_SCREEN = Object.freeze({
  active: false,
  render() {},
  onAction() {
    return () => {};
  },
  showMascot() {
    return false;
  },
  showGameUi() {},
  dismiss() {},
  dispose() {},
});

/**
 * The view. Finds the boot markup that index.html already contains and updates it.
 *
 * @param {object} [options]
 * @param {Document} [options.doc]
 * @param {Window} [options.win]
 * @param {Element|null} [options.root]  override for tests
 */
export function createBootScreen({ doc = globalThis.document, win = globalThis.window, root } = {}) {
  const host = root === undefined ? doc?.getElementById?.(BOOT_ROOT_ID) : root;
  if (!host) return INERT_SCREEN;

  const label = part(host, 'label');
  const percent = part(host, 'percent');
  const detail = part(host, 'detail');
  const bar = part(host, 'bar');
  const mascot = part(host, 'mascot');
  const buttons = [...(host.querySelectorAll ? host.querySelectorAll('button[data-action]') : [])];

  let handler = null;
  let lastSignature = '';
  let lastPhase = '';
  let dismissed = false;
  let fadeTimer = null;
  let disposed = false;

  const onClick = (event) => {
    const button = event?.target?.closest?.('button[data-action]');
    if (!button || button.hidden || !handler) return;
    const action = button.dataset.action;
    if (KNOWN_ACTIONS.has(action)) handler(action);
  };
  host.addEventListener('click', onClick);

  // The page's own start-up guard (index.html) shows a "taking long" / "went wrong" state if
  // this file never loads. Once we are running, it has done its job and steps aside.
  try {
    win?.__emmyBootGuard?.release?.();
  } catch (_) {
    /* the guard is optional */
  }

  function render(view) {
    if (disposed || !view) return;
    const actions = Array.isArray(view.actions) ? view.actions : [];
    const signature = [view.phase, view.percent, view.label, view.detail, actions.join(',')].join('|');
    if (signature === lastSignature) return; // the tick calls this a few times a second
    lastSignature = signature;

    const loading = view.phase === PHASE.LOADING || view.phase === PHASE.STALLED;
    // While textures are built and saves start, the work has no measurable length, so the
    // bar goes indeterminate instead of claiming 100%.
    const indeterminate = view.phase === PHASE.PREPARING;

    host.dataset.phase = view.phase;
    host.setAttribute('aria-busy', view.phase === PHASE.FATAL || view.phase === PHASE.STALLED ? 'false' : 'true');
    host.style.setProperty('--boot-progress', String(Math.max(0, Math.min(1, view.progress || 0))));

    if (label) label.textContent = view.label ?? '';
    if (percent) percent.textContent = loading ? `${view.percent}%` : '';
    if (detail) {
      detail.textContent = view.detail ?? '';
      detail.hidden = !view.detail;
    }
    if (bar) {
      bar.setAttribute('aria-valuemin', '0');
      bar.setAttribute('aria-valuemax', '100');
      if (loading || view.phase === PHASE.READY) {
        bar.setAttribute('aria-valuenow', String(view.phase === PHASE.READY ? 100 : view.percent));
      } else if (bar.removeAttribute) {
        bar.removeAttribute('aria-valuenow'); // indeterminate
      }
    }

    let firstVisible = null;
    for (const button of buttons) {
      const wanted = actions.includes(button.dataset.action);
      button.hidden = !wanted;
      if (wanted && !firstVisible) firstVisible = button;
    }
    // Move keyboard focus to the first choice when choices appear (once per state).
    if (firstVisible && view.phase !== lastPhase && typeof firstVisible.focus === 'function') {
      try {
        firstVisible.focus({ preventScroll: true });
      } catch (_) {
        /* focus is a nicety */
      }
    }
    lastPhase = view.phase;
  }

  // Draws one frame of Emmy's sprite sheet (the front, standing frame) from the image
  // Phaser has already decoded, so nothing is downloaded twice.
  function showMascot(image, frame) {
    if (disposed || !mascot || !image || !frame) return false;
    try {
      const size = frame.size;
      if (typeof mascot.getContext !== 'function') return false;
      mascot.width = size;
      mascot.height = size;
      const context = mascot.getContext('2d');
      if (!context) return false;
      context.clearRect(0, 0, size, size);
      context.drawImage(image, frame.x, frame.y, size, size, 0, 0, size, size);
      mascot.classList.add('is-visible');
      mascot.parentNode?.classList?.add('has-mascot'); // lights the disc behind him
      return true;
    } catch (_) {
      return false; // the mascot is decoration; the loading screen works without it
    }
  }

  // Reveals the game's own interface. Called just BEFORE the game scene starts, so the HUD
  // is laid out and measurable, while this screen still covers it completely.
  function showGameUi() {
    doc?.body?.classList?.remove(BOOT_ACTIVE_CLASS);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    host.removeEventListener('click', onClick);
    handler = null;
    if (fadeTimer !== null) {
      win?.clearTimeout?.(fadeTimer);
      fadeTimer = null;
    }
  }

  function dismiss() {
    if (dismissed || disposed) return;
    dismissed = true;
    host.setAttribute('aria-hidden', 'true');
    const finish = () => {
      fadeTimer = null;
      host.remove();
      dispose();
    };
    if (prefersReducedMotion(win) || typeof win?.setTimeout !== 'function') {
      finish();
      return;
    }
    host.classList.add('is-leaving'); // CSS fades it out over FADE_MS
    fadeTimer = win.setTimeout(finish, FADE_MS + 20);
  }

  return {
    active: true,
    render,
    onAction(callback) {
      handler = typeof callback === 'function' ? callback : null;
      return () => {
        handler = null;
      };
    },
    showMascot,
    showGameUi,
    dismiss,
    dispose,
  };
}

/**
 * The wiring. Listens to a Phaser loader and tells the LoadTracker what happened, using the
 * event names it is given (Phaser.Loader.Events), so this file needs no Phaser import.
 * Also ticks the tracker a few times a second so a stall is noticed.
 *
 * @returns {{ stop: () => void }}  removes every listener and the timer
 */
export function connectLoader({
  loader,
  events,
  tracker,
  now = () => globalThis.performance?.now?.() ?? Date.now(),
  onChange = () => {},
  tickMs = 250,
  win = globalThis.window,
}) {
  const handlers = [
    [events.FILE_PROGRESS, (file, fraction) => tracker.fileProgress(file?.key, fraction, now())],
    [events.FILE_COMPLETE, (key) => tracker.fileComplete(key, now())],
    [events.FILE_LOAD_ERROR, (file) => tracker.fileFailed(file?.key, now())],
    [events.COMPLETE, () => tracker.loadComplete(now())],
  ].map(([name, run]) => [
    name,
    (...args) => {
      run(...args);
      onChange();
    },
  ]);

  for (const [name, fn] of handlers) loader.on(name, fn);

  const timer = win.setInterval(() => {
    tracker.tick(now());
    onChange();
  }, tickMs);

  let stopped = false;
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      win.clearInterval(timer);
      for (const [name, fn] of handlers) loader.off(name, fn);
    },
  };
}

/**
 * Runs `callback` once the browser has painted the current screen. Used so "Preparing…" is
 * really visible before the (blocking) texture building starts. This waits about two frames
 * (roughly 30 ms); it is not a minimum loading time. If frames never fire (for example a
 * background tab) a short timer runs it instead. Returns a function that cancels it.
 */
export function afterNextPaint(callback, win = globalThis.window) {
  let done = false;
  let fallback = null;
  let frame = null;
  const run = () => {
    if (done) return;
    done = true;
    if (fallback !== null) win.clearTimeout(fallback);
    callback();
  };
  if (typeof win.requestAnimationFrame === 'function') {
    frame = win.requestAnimationFrame(() => {
      frame = win.requestAnimationFrame(run);
    });
  }
  fallback = win.setTimeout(run, 150);
  return () => {
    if (done) return;
    done = true;
    if (fallback !== null) win.clearTimeout(fallback);
    if (frame !== null && typeof win.cancelAnimationFrame === 'function') win.cancelAnimationFrame(frame);
  };
}
