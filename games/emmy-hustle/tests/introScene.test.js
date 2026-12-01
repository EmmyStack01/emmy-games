// src/scenes/IntroScene.js: the title screen's live view of Orisun Close.
// Runs the REAL IntroScene, the REAL World, the REAL IntroScreen and the REAL SettingsPanel on test
// stand-ins for Phaser's scene, camera and the page. No browser or Phaser needed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installFakeDom } from './support/fakeDom.js';
import { makeWorldScene } from './support/fakeWorldScene.js';
import IntroScene, { INTRO_FOCUS, INTRO_FOCUS_OFFSET_Y, INTRO_SCENE_KEY, NEXT_SCENE, SAVE_NOTICE_KEY } from '../src/scenes/IntroScene.js';
import { CAMERA, CHARACTER, WORLD } from '../src/config.js';
import { PLAZA } from '../src/data/neighbourhood.js';
import { computeIntroCamera, INTRO_CAMERA } from '../src/startup/introCamera.js';
import { describeSaveStatus } from '../src/startup/saveNotice.js';
import { SAVE_NOTICE_TEXT } from '../src/startup/startupText.js';
import { BOOT_ACTIVE_CLASS, FADE_MS } from '../src/ui/BootScreen.js';
import gameState from '../src/state/GameState.js';
import { getSaveManager } from '../src/state/saveSystem.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

/* ------------------------------------------------------------- harness */

// Phaser's emitter takes a `this` for the listener as a third argument; Node's does not.
class PhaserLikeEmitter extends EventEmitter {
  once(event, fn, context) {
    return super.once(event, context ? fn.bind(context) : fn);
  }
}

function setup({ reduced = false, size = { width: 393, height: 800 }, textures = ['grass', CHARACTER.sheetKey, 'emmy_idle'], withApp = true, notice } = {}) {
  const fake = installFakeDom();
  if (!withApp) fake.app.remove();
  fake.document.body.classList.add(BOOT_ACTIVE_CLASS); // the start-up screens keep the game's interface hidden
  const docListeners = new Map();
  fake.document.addEventListener = (type, fn) => (docListeners.get(type) ?? docListeners.set(type, new Set()).get(type)).add(fn);
  fake.document.removeEventListener = (type, fn) => docListeners.get(type)?.delete(fn);

  const stored = [];
  const timers = { intervals: [], timeouts: [] };
  Object.assign(fake.window, {
    innerWidth: size.width,
    innerHeight: size.height,
    devicePixelRatio: 2,
    localStorage: { getItem: () => null, setItem: (k) => stored.push(k), removeItem: (k) => stored.push(k) },
    matchMedia: () => ({ matches: reduced }),
    setInterval: (fn, ms) => (timers.intervals.push({ fn, ms, cleared: false }), timers.intervals.length),
    clearInterval: (id) => { timers.intervals[id - 1].cleared = true; },
    setTimeout: (fn, ms) => (timers.timeouts.push({ fn, ms, cleared: false }), timers.timeouts.length),
    clearTimeout: (id) => { timers.timeouts[id - 1].cleared = true; },
  });

  const drawn = [];
  const realCreate = fake.document.createElement;
  fake.document.createElement = (tag) => {
    const el = realCreate(tag);
    el.getBoundingClientRect = () => ({ width: 300, height: 300 });
    if (tag === 'canvas') el.getContext = () => ({ clearRect() {}, drawImage: (...a) => drawn.push(a) });
    return el;
  };

  const scene = new IntroScene();
  const worldScene = makeWorldScene();
  const textureSet = new Set(textures);
  const images = {};
  const calls = { zoom: [], center: [], bounds: [], start: [], startedWhileUiHidden: [] };
  const scaleListeners = new Map();
  const registry = new Map();
  if (notice !== undefined) registry.set(SAVE_NOTICE_KEY, notice);

  Object.assign(scene, {
    zones: worldScene.zones,
    images: worldScene.images,
    physics: worldScene.physics,
    add: worldScene.add,
    tweens: worldScene.tweens,
    events: new PhaserLikeEmitter(),
    registry: { get: (k) => registry.get(k), set: (k, v) => registry.set(k, v) },
    textures: { exists: (k) => textureSet.has(k), get: (k) => ({ getSourceImage: () => (images[k] ??= { key: k, width: 64, height: 96 }) }) },
    scale: {
      width: size.width,
      height: size.height,
      on: (type, fn, ctx) => (scaleListeners.get(type) ?? scaleListeners.set(type, []).get(type)).push({ fn, ctx }),
      off: (type, fn) => scaleListeners.set(type, (scaleListeners.get(type) ?? []).filter((l) => l.fn !== fn)),
    },
    cameras: { main: {
      setBounds: (...a) => calls.bounds.push(a),
      setZoom: (z) => calls.zoom.push(z),
      centerOn: (x, y) => calls.center.push([x, y]),
    } },
    scene: { start: (key) => {
      calls.start.push(key);
      calls.startedWhileUiHidden.push(fake.document.body.classList.contains(BOOT_ACTIVE_CLASS));
    } },
  });

  const html = () => JSON.stringify(fake.app.children.map(function dump(n) { return { id: n.id, cls: n.className, kids: n.children.map(dump) }; }));
  const find = (selector) => fake.app.querySelector(selector);
  return {
    fake, scene, worldScene, calls, stored, timers, drawn, registry, docListeners, html, find, scaleListeners,
    shutdown: () => scene.events.emit('shutdown'),
    resize(width, height) { scene.scale.width = width; scene.scale.height = height; (scaleListeners.get('resize') ?? []).forEach((l) => l.fn.call(l.ctx)); },
    restore: () => fake.restore(),
  };
}

