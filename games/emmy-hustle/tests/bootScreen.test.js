// src/ui/BootScreen.js: the boot screen view, the loader wiring and the "after paint" helper.
// Runs on a tiny fake DOM (no browser needed). The real page is checked separately in a browser.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { LoadTracker, PHASE, ACTION } from '../src/startup/loadProgress.js';
import { BOOT_TEXT } from '../src/startup/startupText.js';
import { afterNextPaint, connectLoader, createBootScreen, FADE_MS } from '../src/ui/BootScreen.js';

/* ------------------------------------------------------------ fake DOM */

class El {
  constructor(attrs = {}) {
    this.attrs = new Map(Object.entries(attrs));
    this.dataset = {};
    this.children = [];
    this.parentNode = null;
    this.listeners = new Map();
    this.hidden = false;
    this.textContent = '';
    this.removed = false;
    this.focused = false;
    this.classes = new Set();
    this.props = new Map();
    this.style = { setProperty: (k, v) => this.props.set(k, v) };
    this.classList = { add: (c) => this.classes.add(c), remove: (c) => this.classes.delete(c), contains: (c) => this.classes.has(c) };
  }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  removeAttribute(k) { this.attrs.delete(k); }
  append(child) { child.parentNode = this; this.children.push(child); return child; }
  all() { return this.children.flatMap((c) => [c, ...c.all()]); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  querySelectorAll(sel) {
    const part = /^\[data-boot="(.+)"\]$/.exec(sel);
    if (part) return this.all().filter((e) => e.getAttribute('data-boot') === part[1]);
    if (sel === 'button[data-action]') return this.all().filter((e) => e.tag === 'button');
    return [];
  }
  addEventListener(t, fn) { (this.listeners.get(t) ?? this.listeners.set(t, new Set()).get(t)).add(fn); }
  removeEventListener(t, fn) { this.listeners.get(t)?.delete(fn); }
  closest(sel) {
    for (let n = this; n; n = n.parentNode) if (sel === 'button[data-action]' && n.tag === 'button') return n;
    return null;
  }
  focus() { this.focused = true; }
  remove() { this.removed = true; }
  click() { const event = { target: this }; for (let n = this; n; n = n.parentNode) n.listeners.get('click')?.forEach((fn) => fn(event)); }
}

function makeScreen({ reduced = false } = {}) {
  const root = new El({ id: 'boot-screen' });
  root.dataset.phase = 'starting';
  const mk = (name) => root.append(new El({ 'data-boot': name }));
  const label = mk('label'); const percent = mk('percent'); const detail = mk('detail'); const bar = mk('bar');
  const drawn = [];
  const mascot = mk('mascot');
  mascot.getContext = () => ({ clearRect() {}, drawImage: (...a) => drawn.push(a) });
  const stage = new El(); stage.append(mascot);
  const buttons = {};
  for (const action of Object.values(ACTION)) {
    const button = new El(); button.tag = 'button'; button.dataset.action = action; button.hidden = true; root.append(button); buttons[action] = button;
  }
  const timers = [];
  let released = 0;
  const win = {
    __emmyBootGuard: { release: () => { released += 1; } },
    matchMedia: () => ({ matches: reduced }),
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cancelled = true; },
  };
  const doc = { body: new El() };
  doc.body.classList.add('boot-active');
  const screen = createBootScreen({ doc, win, root });
  return { screen, root, label, percent, detail, bar, buttons, mascot, stage, drawn, timers, win, doc, released: () => released };
}

const viewOf = (setup) => { const t = new LoadTracker({ files: [{ id: 'a', optional: true }], now: 0 }); setup?.(t); return t.getView(); };

/* ------------------------------------------------------------ the view */

test('taking over releases the page guard once', () => {
  const s = makeScreen();
  assert.equal(s.released(), 1);
});

test('loading: shows the label, a real percent and a determinate bar', () => {
  const s = makeScreen();
  s.screen.render(viewOf((t) => t.fileProgress('a', 0.42, 10)));
  assert.equal(s.root.dataset.phase, PHASE.LOADING);
  assert.equal(s.label.textContent, BOOT_TEXT.loading);
  assert.equal(s.percent.textContent, '42%');
  assert.equal(s.bar.getAttribute('aria-valuenow'), '42');
  assert.equal(s.root.props.get('--boot-progress'), '0.42');
});

test('preparing: never shows 100%; the bar is indeterminate', () => {
  const s = makeScreen();
  s.screen.render(viewOf((t) => t.fileComplete('a', 5)));
  assert.equal(s.root.dataset.phase, PHASE.PREPARING);
  assert.equal(s.label.textContent, BOOT_TEXT.preparing);
  assert.equal(s.percent.textContent, '');
  assert.equal(s.bar.getAttribute('aria-valuenow'), null);
});

