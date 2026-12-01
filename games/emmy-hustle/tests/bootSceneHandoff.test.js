// Stage 3, Step 3: BootScene's hand-off (intro by default, ?skipintro in development only) and the
// whole start-up chain BootScene -> IntroScene -> GameScene. Runs the REAL BootScene, IntroScene,
// BootScreen, IntroScreen, SettingsPanel, World and save system on test stand-ins for Phaser and the page.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installFakeDom } from './support/fakeDom.js';
import { makeWorldScene } from './support/fakeWorldScene.js';
import { MemoryStorage } from './support/memoryStorage.js';
import BootScene from '../src/scenes/BootScene.js';
import IntroScene from '../src/scenes/IntroScene.js';
import SettingsPanel from '../src/ui/SettingsPanel.js';
import { BOOT_ACTIVE_CLASS } from '../src/ui/BootScreen.js';
import { ACTION, PHASE } from '../src/startup/loadProgress.js';
import { describeSaveStatus } from '../src/startup/saveNotice.js';
import { BOOT_TEXT, SAVE_NOTICE_TEXT } from '../src/startup/startupText.js';
import { CHARACTER } from '../src/config.js';
import { SAVE_KEYS } from '../src/state/saveSchema.js';
import { GameState } from '../src/state/GameState.js';
import { getSaveManager, startSaveSystem } from '../src/state/saveSystem.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

/* ------------------------------------------------------------ fakes */

class PhaserLikeEmitter extends EventEmitter {
  once(event, fn, context) {
    return super.once(event, context ? fn.bind(context) : fn);
  }
  on(event, fn, context) {
    if (!context) return super.on(event, fn);
    const bound = fn.bind(context);
    bound.orig = fn; bound.ctx = context;
    return super.on(event, bound);
  }
  off(event, fn, context) {
    for (const l of this.listeners(event)) if (l === fn || (l.orig === fn && (!context || l.ctx === context))) super.removeListener(event, l);
    return this;
  }
}

// The boot screen's markup, as a few fake elements (the real page has it in index.html).
class El {
  constructor() { this.attrs = new Map(); this.dataset = {}; this.children = []; this.parentNode = null; this.listeners = new Map();
    this.hidden = false; this.textContent = ''; this.removed = false; this.classes = new Set(); this.props = new Map();
    this.style = { setProperty: (k, v) => this.props.set(k, v) };
    this.classList = { add: (c) => this.classes.add(c), remove: (c) => this.classes.delete(c), contains: (c) => this.classes.has(c) }; }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  removeAttribute(k) { this.attrs.delete(k); }
  append(c) { c.parentNode = this; this.children.push(c); return c; }
  all() { return this.children.flatMap((c) => [c, ...c.all()]); }
  querySelector(s) { return this.querySelectorAll(s)[0] ?? null; }
  querySelectorAll(s) {
    const m = /^\[data-boot="(.+)"\]$/.exec(s);
    if (m) return this.all().filter((e) => e.getAttribute('data-boot') === m[1]);
    if (s === 'button[data-action]') return this.all().filter((e) => e.tag === 'button');
    return [];
  }
  addEventListener(t, f) { (this.listeners.get(t) ?? this.listeners.set(t, new Set()).get(t)).add(f); }
  removeEventListener(t, f) { this.listeners.get(t)?.delete(f); }
  closest(sel) { for (let n = this; n; n = n.parentNode) if (sel === 'button[data-action]' && n.tag === 'button') return n; return null; }
  focus() {}
  remove() { this.removed = true; }
  click() { const e = { target: this }; for (let n = this; n; n = n.parentNode) n.listeners.get('click')?.forEach((f) => f(e)); }
}

function makeBootRoot() {
  const root = new El();
  const part = (name) => { const e = root.append(new El()); e.setAttribute('data-boot', name); return e; };
  const label = part('label'); part('percent'); const detail = part('detail'); part('bar');
  const mascot = part('mascot'); mascot.getContext = () => ({ clearRect() {}, drawImage() {} });
  const buttons = {};
  for (const action of Object.values(ACTION)) { const b = root.append(new El()); b.tag = 'button'; b.dataset.action = action; b.hidden = true; buttons[action] = b; }
  return { root, label, detail, buttons, visibleButtons: () => Object.entries(buttons).filter(([, b]) => !b.hidden).map(([k]) => k) };
}