const expectedView = (t, { width = 393, height = 800, reduced = false } = {}) =>
  computeIntroCamera({ width, height, timeMs: t, reducedMotion: reduced, focus: INTRO_FOCUS, world: WORLD, camera: CAMERA });

/* --------------------------------------------------- creation and wiring */

test('the scene has its own key and is registered in main.js between BootScene and GameScene', () => {
  const t = setup();
  assert.equal(t.scene.sys.settings.key, INTRO_SCENE_KEY);
  assert.equal(INTRO_SCENE_KEY, 'IntroScene');
  const main = strip(SOURCE('src/main.js'));
  assert.match(main, /import IntroScene from '\.\/scenes\/IntroScene\.js';/);
  assert.match(main, /scene:\s*\[BootScene,\s*IntroScene,\s*GameScene\]/);
  t.restore();
});

test('creating the scene shows the title screen and does NOT start the game', () => {
  const t = setup();
  t.scene.create();
  assert.ok(t.find('#intro-screen'), 'the overlay is mounted in #app');
  assert.equal(t.find('.intro-title').textContent, "EMMY'S HUSTLE");
  assert.deepEqual(t.calls.start, [], 'GameScene must not start by itself');
  t.restore();
});

test('the real World is built once, from the existing textures (nothing is generated here)', () => {
  const t = setup();
  t.scene.create();
  assert.ok(t.scene.world, 'a World exists');
  assert.equal(t.worldScene.zones.length, 101, 'its 101 inert colliders, exactly as in the game');
  assert.ok(t.worldScene.images.some((i) => i.key === 'fountain'), 'the fountain is in the picture');
  assert.ok(t.worldScene.images.some((i) => i.key.startsWith('flower_')), 'and the flowers');
  const source = strip(SOURCE('src/scenes/IntroScene.js'));
  assert.doesNotMatch(source, /generateAllTextures|generateTexture|TextureFactory|\bbake\b/, 'no texture regeneration');
  assert.equal([...source.matchAll(/new World\(/g)].length, 1, 'one place builds the world');
  t.restore();
});

test('there is no player, coins, missions, HUD, joystick or gameplay input', () => {
  const t = setup();
  t.scene.create();
  for (const field of ['player', 'coins', 'missions', 'hud', 'joystick', 'inputController', 'settingsPanel']) {
    assert.equal(t.scene[field], undefined, field);
  }
  const html = t.html();
  for (const word of ['hud-money', 'joystick-zone', 'joystick-base', 'touch-controls', 'mission', 'coin']) assert.ok(!html.includes(word), word);
  const source = strip(SOURCE('src/scenes/IntroScene.js'));
  assert.doesNotMatch(source, /Player|Coins|MissionSystem|MissionUI|Hud\b|VirtualJoystick|InputController|GameState|gameState|SettingsPanel|keyboard|addKey|createCursorKeys/);
  assert.equal(t.fake.hud.children.length, 1, 'the page HUD is left exactly as it was');
  t.restore();
});

test('the game interface stays hidden while the intro is up', () => {
  const t = setup();
  t.scene.create();
  assert.equal(t.fake.document.body.classList.contains(BOOT_ACTIVE_CLASS), true);
  t.restore();
});

/* -------------------------------------------------------------- camera */

test('the camera is configured with the tested functions: bounds, zoom and the plaza focus', () => {
  const t = setup({ reduced: true });
  t.scene.create();
  const view = expectedView(0, { reduced: true });
  assert.deepEqual(t.calls.bounds, [[0, 0, WORLD.width, WORLD.height]]);
  assert.equal(t.calls.zoom.at(-1), view.zoom);
  assert.deepEqual(t.calls.center.at(-1), [view.centerX, view.centerY]);
  assert.equal(INTRO_FOCUS.x, PLAZA.x + PLAZA.w / 2);
  assert.equal(INTRO_FOCUS.y, PLAZA.y + PLAZA.h / 2 + INTRO_FOCUS_OFFSET_Y);
  assert.ok(INTRO_FOCUS.x > PLAZA.x && INTRO_FOCUS.x < PLAZA.x + PLAZA.w && INTRO_FOCUS.y > PLAZA.y && INTRO_FOCUS.y < PLAZA.y + PLAZA.h, 'the focus is inside the plaza');
  assert.ok(INTRO_FOCUS_OFFSET_Y >= 0 && INTRO_FOCUS_OFFSET_Y <= 120, 'only a small shift from the plaza centre');
  assert.ok(Math.abs(view.centerX - INTRO_FOCUS.x) < 1e-9 && Math.abs(view.centerY - INTRO_FOCUS.y) < 1e-9, 'a phone view is centred on the plaza focus');
  t.restore();
});

test('the camera drifts slowly with time, stays near the plaza and inside the world', () => {
  const t = setup();
  t.scene.create();
  let time = 0;
  for (let i = 0; i < 3000; i++) { // about 50 seconds of 60 fps frames
    time += 16.7;
    t.scene.update(time, 16.7);
    const [x, y] = t.calls.center.at(-1);
    assert.ok(Math.abs(x - INTRO_FOCUS.x) <= INTRO_CAMERA.driftAmplitudeX + 1e-6);
    assert.ok(Math.abs(y - INTRO_FOCUS.y) <= INTRO_CAMERA.driftAmplitudeY + 1e-6);
    const zoom = t.calls.zoom.at(-1);
    assert.ok(x - 393 / zoom / 2 >= -1e-6 && x + 393 / zoom / 2 <= WORLD.width + 1e-6);
    assert.ok(y - 800 / zoom / 2 >= -1e-6 && y + 800 / zoom / 2 <= WORLD.height + 1e-6);
  }
  const view = expectedView(t.scene.elapsedMs);
  assert.deepEqual(t.calls.center.at(-1), [view.centerX, view.centerY]);
  assert.notDeepEqual(t.calls.center.at(-1), t.calls.center[0], 'it really moved');
  t.restore();
});

test('the water drift runs each frame, and the world is updated with the scene clock', () => {
  const t = setup();
  t.scene.create();
  const seen = [];
  t.scene.world.update = (time, delta) => seen.push([time, delta]);
  t.scene.update(1000, 16);
  t.scene.update(1016, 16);
  assert.deepEqual(seen, [[1000, 16], [1016, 16]]);
  t.restore();
});

test('reduced motion: a still camera and a still world', () => {
  const t = setup({ reduced: true });
  t.scene.create();
  assert.equal(t.scene.reducedMotion, true);
  const first = t.calls.center.at(-1);
  const frames = t.calls.center.length;
  let worldUpdates = 0;
  t.scene.world.update = () => { worldUpdates += 1; };
  for (let i = 1; i <= 600; i++) t.scene.update(i * 16, 16);
  assert.equal(t.calls.center.length, frames, 'the camera is never moved again');
  assert.deepEqual(t.calls.center.at(-1), first);
  assert.equal(worldUpdates, 0);
  assert.equal(t.find('#intro-screen').dataset.motion, 'reduced');
  t.restore();
});

test('resizing re-fits the zoom and keeps the focus; the listener is removed at shutdown', () => {
  const t = setup();
  t.scene.create();
  assert.equal(t.scaleListeners.get('resize').length, 1);
  t.resize(1280, 720);
  const view = expectedView(0, { width: 1280, height: 720 });
  assert.equal(t.calls.zoom.at(-1), view.zoom);
  assert.deepEqual(t.calls.center.at(-1), [view.centerX, view.centerY]);
  t.shutdown();
  assert.equal(t.scaleListeners.get('resize').length, 0);
  t.restore();
});

/* --------------------------------------------------------------- mascot */

test('Emmy comes from the existing sprite sheet; the drawn placeholder is the fallback', () => {
  let t = setup();
  t.scene.create();
  assert.equal(t.drawn[0][0].key, CHARACTER.sheetKey, 'the sheet is used when it loaded');
  t.restore();

  t = setup({ textures: ['grass', 'emmy_idle'] });
  t.scene.create();
  assert.equal(t.drawn[0][0].key, 'emmy_idle', 'the placeholder when it did not');
  t.restore();

  t = setup({ textures: ['grass'] });
  assert.doesNotThrow(() => t.scene.create());
  assert.equal(t.drawn.length, 0);
  assert.ok(t.find('#intro-screen'), 'the title screen still works without any mascot');
  t.restore();
});

/* ------------------------------------------------------- Play and exit */

test('Play starts GameScene exactly once, after the game interface is revealed', () => {
  const t = setup();
  t.scene.create();
  const play = t.find('.intro-play');
  play.click();
  assert.deepEqual(t.calls.start, [NEXT_SCENE]);
  assert.equal(NEXT_SCENE, 'GameScene');
  assert.deepEqual(t.calls.startedWhileUiHidden, [false], 'the HUD was un-hidden before the scene started');
  assert.equal(t.fake.document.body.classList.contains(BOOT_ACTIVE_CLASS), false);
  t.restore();
});

test('duplicate Play activations cannot start the game twice (taps, programmatic, direct)', () => {
  const t = setup();
  t.scene.create();
  const play = t.find('.intro-play');
  play.click();
  play.click();
  play.click();
  assert.equal(t.scene.screen.play(), false);
  assert.equal(t.scene.startGame(), false);
  assert.deepEqual(t.calls.start, [NEXT_SCENE]);
  t.restore();
});

test('the overlay fades out after Play, and its settings panel is gone before the game builds its own', () => {
  const t = setup();
  t.scene.create();
  t.find('.settings-btn').click(); // settings open when Play is pressed
  t.find('.intro-play').click();
  assert.equal(t.find('.settings-btn'), null, 'no intro gear left behind');
  assert.equal(t.find('.settings-panel'), null, 'no intro panel left behind');
  assert.equal(t.fake.window.listenerCount('keydown'), 0);
  assert.ok(t.find('#intro-screen'), 'the overlay itself is still fading');
  const fade = t.timers.timeouts.at(-1);
  assert.ok(fade.ms >= FADE_MS && fade.ms <= 200);
  fade.fn();
  assert.equal(t.find('#intro-screen'), null);
  t.restore();
});

test('shutting down after Play does not cut the fade short, and nothing is left afterwards', () => {
  const t = setup();
  t.scene.create();
  t.find('.intro-play').click();
  t.shutdown();
  assert.ok(t.find('#intro-screen'), 'still fading');
  t.timers.timeouts.at(-1).fn();
  assert.equal(t.find('#intro-screen'), null);
  assert.ok(t.timers.intervals.every((i) => i.cleared), 'the breathing timer is stopped');
  t.restore();
});

test('reduced motion: the overlay disappears instantly on Play', () => {
  const t = setup({ reduced: true });
  t.scene.create();
  t.find('.intro-play').click();
  assert.equal(t.find('#intro-screen'), null);
  assert.deepEqual(t.calls.start, [NEXT_SCENE]);
  t.restore();
});

test('if the game cannot be started, the interface is hidden again and Play still works', () => {
  const t = setup();
  const errors = [];
  const original = console.error;
  console.error = (...a) => errors.push(a);
  let fail = true;
  const realStart = t.scene.scene.start;
  t.scene.scene.start = (key) => { if (fail) throw new Error('cannot start'); realStart(key); };
  t.scene.create();
  t.find('.intro-play').click();
  assert.equal(t.fake.document.body.classList.contains(BOOT_ACTIVE_CLASS), true, 'game interface hidden again');
  assert.ok(t.find('#intro-screen') && t.find('.settings-btn'), 'the title screen is intact');
  assert.equal(t.scene.leaving, false);
  fail = false;
  t.find('.intro-play').click();
  console.error = original;
  assert.deepEqual(t.calls.start, [NEXT_SCENE]);
  assert.equal(errors.length, 1);
  t.restore();
});

/* ------------------------------------------------------------- Settings */

test('Settings opens from the title screen without starting the game', () => {
  const t = setup();
  t.scene.create();
  const panel = t.find('.settings-panel');
  assert.ok(panel && panel.hidden === true);
  t.find('.settings-btn').click();
  assert.equal(panel.hidden, false);
  assert.deepEqual(t.calls.start, []);
  assert.equal(t.fake.document.body.classList.contains(BOOT_ACTIVE_CLASS), true, 'the game HUD is still hidden');
  t.find('.settings-btn').click();
  assert.equal(panel.hidden, true);
  assert.deepEqual(t.calls.start, []);
  t.restore();
});

test('shutting down while settings are open removes the panel, its listeners and the overlay', () => {
  const t = setup();
  const keysBefore = t.fake.window.listenerCount('keydown');
  t.scene.create();
  t.find('.settings-btn').click();
  assert.equal(t.fake.window.listenerCount('keydown'), keysBefore + 1);
  t.shutdown();
  assert.equal(t.find('#intro-screen'), null);
  assert.equal(t.find('.settings-btn'), null);
  assert.equal(t.fake.window.listenerCount('keydown'), keysBefore);
  assert.equal(t.docListeners.get('pointerdown').size, 0);
  assert.equal(t.scene.screen, null);
  assert.equal(t.scene.world, null);
  assert.ok(t.timers.intervals.every((i) => i.cleared));
  assert.deepEqual(t.calls.start, [], 'leaving without Play never starts the game');
  t.restore();
});

/* ---------------------------------------------------------- save notice */

test('the save notice prepared by BootScene is shown; no notice means no line', () => {
  let t = setup({ notice: describeSaveStatus(null) });
  t.scene.create();
  assert.equal(t.find('.intro-notice').hidden, false);
  assert.equal(t.find('.intro-notice').textContent, SAVE_NOTICE_TEXT.unavailable ?? t.find('.intro-notice').textContent);
  t.restore();

  for (const notice of [undefined, null]) {
    t = setup({ notice });
    t.scene.create();
    assert.equal(t.find('.intro-notice').hidden, true);
    t.restore();
  }
});

test('the registry key matches the one BootScene writes', () => {
  assert.equal(SAVE_NOTICE_KEY, 'startupSaveNotice');
  assert.match(SOURCE('src/scenes/BootScene.js'), /const SAVE_NOTICE_KEY = 'startupSaveNotice'/);
});

/* ------------------------------------------------------------- fallbacks */

test('if the overlay cannot be mounted, the game starts once and no world is built', () => {
  const t = setup({ withApp: false });
  const warnings = [];
  const original = console.warn;
  console.warn = (...a) => warnings.push(a);
  assert.doesNotThrow(() => t.scene.create());
  console.warn = original;
  assert.deepEqual(t.calls.start, [NEXT_SCENE]);
  assert.equal(t.scene.world, null);
  assert.equal(t.worldScene.zones.length, 0, 'nothing was built for a scene that is about to be left');
  assert.equal(warnings.length, 1);
  assert.equal(t.scene.startGame(), false, 'and it cannot start twice');
  assert.doesNotThrow(() => t.shutdown());
  assert.deepEqual(t.calls.start, [NEXT_SCENE]);
  t.restore();
});

test('if the world textures are missing, the title screen still works over the plain background', () => {
  const t = setup({ textures: [] });
  const original = console.warn;
  console.warn = () => {};
  assert.doesNotThrow(() => t.scene.create());
  console.warn = original;
  assert.equal(t.scene.world, null);
  assert.equal(t.worldScene.zones.length, 0);
  assert.ok(t.find('#intro-screen'));
  t.find('.intro-play').click();
  assert.deepEqual(t.calls.start, [NEXT_SCENE]);
  t.restore();
});

test('if building the world fails, the title screen still works', () => {
  const t = setup();
  t.scene.add = { ...t.scene.add, tileSprite: () => { throw new Error('boom'); } };
  const original = console.error;
  console.error = () => {};
  assert.doesNotThrow(() => t.scene.create());
  console.error = original;
  assert.equal(t.scene.world, null);
  assert.ok(t.find('#intro-screen'));
  assert.equal(t.calls.zoom.length > 0, true, 'the camera is still set up');
  assert.doesNotThrow(() => t.scene.update(16, 16));
  t.find('.intro-play').click();
  assert.deepEqual(t.calls.start, [NEXT_SCENE]);
  t.restore();
});

/* --------------------------------------------- no saves, no missions, no money */

test('a whole visit never touches money, progress, missions or any storage', () => {
  const t = setup({ notice: describeSaveStatus(null) });
  const events = [];
  const handlers = ['money-changed', 'progress-changed', 'message', 'message-clear'].map((name) => { const fn = () => events.push(name); gameState.on(name, fn); return [name, fn]; });
  const before = JSON.stringify(gameState.snapshotProgress());
  const manager = getSaveManager();

  t.scene.create();
  for (let i = 1; i <= 120; i++) t.scene.update(i * 16, 16);
  t.resize(1280, 720);
  t.find('.settings-btn').click();
  t.find('.settings-btn').click();
  t.find('.intro-play').click();
  t.timers.timeouts.forEach((x) => !x.cleared && x.fn());
  t.shutdown();

  handlers.forEach(([name, fn]) => gameState.off(name, fn));
  assert.deepEqual(events, []);
  assert.equal(JSON.stringify(gameState.snapshotProgress()), before);
  assert.equal(getSaveManager(), manager, 'no save manager started');
  assert.deepEqual(t.stored, [], 'nothing was written to storage');
  t.restore();
});

test('the source has no save, mission or game-state code, and never reads the development flag', () => {
  const source = strip(SOURCE('src/scenes/IntroScene.js'));
  assert.doesNotMatch(source, /\b(startSaveSystem|getSaveManager|SaveManager|hydrate|snapshotProgress|markDirty|flush|setItem|removeItem|localStorage)\b/);
  assert.doesNotMatch(source, /isSkipIntroEnabled|devFlags|startup\/loadProgress|LoadTracker/);
});