test('stalled: offers Retry and Play anyway, with the friendly message', () => {
  const s = makeScreen();
  s.screen.render(viewOf((t) => t.tick(9000)));
  assert.equal(s.root.dataset.phase, PHASE.STALLED);
  assert.equal(s.label.textContent, BOOT_TEXT.stalledLabel);
  assert.equal(s.detail.textContent, BOOT_TEXT.stalledDetail);
  assert.equal(s.detail.hidden, false);
  assert.deepEqual(Object.entries(s.buttons).filter(([, b]) => !b.hidden).map(([k]) => k), [ACTION.RETRY, ACTION.PLAY_ANYWAY]);
  assert.equal(s.buttons[ACTION.RETRY].focused, true);
});

test('fatal: only Reload, no technical wording', () => {
  const s = makeScreen();
  s.screen.render(viewOf((t) => t.fatal('secret internal reason')));
  assert.deepEqual(Object.entries(s.buttons).filter(([, b]) => !b.hidden).map(([k]) => k), [ACTION.RELOAD]);
  const shown = [s.label.textContent, s.detail.textContent, s.percent.textContent].join(' ');
  assert.doesNotMatch(shown, /secret|internal|reason/);
});

test('buttons hide again when the state moves on', () => {
  const s = makeScreen();
  const tracker = new LoadTracker({ files: [{ id: 'a', optional: true }], now: 0 });
  tracker.tick(9000);
  s.screen.render(tracker.getView());
  tracker.fileProgress('a', 0.5, 9100);
  s.screen.render(tracker.getView());
  assert.ok(Object.values(s.buttons).every((b) => b.hidden));
  assert.equal(s.detail.hidden, true);
});

test('button clicks reach the one action handler; hidden buttons do nothing; unsubscribe works', () => {
  const s = makeScreen();
  const heard = [];
  const stop = s.screen.onAction((a) => heard.push(a));
  s.screen.render(viewOf((t) => t.tick(9000)));
  s.buttons[ACTION.RETRY].click();
  s.buttons[ACTION.PLAY_ANYWAY].click();
  s.buttons[ACTION.RELOAD].click(); // hidden right now
  assert.deepEqual(heard, [ACTION.RETRY, ACTION.PLAY_ANYWAY]);
  stop();
  s.buttons[ACTION.RETRY].click();
  assert.equal(heard.length, 2);
});

test('the mascot is drawn from the decoded image (no download) and the disc lights up', () => {
  const s = makeScreen();
  const image = {};
  assert.equal(s.screen.showMascot(image, { x: 0, y: 0, size: 128 }), true);
  assert.deepEqual(s.drawn[0], [image, 0, 0, 128, 128, 0, 0, 128, 128]);
  assert.ok(s.mascot.classList.contains('is-visible'));
  assert.equal(s.screen.showMascot(null, { x: 0, y: 0, size: 128 }), false);
});

test('a failing mascot never breaks loading', () => {
  const s = makeScreen();
  s.mascot.getContext = () => { throw new Error('no canvas'); };
  assert.equal(s.screen.showMascot({}, { x: 0, y: 0, size: 128 }), false);
});

test('showGameUi removes the boot-active class from the page', () => {
  const s = makeScreen();
  s.screen.showGameUi();
  assert.equal(s.doc.body.classList.contains('boot-active'), false);
});

test('dismiss with normal motion: a short fade (<= 200 ms), then removed and listeners gone', () => {
  const s = makeScreen();
  s.screen.dismiss();
  assert.ok(s.root.classList.contains('is-leaving'));
  assert.equal(s.root.removed, false);
  assert.ok(s.timers[0].ms <= 200 && s.timers[0].ms >= FADE_MS);
  s.timers[0].fn();
  assert.equal(s.root.removed, true);
  assert.equal(s.root.listeners.get('click').size, 0);
  s.screen.dismiss(); // second call does nothing
  assert.equal(s.timers.length, 1);
});

test('dismiss with reduced motion is instant', () => {
  const s = makeScreen({ reduced: true });
  s.screen.dismiss();
  assert.equal(s.root.removed, true);
  assert.equal(s.timers.length, 0);
});

test('dispose cancels a pending fade timer', () => {
  const s = makeScreen();
  s.screen.dismiss();
  s.screen.dispose();
  assert.equal(s.timers[0].cancelled, true);
});

test('without the boot markup the screen is inert and nothing throws', () => {
  const screen = createBootScreen({ doc: { getElementById: () => null }, win: {} });
  assert.equal(screen.active, false);
  screen.render({});
  screen.showGameUi();
  screen.dismiss();
  assert.equal(screen.showMascot({}, {}), false);
  assert.equal(typeof screen.onAction(() => {}), 'function');
});

/* ------------------------------------------------- loader wiring */

const EVENTS = { FILE_PROGRESS: 'fileprogress', FILE_COMPLETE: 'filecomplete', FILE_LOAD_ERROR: 'loaderror', COMPLETE: 'complete' };