function makeEnv({ dev = false, search = '', storage = new MemoryStorage(), reduced = false } = {}) {
  const fake = installFakeDom();
  const savedGlobals = { localStorage: globalThis.localStorage, env: globalThis.__viteEnv, performance: Object.getOwnPropertyDescriptor(globalThis, 'performance') };
  globalThis.localStorage = storage;
  globalThis.__viteEnv = { BASE_URL: '/emmy-hustle/', DEV: dev, PROD: !dev };
  let clock = 0;
  Object.defineProperty(globalThis, 'performance', { value: { now: () => clock }, configurable: true, writable: true });

  const boot = makeBootRoot();
  const realGet = fake.document.getElementById;
  fake.document.getElementById = (id) => (id === 'boot-screen' ? boot.root : realGet(id));
  const docListeners = new Map();
  fake.document.addEventListener = (type, fn) => (docListeners.get(type) ?? docListeners.set(type, new Set()).get(type)).add(fn);
  fake.document.removeEventListener = (type, fn) => docListeners.get(type)?.delete(fn);
  fake.document.body.classList.add(BOOT_ACTIVE_CLASS);

  // every change to the "game interface hidden" class, with how many scenes had started at that moment
  const log = [];
  const classEvents = [];
  const bodyClasses = fake.document.body.classList;
  const origAdd = bodyClasses.add; const origRemove = bodyClasses.remove;
  bodyClasses.add = (c) => { if (c === BOOT_ACTIVE_CLASS) classEvents.push({ op: 'hide', starts: log.length }); origAdd(c); };
  bodyClasses.remove = (c) => { if (c === BOOT_ACTIVE_CLASS) classEvents.push({ op: 'reveal', starts: log.length }); origRemove(c); };
  const hidden = () => fake.document.body.classList.contains(BOOT_ACTIVE_CLASS);

  const timers = { intervals: [], timeouts: [] };
  const reloads = [];
  Object.assign(fake.window, {
    location: { search, reload: () => reloads.push(1) },
    innerWidth: 393, innerHeight: 800, devicePixelRatio: 2,
    matchMedia: () => ({ matches: reduced }),
    setInterval: (fn, ms) => (timers.intervals.push({ fn, ms, cleared: false }), timers.intervals.length),
    clearInterval: (id) => { timers.intervals[id - 1].cleared = true; },
    setTimeout: (fn, ms) => (timers.timeouts.push({ fn, ms, cleared: false, ran: false }), timers.timeouts.length),
    clearTimeout: (id) => { if (timers.timeouts[id - 1]) timers.timeouts[id - 1].cleared = true; },
  });

  const registry = new Map();
  const loader = new PhaserLikeEmitter();
  loader.inflight = new Set();
  loader.requested = [];
  loader.spritesheet = (key, url) => loader.requested.push({ key, url });
  const state = { sheetLoaded: false, breakTextures: false, failStart: null, animsCreated: 0 };
  const scene = new BootScene();
  Object.assign(scene, {
    load: loader,
    events: new PhaserLikeEmitter(),
    registry: { get: (k) => registry.get(k), set: (k, v) => registry.set(k, v) },
    textures: {
      exists: (k) => { if (state.breakTextures) throw new Error('texture failure'); return k === CHARACTER.sheetKey ? state.sheetLoaded : true; },
      get: () => ({ getSourceImage: () => ({}), frameTotal: 33 }),
    },
    anims: { exists: () => false, create: () => { state.animsCreated += 1; } },
    scene: {
      start: (key) => { if (state.failStart === key) throw new Error('cannot start'); log.push({ key, hidden: hidden() }); },
      restart: () => log.push({ key: 'restart', hidden: hidden() }),
    },
  });

  const env = {
    fake, scene, boot, loader, registry, log, classEvents, timers, reloads, state, storage, hidden, docListeners,
    setClock: (ms) => { clock = ms; },
    // Phaser: init -> preload -> (files load) -> create
    begin() { scene.init(); scene.preload(); },
    finishLoading({ sheet = true } = {}) {
      if (sheet) {
        state.sheetLoaded = true;
        loader.emit('fileprogress', { key: CHARACTER.sheetKey }, 0.5);
        loader.emit('filecomplete', CHARACTER.sheetKey, 'spritesheet', {});
      } else {
        loader.emit('loaderror', { key: CHARACTER.sheetKey, src: 'x' });
      }
      loader.emit('complete');
      scene.create();
    },
    // the browser has painted "Preparing…": the blocking work runs
    paint() { for (const t of timers.timeouts) if (t.ms === 150 && !t.cleared && !t.ran) { t.ran = true; t.fn(); } },
    run(opts) { env.begin(); env.finishLoading(opts); env.paint(); },
    stall() { clock = 9000; const tick = [...timers.intervals].reverse().find((i) => !i.cleared); tick.fn(); },
    saveLoads() { return storage.calls.filter(([op, key]) => op === 'get' && key === SAVE_KEYS.main).length; },
    restore() {
      globalThis.localStorage = savedGlobals.localStorage; if (savedGlobals.localStorage === undefined) delete globalThis.localStorage;
      globalThis.__viteEnv = savedGlobals.env; if (savedGlobals.env === undefined) delete globalThis.__viteEnv;
      Object.defineProperty(globalThis, 'performance', savedGlobals.performance);
      fake.restore();
    },
  };
  return env;
}

// What one start of the save system reads from a fresh storage (so "exactly once" can be counted).
function readsForOneLoad() {
  const storage = new MemoryStorage();
  startSaveSystem({ storage, target: new GameState() });
  return storage.calls.filter(([op, key]) => op === 'get' && key === SAVE_KEYS.main).length;
}

// IntroScene, built the way Phaser would, sharing the boot scene's registry and start log.
function makeIntro(env) {
  const world = makeWorldScene();
  const intro = new IntroScene();
  Object.assign(intro, {
    physics: world.physics, add: world.add, tweens: world.tweens, zones: world.zones,
    events: new PhaserLikeEmitter(),
    registry: env.scene.registry,
    textures: { exists: () => true, get: () => ({ getSourceImage: () => ({ width: 64, height: 96 }) }) },
    scale: { width: 393, height: 800, on() {}, off() {} },
    cameras: { main: { setBounds() {}, setZoom() {}, centerOn() {} } },
    scene: { start: (key) => env.log.push({ key, hidden: env.hidden() }) },
  });
  return intro;
}

const quiet = (fn) => { const e = console.error, w = console.warn, i = console.info; console.error = console.warn = console.info = () => {}; try { return fn(); } finally { console.error = e; console.warn = w; console.info = i; } };
const keysStarted = (env) => env.log.filter((l) => l.key !== 'restart').map((l) => l.key);

/* ------------------------------------------------ default: the intro */

test('production start-up ends in the IntroScene, not the game', () => {
  const env = makeEnv({ dev: false });
  quiet(() => env.run());
  assert.deepEqual(keysStarted(env), ['IntroScene']);
  env.restore();
});

test('development start-up (no flag) also ends in the IntroScene', () => {
  const env = makeEnv({ dev: true, search: '' });
  quiet(() => env.run());
  assert.deepEqual(keysStarted(env), ['IntroScene']);
  env.restore();
});

test('the game interface stays hidden when going to the intro, and the loading screen fades away', () => {
  const env = makeEnv();
  quiet(() => env.run());
  assert.equal(env.hidden(), true, 'HUD/joystick still hidden');
  assert.deepEqual(env.classEvents, [], 'the hidden-interface class was never touched by the hand-off');
  assert.equal(env.log[0].hidden, true);
  assert.ok(env.boot.root.classes.has('is-leaving') || env.boot.root.removed, 'the loading screen is leaving');
  env.restore();
});

/* ---------------------------------------------------- ?skipintro */

test('?skipintro in a development build goes straight to the game, with the interface revealed just before', () => {
  const env = makeEnv({ dev: true, search: '?skipintro' });
  quiet(() => env.run());
  assert.deepEqual(keysStarted(env), ['GameScene']);
  assert.equal(env.log[0].hidden, false, 'the HUD was un-hidden before GameScene started');
  assert.deepEqual(env.classEvents, [{ op: 'reveal', starts: 0 }]);
  env.restore();
});