function wire(files = [{ id: 'a', optional: true }]) {
  const loader = new EventEmitter();
  const tracker = new LoadTracker({ files, now: 0 });
  let time = 0;
  let changes = 0;
  const ticks = [];
  const win = { setInterval: (fn, ms) => { ticks.push({ fn, ms, cleared: false }); return ticks.length; }, clearInterval: (id) => { ticks[id - 1].cleared = true; } };
  const connection = connectLoader({ loader, events: EVENTS, tracker, now: () => time, onChange: () => { changes += 1; }, win });
  return { loader, tracker, connection, ticks, setTime: (t) => { time = t; }, changes: () => changes };
}

test('wiring: Phaser progress and completion drive the tracker', () => {
  const w = wire();
  w.setTime(100);
  w.loader.emit('fileprogress', { key: 'a' }, 0.5);
  assert.equal(w.tracker.getView().percent, 50);
  w.setTime(200);
  w.loader.emit('filecomplete', 'a', 'spritesheet', {});
  assert.equal(w.tracker.phase, PHASE.PREPARING);
  assert.ok(w.changes() >= 2);
});

test('wiring: an optional failure carries on with the fallback; the loader finishing settles stragglers', () => {
  const w = wire([{ id: 'a', optional: true }, { id: 'b', optional: true }]);
  w.loader.emit('loaderror', { key: 'a' });
  assert.equal(w.tracker.phase, PHASE.LOADING);
  w.loader.emit('complete');
  assert.equal(w.tracker.phase, PHASE.PREPARING);
  assert.deepEqual(w.tracker.fallbackIds, ['a', 'b']);
});

test('wiring: a required failure is fatal', () => {
  const w = wire([{ id: 'a' }]);
  w.loader.emit('loaderror', { key: 'a' });
  assert.equal(w.tracker.phase, PHASE.FATAL);
});

test('wiring: the timer notices a stall (8 s without progress)', () => {
  const w = wire();
  assert.equal(w.ticks.length, 1);
  w.setTime(7999); w.ticks[0].fn();
  assert.equal(w.tracker.phase, PHASE.LOADING);
  w.setTime(8000); w.ticks[0].fn();
  assert.equal(w.tracker.phase, PHASE.STALLED);
});

test('wiring: a stalled request is different from a failed one', () => {
  const stalled = wire(); stalled.setTime(9000); stalled.ticks[0].fn();
  const failed = wire(); failed.loader.emit('loaderror', { key: 'a' });
  assert.equal(stalled.tracker.phase, PHASE.STALLED);
  assert.deepEqual(stalled.tracker.fallbackIds, []); // still pending, not given up on
  assert.equal(failed.tracker.phase, PHASE.PREPARING);
  assert.deepEqual(failed.tracker.fallbackIds, ['a']);
});

test('wiring: stop removes every listener and the timer; later events change nothing', () => {
  const w = wire();
  w.connection.stop();
  w.connection.stop(); // safe to repeat
  assert.equal(w.ticks[0].cleared, true);
  for (const name of Object.values(EVENTS)) assert.equal(w.loader.listenerCount(name), 0);
  w.loader.emit('filecomplete', 'a');
  assert.equal(w.tracker.phase, PHASE.LOADING);
});

test('wiring: events for unknown files are ignored', () => {
  const w = wire();
  w.loader.emit('fileprogress', { key: 'zzz' }, 0.9);
  w.loader.emit('filecomplete', 'zzz');
  w.loader.emit('loaderror', undefined);
  assert.equal(w.tracker.phase, PHASE.LOADING);
  assert.equal(w.tracker.getView().percent, 0);
});

/* ------------------------------------------------------ after paint */

function fakeFrames() {
  const frames = []; const timers = []; const cancelled = [];
  return {
    frames, timers, cancelled,
    win: {
      requestAnimationFrame: (fn) => { frames.push(fn); return frames.length; },
      cancelAnimationFrame: (id) => cancelled.push(id),
      setTimeout: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length; },
      clearTimeout: (id) => { timers[id - 1].cleared = true; },
    },
  };
}

test('afterNextPaint waits two frames, then runs once', () => {
  const f = fakeFrames(); let runs = 0;
  afterNextPaint(() => { runs += 1; }, f.win);
  assert.equal(runs, 0);
  f.frames[0]();
  assert.equal(runs, 0);
  f.frames[1]();
  assert.equal(runs, 1);
  f.timers[0].fn(); // the fallback timer firing late does nothing
  assert.equal(runs, 1);
});

test('afterNextPaint falls back to a short timer when frames never fire', () => {
  const f = fakeFrames(); let runs = 0;
  afterNextPaint(() => { runs += 1; }, f.win);
  assert.ok(f.timers[0].ms <= 200);
  f.timers[0].fn();
  assert.equal(runs, 1);
});

test('afterNextPaint can be cancelled', () => {
  const f = fakeFrames(); let runs = 0;
  const cancel = afterNextPaint(() => { runs += 1; }, f.win);
  cancel();
  f.timers[0].fn();
  f.frames[0]?.();
  assert.equal(runs, 0);
});