test('?skipintro is ignored in a production build (any spelling)', () => {
  for (const search of ['?skipintro', '?skipintro=1', '?skipintro=true', '?x=1&skipintro', '?SKIPINTRO']) {
    const env = makeEnv({ dev: false, search });
    quiet(() => env.run());
    assert.deepEqual(keysStarted(env), ['IntroScene'], search);
    assert.equal(env.hidden(), true, search);
    env.restore();
  }
});

test('the development flag must be exactly true: truthy lookalikes do not enable it', () => {
  for (const dev of ['true', 1, {}, 'DEV']) {
    const env = makeEnv({ dev, search: '?skipintro' });
    quiet(() => env.run());
    assert.deepEqual(keysStarted(env), ['IntroScene'], String(dev));
    env.restore();
  }
});

test('?skipintro=0 / false / off in development still shows the intro', () => {
  for (const search of ['?skipintro=0', '?skipintro=false', '?skipintro=off']) {
    const env = makeEnv({ dev: true, search });
    quiet(() => env.run());
    assert.deepEqual(keysStarted(env), ['IntroScene'], search);
    env.restore();
  }
});

test('?skipintro never skips loading, preparing or the save system', () => {
  const env = makeEnv({ dev: true, search: '?skipintro' });
  quiet(() => {
    env.begin();
    assert.deepEqual(keysStarted(env), [], 'nothing starts at the beginning of loading');
    env.loader.emit('fileprogress', { key: CHARACTER.sheetKey }, 0.4);
    env.stall();
    assert.deepEqual(keysStarted(env), [], 'nor while a file is slow');
    assert.equal(env.saveLoads(), 0, 'the save is not even read yet');
    env.state.sheetLoaded = true;
    env.loader.emit('filecomplete', CHARACTER.sheetKey, 'spritesheet', {});
    env.loader.emit('complete');
    env.scene.create();
    assert.deepEqual(keysStarted(env), [], 'nor before "Preparing…" has been shown and the blocking work done');
    assert.equal(env.boot.root.dataset.phase, PHASE.PREPARING);
    env.paint();
  });
  assert.deepEqual(keysStarted(env), ['GameScene']);
  assert.equal(env.saveLoads(), readsForOneLoad(), 'the save was loaded, once, before the game started');
  assert.ok(env.state.animsCreated > 0, 'the character animations were created');
  env.restore();
});

/* ------------------------------------------------- save system once */

test('the save system starts exactly once on the intro path and on the skip path', () => {
  const expected = readsForOneLoad();
  assert.ok(expected >= 1);
  for (const opts of [{ dev: false }, { dev: true, search: '?skipintro' }]) {
    const env = makeEnv(opts);
    quiet(() => env.run());
    assert.equal(env.saveLoads(), expected, JSON.stringify(opts));
    assert.ok(getSaveManager(), 'saving is running');
    env.restore();
  }
});

test('even after a Retry the save system starts exactly once', () => {
  const expected = readsForOneLoad();
  const env = makeEnv();
  quiet(() => {
    env.begin();
    env.loader.emit('fileprogress', { key: CHARACTER.sheetKey }, 0.3);
    env.stall();
    env.boot.buttons[ACTION.RETRY].click(); // a Retry restarts the scene
    assert.equal(env.log.filter((l) => l.key === 'restart').length, 1);
    env.scene.events.emit('shutdown'); // Phaser shuts the scene down, then runs it again
    env.begin();
    assert.equal(env.saveLoads(), 0, 'a retry reads no save');
    env.finishLoading();
    env.paint();
  });
  assert.equal(env.saveLoads(), expected);
  assert.deepEqual(keysStarted(env), ['IntroScene']);
  env.restore();
});

/* ------------------------------------------------- the save notice */

test('the start-up save notice is stored for the intro: none for a healthy save, a plain sentence when saving fails', () => {
  let env = makeEnv();
  quiet(() => env.run());
  assert.equal(env.registry.has('startupSaveNotice'), true);
  assert.equal(env.registry.get('startupSaveNotice'), null, 'nothing to say about a healthy or new save');
  env.restore();

  env = makeEnv({ storage: new MemoryStorage({}, { failGet: '*', failSet: '*' }) });
  quiet(() => env.run());
  const notice = env.registry.get('startupSaveNotice');
  assert.ok(notice && typeof notice.text === 'string' && notice.text.length > 0);
  assert.doesNotMatch(notice.text, /storage|error|quota|exception/i);
  env.restore();
});

test('the notice is stored BEFORE the intro starts, and the IntroScene shows it', () => {
  const env = makeEnv({ storage: new MemoryStorage({}, { failGet: '*', failSet: '*' }) });
  let atStart = 'unset';
  const origStart = env.scene.scene.start;
  env.scene.scene.start = (key) => { atStart = env.registry.get('startupSaveNotice'); origStart(key); };
  quiet(() => env.run());
  assert.ok(atStart && atStart.text, 'already stored when the intro started');

  const intro = makeIntro(env);
  quiet(() => intro.create());
  const line = env.fake.app.querySelector('.intro-notice');
  assert.equal(line.hidden, false);
  assert.equal(line.textContent, atStart.text);
  assert.ok(Object.values(SAVE_NOTICE_TEXT).includes(line.textContent));
  env.restore();
});

test('a healthy save shows no notice on the intro', () => {
  const env = makeEnv();
  quiet(() => env.run());
  const intro = makeIntro(env);
  quiet(() => intro.create());
  assert.equal(env.fake.app.querySelector('.intro-notice').hidden, true);
  env.restore();
});

/* --------------------------------------- the whole chain, and Play */

test('Play starts GameScene exactly once; the interface is revealed only then, never earlier', () => {
  const env = makeEnv();
  quiet(() => env.run());
  const intro = makeIntro(env);
  quiet(() => intro.create());

  assert.equal(env.hidden(), true, 'hidden while the title screen is showing');
  assert.deepEqual(env.classEvents, []);

  const play = env.fake.app.querySelector('.intro-play');
  play.click();
  play.click();
  play.click();

  assert.deepEqual(keysStarted(env), ['IntroScene', 'GameScene'], 'each scene started exactly once, in order');
  assert.deepEqual(env.classEvents, [{ op: 'reveal', starts: 1 }], 'revealed once, after the intro started and right before GameScene');
  assert.equal(env.log.find((l) => l.key === 'GameScene').hidden, false, 'revealed by the time GameScene starts');
  env.restore();
});

test('before Play the game interface is never un-hidden, even while settings are used', () => {
  const env = makeEnv();
  quiet(() => env.run());
  const intro = makeIntro(env);
  quiet(() => intro.create());
  const gear = env.fake.app.querySelector('.settings-btn');
  gear.click();
  gear.click();
  intro.update?.(16, 16);
  assert.equal(env.hidden(), true);
  assert.deepEqual(env.classEvents, []);
  assert.deepEqual(keysStarted(env), ['IntroScene']);
  env.restore();
});

test('the intro overlay fades out after Play and then removes itself; no settings panel is left for the game', () => {
  const env = makeEnv();
  quiet(() => env.run());
  const intro = makeIntro(env);
  quiet(() => intro.create());
  env.fake.app.querySelector('.settings-btn').click();
  env.fake.app.querySelector('.intro-play').click();

  assert.equal(env.fake.app.querySelector('.settings-btn'), null, 'intro settings gone before the game builds its own');
  assert.equal(env.fake.app.querySelector('.settings-panel'), null);
  assert.ok(env.fake.app.querySelector('#intro-screen'), 'the overlay is fading');
  // GameScene now builds its own settings panel (as it does in create): there must be exactly one
  const host = env.fake.document.createElement('div');
  env.fake.hud.appendChild(host);
  const gamePanel = new SettingsPanel({ buttonHost: host, panelHost: env.fake.app });
  assert.equal(env.fake.window.listenerCount('keydown'), 1, 'one key listener (the game\'s), not two');
  const fade = [...env.timers.timeouts].reverse().find((t) => !t.cleared && t.ms <= 200 && t.ms > 100);
  assert.ok(fade, 'a fade timer of 200 ms or less');
  fade.fn();
  assert.equal(env.fake.app.querySelector('#intro-screen'), null);
  assert.equal(env.fake.app.querySelectorAll?.('.settings-panel')?.length ?? 1, 1);
  gamePanel.destroy();
  env.restore();
});

/* --------------------------------------------------- failed transitions */

test('if the intro cannot be started, the game interface stays hidden and the player gets Reload', () => {
  const env = makeEnv();
  env.state.failStart = 'IntroScene';
  quiet(() => env.run());
  assert.deepEqual(keysStarted(env), []);
  assert.equal(env.hidden(), true, 'the HUD is not exposed');
  assert.equal(env.boot.root.dataset.phase, PHASE.FATAL);
  assert.deepEqual(env.boot.visibleButtons(), [ACTION.RELOAD]);
  assert.equal(env.boot.label.textContent, BOOT_TEXT.fatalLabel);
  assert.doesNotMatch(env.boot.root.all().map((e) => e.textContent).join(' '), /cannot start|error/i);
  env.boot.buttons[ACTION.RELOAD].click();
  assert.equal(env.reloads.length, 1, 'Reload works');
  env.restore();
});

test('if a direct start (?skipintro) fails, the interface is hidden again and Reload is offered', () => {
  const env = makeEnv({ dev: true, search: '?skipintro' });
  env.state.failStart = 'GameScene';
  quiet(() => env.run());
  assert.deepEqual(keysStarted(env), []);
  assert.equal(env.hidden(), true, 'hidden again after the failed start');
  assert.deepEqual(env.classEvents.map((e) => e.op), ['reveal', 'hide']);
  assert.equal(env.boot.root.dataset.phase, PHASE.FATAL);
  assert.deepEqual(env.boot.visibleButtons(), [ACTION.RELOAD]);
  env.restore();
});

test('if Play cannot start the game, the interface is hidden again and Play still works', () => {
  const env = makeEnv();
  quiet(() => env.run());
  const intro = makeIntro(env);
  quiet(() => intro.create());
  let fail = true;
  const start = intro.scene.start;
  intro.scene.start = (key) => { if (fail) throw new Error('cannot start'); start(key); };
  quiet(() => env.fake.app.querySelector('.intro-play').click());
  assert.equal(env.hidden(), true, 'the HUD is not exposed');
  assert.ok(!env.fake.app.querySelector('.intro-play').disabled, 'Play is not stuck disabled');
  fail = false;
  env.fake.app.querySelector('.intro-play').click();
  assert.deepEqual(keysStarted(env), ['IntroScene', 'GameScene']);
  assert.equal(env.hidden(), false);
  env.restore();
});

/* ------------------------------------ existing start-up behaviour intact */

test('loading still reports real progress, and a slow file offers Retry and Play anyway', () => {
  const env = makeEnv();
  quiet(() => {
    env.begin();
    env.loader.emit('fileprogress', { key: CHARACTER.sheetKey }, 0.45);
    assert.equal(env.boot.root.dataset.phase, PHASE.LOADING);
    assert.equal(env.boot.root.querySelector('[data-boot="percent"]').textContent, '45%');
    env.stall();
  });
  assert.equal(env.boot.root.dataset.phase, PHASE.STALLED);
  assert.deepEqual(env.boot.visibleButtons(), [ACTION.RETRY, ACTION.PLAY_ANYWAY]);
  assert.deepEqual(keysStarted(env), [], 'a stalled load never starts anything by itself');
  env.restore();
});

test('Play anyway on a stalled file carries on to the intro with the placeholder, saving once', () => {
  const expected = readsForOneLoad();
  const env = makeEnv();
  quiet(() => {
    env.begin();
    env.loader.emit('fileprogress', { key: CHARACTER.sheetKey }, 0.4);
    env.stall();
    env.boot.buttons[ACTION.PLAY_ANYWAY].click();
    env.scene.create(); // Phaser finishes the cancelled load and calls create()
    env.paint();
  });
  assert.deepEqual(keysStarted(env), ['IntroScene']);
  assert.equal(env.saveLoads(), expected);
  assert.equal(env.state.animsCreated, 0, 'no character animations without the sheet (the placeholder is used)');
  env.restore();
});

test('Play anyway still works when the loader never reports the cancelled request (fallback timer)', () => {
  const env = makeEnv();
  quiet(() => {
    env.begin();
    env.stall();
    env.boot.buttons[ACTION.PLAY_ANYWAY].click();
    const fallback = env.timers.timeouts.find((t) => t.ms === 1500 && !t.cleared);
    assert.ok(fallback);
    fallback.fn();
    env.paint();
  });
  assert.deepEqual(keysStarted(env), ['IntroScene']);
  env.restore();
});

test('an optional file that fails to load still reaches the intro', () => {
  const env = makeEnv();
  quiet(() => env.run({ sheet: false }));
  assert.deepEqual(keysStarted(env), ['IntroScene']);
  assert.equal(env.hidden(), true);
  env.restore();
});

test('a failure while preparing is still fatal: no save, no scene, Reload offered', () => {
  const env = makeEnv();
  quiet(() => {
    env.begin();
    env.state.sheetLoaded = true;
    env.loader.emit('filecomplete', CHARACTER.sheetKey, 'spritesheet', {});
    env.loader.emit('complete');
    env.scene.create();
    env.state.breakTextures = true; // texture building fails
    env.paint();
  });
  assert.deepEqual(keysStarted(env), []);
  assert.equal(env.saveLoads(), 0);
  assert.equal(env.hidden(), true);
  assert.deepEqual(env.boot.visibleButtons(), [ACTION.RELOAD]);
  env.restore();
});

test('"Preparing…" is shown (and no scene started) until the browser has painted', () => {
  const env = makeEnv();
  quiet(() => {
    env.begin();
    env.finishLoading();
    assert.equal(env.boot.root.dataset.phase, PHASE.PREPARING);
    assert.equal(env.boot.label.textContent, BOOT_TEXT.preparing);
    assert.deepEqual(keysStarted(env), []);
    assert.equal(env.saveLoads(), 0);
    env.paint();
  });
  assert.deepEqual(keysStarted(env), ['IntroScene']);
  env.restore();
});

test('every listener and timer the loading screen added is gone once the intro has started and the scene shuts down', () => {
  const env = makeEnv({ reduced: true });
  quiet(() => env.run());
  // as soon as the hand-off happens: the progress wiring and the button listener are already removed
  assert.ok(env.timers.intervals.every((i) => i.cleared), 'the progress tick is stopped');
  assert.equal(env.loader.listenerCount('fileprogress'), 0);
  assert.equal(env.loader.listenerCount('complete'), 0);
  assert.equal(env.boot.root.listeners.get('click')?.size ?? 0, 0, 'the screen\'s button listener is removed');
  // when Phaser shuts the scene down: the rest
  env.scene.events.emit('shutdown');
  assert.equal(env.loader.listenerCount('filecomplete'), 0);
  assert.equal(env.loader.listenerCount('loaderror'), 0);
  assert.equal(env.scene.boot, null);
  env.restore();
});

/* ------------------------------------------------------------ source */

test('the hand-off passes the development-build flag exactly as devFlags requires', () => {
  const source = strip(SOURCE('src/scenes/BootScene.js'));
  const calls = [...source.matchAll(/isSkipIntroEnabled\s*\(([^)]*)\)/g)];
  assert.equal(calls.length, 1);
  assert.match(calls[0][1], /isDev\s*:\s*import\.meta\.env\.DEV\b/);
  assert.match(calls[0][1], /search\s*:\s*window\.location\.search/);
});

test('BootScene remains the only place that starts the save system, once, behind a guard', () => {
  const source = strip(SOURCE('src/scenes/BootScene.js'));
  assert.equal([...source.matchAll(/\bstartSaveSystem\s*\(/g)].length, 1);
  assert.match(source, /if \(!boot\.saveStarted\) \{\s*boot\.saveStarted = true;\s*startSaveSystem\(\);/);
  for (const file of ['src/scenes/IntroScene.js', 'src/ui/IntroScreen.js', 'src/scenes/GameScene.js']) {
    assert.doesNotMatch(strip(SOURCE(file)), /\bstartSaveSystem\s*\(/, file);
  }
});

test('the scene order is Boot, Intro, Game, and the loading screen markup is untouched', () => {
  assert.match(strip(SOURCE('src/main.js')), /scene:\s*\[BootScene,\s*IntroScene,\s*GameScene\]/);
  const html = SOURCE('index.html');
  assert.match(html, /<body class="boot-active">/);
  assert.match(html, /<link rel="expect" href="#boot-end" blocking="render" \/>/);
  assert.ok(html.includes('id="boot-critical-css"'));
});

test('the GameScene is not changed by the intro work', () => {
  const game = SOURCE('src/scenes/GameScene.js');
  assert.doesNotMatch(game, /IntroScene|IntroScreen|boot-active|BootScreen|startup\//);
});
