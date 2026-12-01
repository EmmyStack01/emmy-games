// src/ui/IntroScreen.js: the title-screen overlay (title, mascot, Play, Settings, save notice, clean-up).
// Runs on the shared fake DOM, with the REAL SettingsPanel, so settings behaviour is the game's own.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installFakeDom } from './support/fakeDom.js';
import { createIntroScreen, idleFrameRects } from '../src/ui/IntroScreen.js';
import { BOOT_TEXT, SAVE_NOTICE_TEXT } from '../src/startup/startupText.js';
import { describeSaveStatus, SAVE_NOTICE } from '../src/startup/saveNotice.js';
import { CHARACTER } from '../src/config.js';
import { FADE_MS } from '../src/ui/BootScreen.js';
import gameState from '../src/state/GameState.js';
import { getSaveManager } from '../src/state/saveSystem.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ------------------------------------------------------------- harness */

function harness({ reduced = false, finePointer = true, size = { width: 393, height: 800 } } = {}) {
  const fake = installFakeDom();
  // SettingsPanel listens on `document` too; the shared fake only has window listeners.
  const docListeners = new Map();
  fake.document.addEventListener = (type, fn) => (docListeners.get(type) ?? docListeners.set(type, new Set()).get(type)).add(fn);
  fake.document.removeEventListener = (type, fn) => docListeners.get(type)?.delete(fn);

  // Everything the real code writes to storage, with its key.
  const stored = [];
  fake.window.localStorage = {
    getItem: () => null,
    setItem: (key, value) => stored.push([key, value]),
    removeItem: (key) => stored.push([key, null]),
  };

  const drawn = [];
  const timers = { intervals: [], timeouts: [] };
  const resizeHandlers = new Set();
  const win = {
    innerWidth: size.width,
    innerHeight: size.height,
    devicePixelRatio: 2,
    matchMedia: (query) => ({ matches: /reduced-motion/.test(query) ? reduced : /any-pointer: fine/.test(query) ? finePointer : false }),
    addEventListener: (type, fn) => type === 'resize' && resizeHandlers.add(fn),
    removeEventListener: (type, fn) => type === 'resize' && resizeHandlers.delete(fn),
    setInterval: (fn, ms) => (timers.intervals.push({ fn, ms, cleared: false }), timers.intervals.length),
    clearInterval: (id) => { timers.intervals[id - 1].cleared = true; },
    setTimeout: (fn, ms) => (timers.timeouts.push({ fn, ms, cleared: false }), timers.timeouts.length),
    clearTimeout: (id) => { timers.timeouts[id - 1].cleared = true; },
  };
  const doc = {
    getElementById: (id) => fake.document.getElementById(id),
    createElement: (tag) => {
      const el = fake.document.createElement(tag);
      el.getBoundingClientRect = () => ({ width: 300, height: 300 });
      if (tag === 'canvas') el.getContext = () => ({ clearRect() {}, drawImage: (...a) => drawn.push(a) });
      return el;
    },
  };
  const played = [];
  return { fake, doc, win, stored, drawn, timers, resizeHandlers, docListeners, played, host: fake.app, onPlay: () => played.push(1) };
}

function open(h, extra = {}) {
  return createIntroScreen({ onPlay: h.onPlay, host: h.host, doc: h.doc, win: h.win, ...extra });
}

const find = (root, selector) => root.querySelector(selector);

/* -------------------------------------------------------------- content */

test('shows the title, the mascot slot, Play, the settings host and the credit', () => {
  const h = harness();
  const screen = open(h);
  assert.equal(screen.active, true);
  assert.equal(find(screen.root, '.intro-title').textContent, "EMMY'S HUSTLE");
  assert.equal(find(screen.root, '.intro-play').textContent, 'Play');
  assert.equal(find(screen.root, '.intro-brand').textContent, 'A game by Emmy STACK01');
  assert.ok(find(screen.root, '.intro-mascot'));
  assert.ok(find(screen.root, '.intro-settings'));
  assert.equal(screen.root.getAttribute('aria-label'), "Emmy's Hustle");
  assert.ok(h.host.contains(screen.root), 'mounted inside the host');
  assert.equal(h.fake.document.getElementById('intro-screen'), screen.root);
  screen.destroy();
  h.fake.restore();
});

test('the brand line is the approved wording everywhere', () => {
  assert.equal(BOOT_TEXT.brandLine, 'A game by Emmy STACK01');
  const h = harness();
  const screen = open(h);
  assert.equal(find(screen.root, '.intro-brand').textContent, BOOT_TEXT.brandLine);
  screen.destroy();
  h.fake.restore();

  // the loading screen in index.html says the same thing, and the old wording is gone from the game
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.ok(html.includes(`<span>${BOOT_TEXT.brandLine}</span>`));
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  for (const file of [...walk(path.join(ROOT, 'src')), path.join(ROOT, 'index.html')].filter((f) => /\.(js|html|css)$/.test(f))) {
    assert.ok(!fs.readFileSync(file, 'utf8').includes('An Emmy STACK01 game'), `${path.relative(ROOT, file)} still has the old wording`);
  }
});

test('no gameplay interface is created: no HUD, money, joystick, missions or coins', () => {
  const h = harness();
  const screen = open(h);
  const html = JSON.stringify(h.host.children.map(function dump(n) { return { id: n.id, cls: n.className, kids: n.children.map(dump) }; }));
  for (const word of ['hud-money', 'joystick-zone', 'joystick-base', 'touch-controls', 'mission', 'coin']) assert.ok(!html.includes(word), word);
  assert.equal(h.fake.hud.children.length, 1, 'the HUD element is left exactly as it was (only its message line)');
  screen.destroy();
  h.fake.restore();
});

test('touch-only devices do not get an automatic focus ring on Play, but it stays focusable', () => {
  const h = harness({ finePointer: false });
  const screen = open(h);
  assert.notEqual(h.fake.document.activeElement, screen.playButton);
  screen.playButton.focus();
  assert.equal(h.fake.document.activeElement, screen.playButton, 'Tab/keyboard focus still works');
  screen.playButton.click();
  assert.equal(h.played.length, 1);
  screen.destroy();
  h.fake.restore();
});

test('the title screen starts with the Play button focused (keyboard players press Enter or Space)', () => {
  const h = harness();
  const screen = open(h);
  assert.equal(h.fake.document.activeElement, screen.playButton);
  screen.destroy();
  h.fake.restore();
});

test('records whether motion is reduced, for the stylesheet', () => {
  for (const reduced of [true, false]) {
    const h = harness({ reduced });
    const screen = open(h);
    assert.equal(screen.root.dataset.motion, reduced ? 'reduced' : 'full');
    screen.destroy();
    h.fake.restore();
  }
  const h = harness({ reduced: false });
  const forced = open(h, { reducedMotion: true });
  assert.equal(forced.root.dataset.motion, 'reduced'); // an explicit option wins
  forced.destroy();
  h.fake.restore();
});

/* ----------------------------------------------------------------- Play */

test('pressing Play calls onPlay exactly once', () => {
  const h = harness();
  const screen = open(h);
  screen.playButton.click();
  assert.equal(h.played.length, 1);
  assert.equal(screen.played, true);
  screen.destroy();
  h.fake.restore();
});

test('repeated taps, a programmatic press and a second click cannot start the game twice', () => {
  const h = harness();
  const screen = open(h);
  screen.playButton.click();
  screen.playButton.click();
  screen.playButton.click();
  assert.equal(screen.play(), false);
  assert.equal(h.played.length, 1);
  assert.equal(screen.playButton.disabled, true, 'the button is switched off as soon as it is used');
  screen.destroy();
  h.fake.restore();
});

test('a press from inside onPlay is ignored too', () => {
  const h = harness();
  let screen;
  screen = open(h, { onPlay: () => { h.played.push(1); screen.play(); } });
  screen.play();
  assert.equal(h.played.length, 1);
  screen.destroy();
  h.fake.restore();
});

test('if starting the game fails, the player is not locked out and can press Play again', () => {
  const h = harness();
  const errors = [];
  const original = console.error;
  console.error = (...a) => errors.push(a);
  let fail = true;
  const screen = open(h, { onPlay: () => { h.played.push(1); if (fail) throw new Error('boom'); } });
  screen.playButton.click();
  assert.equal(screen.playButton.disabled, false);
  assert.equal(screen.played, false);
  fail = false;
  screen.playButton.click();
  console.error = original;
  assert.equal(h.played.length, 2);
  assert.equal(screen.played, true);
  assert.equal(errors.length, 1);
  screen.destroy();
  h.fake.restore();
});

test('after destroy, Play does nothing', () => {
  const h = harness();
  const screen = open(h);
  screen.destroy();
  assert.equal(screen.play(), false);
  assert.equal(h.played.length, 0);
  h.fake.restore();
});

/* ------------------------------------------------------------- Settings */

test('Settings opens from the intro without starting the game', () => {
  const h = harness();
  const screen = open(h);
  const gear = find(screen.settingsHost, '.settings-btn');
  assert.ok(gear, 'the existing gear button is mounted in the intro');
  const panel = find(screen.root, '.settings-panel');
  assert.ok(panel && panel.hidden === true);

  gear.click();
  assert.equal(panel.hidden, false);
  assert.equal(gear.getAttribute('aria-expanded'), 'true');
  assert.equal(h.played.length, 0, 'opening settings must not start the game');
  assert.equal(screen.played, false);
  assert.ok(!screen.playButton.disabled, 'Play is still available');

  gear.click();
  assert.equal(panel.hidden, true);
  assert.equal(h.played.length, 0);
  screen.destroy();
  h.fake.restore();
});

test('Escape closes the settings panel and still does not start the game', () => {
  const h = harness();
  const screen = open(h);
  find(screen.settingsHost, '.settings-btn').click();
  h.fake.keydown({ key: 'Escape' });
  assert.equal(find(screen.root, '.settings-panel').hidden, true);
  assert.equal(h.played.length, 0);
  screen.destroy();
  h.fake.restore();
});

test('settings changed on the intro only write the settings key, never saved progress', () => {
  const h = harness();
  const screen = open(h);
  find(screen.settingsHost, '.settings-btn').click();
  const left = [...find(screen.root, '.settings-panel').children].flatMap(function all(n) { return [n, ...n.children.flatMap(all)]; }).find((n) => n.dataset?.side === 'left');
  const right = [...find(screen.root, '.settings-panel').children].flatMap(function all(n) { return [n, ...n.children.flatMap(all)]; }).find((n) => n.dataset?.side === 'right');
  (left.getAttribute('aria-pressed') === 'true' ? right : left).click();
  assert.ok(h.stored.length >= 1, 'the preference was saved');
  assert.deepEqual([...new Set(h.stored.map(([key]) => key))], ['emmys-hustle:settings:v1']);
  assert.equal(h.played.length, 0);
  screen.destroy();
  h.fake.restore();
});

test('the settings panel is removed with the intro, leaving no listeners or leftovers (the game builds its own next)', () => {
  const h = harness();
  const before = { keys: h.fake.window.listenerCount('keydown') };
  const screen = open(h);
  assert.equal(h.fake.window.listenerCount('keydown'), before.keys + 1);
  assert.equal(h.docListeners.get('pointerdown').size, 1);
  screen.destroy();
  assert.equal(h.fake.window.listenerCount('keydown'), before.keys);
  assert.equal(h.docListeners.get('pointerdown').size, 0);
  assert.equal(find(h.host, '.settings-btn'), null);
  assert.equal(find(h.host, '.settings-panel'), null);
  assert.equal(h.fake.document.getElementById('settings-panel'), null, 'no duplicate #settings-panel can reach the game');
  h.fake.restore();
});

test('if the settings panel cannot start, the title screen still works', () => {
  const h = harness();
  const original = console.error;
  console.error = () => {};
  const screen = open(h, { createSettingsPanel: () => { throw new Error('no settings'); } });
  console.error = original;
  assert.equal(screen.active, true);
  screen.playButton.click();
  assert.equal(h.played.length, 1);
  assert.doesNotThrow(() => screen.destroy());
  h.fake.restore();
});

test('the panel is mounted with the intro as its host (the existing SettingsPanel is reused)', () => {
  const h = harness();
  const calls = [];
  const screen = open(h, { createSettingsPanel: (opts) => { calls.push(opts); return { destroy() { calls.push('destroyed'); } }; } });
  assert.equal(calls[0].buttonHost, screen.settingsHost);
  assert.equal(calls[0].panelHost, screen.root);
  screen.destroy();
  assert.deepEqual(calls.slice(1), ['destroyed']);
  h.fake.restore();
});

/* --------------------------------------------------------------- notice */

test('no notice is shown when there is nothing to say', () => {
  const h = harness();
  const screen = open(h);
  const line = find(screen.root, '.intro-notice');
  assert.equal(line.hidden, true);
  assert.equal(line.textContent, '');
  screen.destroy();
  h.fake.restore();
});

test('a healthy or brand-new save produces no notice on screen', () => {
  const h = harness();
  const healthy = describeSaveStatus({ source: 'main', readOnly: false, preserved: [] });
  const fresh = describeSaveStatus({ source: 'new', readOnly: false, preserved: [] });
  const screen = open(h, { notice: healthy });
  assert.equal(find(screen.root, '.intro-notice').hidden, true);
  screen.setNotice(fresh);
  assert.equal(find(screen.root, '.intro-notice').hidden, true);
  screen.destroy();
  h.fake.restore();
});

test('every save notice renders its plain-language text, with the right tone', () => {
  const cases = [
    [{ readOnly: true, readOnlyReason: 'no-storage' }, SAVE_NOTICE.UNAVAILABLE, 'warning'],
    [{ readOnly: true, readOnlyReason: 'newer-version' }, SAVE_NOTICE.PAUSED, 'warning'],
    [{ source: 'backup', readOnly: false }, SAVE_NOTICE.RESTORED, 'info'],
    [{ source: 'new', readOnly: false, preserved: ['x'] }, SAVE_NOTICE.FRESH, 'warning'],
  ];
  for (const [status, kind, tone] of cases) {
    const h = harness();
    const screen = open(h, { notice: describeSaveStatus(status) });
    const line = find(screen.root, '.intro-notice');
    assert.equal(line.hidden, false, kind);
    assert.equal(line.textContent, SAVE_NOTICE_TEXT[kind]);
    assert.equal(line.dataset.tone, tone);
    assert.equal(line.getAttribute('role'), 'status');
    assert.doesNotMatch(line.textContent, /storage|error|json|schema|corrupt|exception/i);
    screen.destroy();
    h.fake.restore();
  }
});

test('a missing save system (null status) shows the "saving unavailable" notice', () => {
  const h = harness();
  const screen = open(h, { notice: describeSaveStatus(null) });
  assert.equal(find(screen.root, '.intro-notice').textContent, SAVE_NOTICE_TEXT[SAVE_NOTICE.UNAVAILABLE]);
  screen.destroy();
  h.fake.restore();
});

test('the notice can be updated and cleared; empty or malformed notices show nothing', () => {
  const h = harness();
  const screen = open(h, { notice: describeSaveStatus(null) });
  const line = find(screen.root, '.intro-notice');
  screen.setNotice(null);
  assert.equal(line.hidden, true);
  assert.equal(line.textContent, '');
  for (const bad of [undefined, {}, { text: '' }, { text: '   ' }, { text: 5 }, 'text']) {
    screen.setNotice(describeSaveStatus(null));
    screen.setNotice(bad);
    assert.equal(line.hidden, true, JSON.stringify(bad));
  }
  screen.destroy();
  h.fake.restore();
});

test('the notice never blocks Play', () => {
  const h = harness();
  const screen = open(h, { notice: describeSaveStatus(null) });
  screen.playButton.click();
  assert.equal(h.played.length, 1);
  screen.destroy();
  h.fake.restore();
});

/* --------------------------------------------------------------- mascot */

test('the mascot draws the sheet\'s standing front frame, then breathes between its two idle frames', () => {
  const h = harness();
  const screen = open(h);
  const image = {};
  assert.equal(screen.showMascot(image), true);
  const size = CHARACTER.frameSize;
  const y = CHARACTER.rowOfView.front * size;
  assert.deepEqual(h.drawn[0], [image, 0, y, size, size, 0, 0, size, size]);
  assert.equal(h.timers.intervals.length, 1);
  assert.equal(h.timers.intervals[0].ms, 1000 / CHARACTER.animations.idle.fps);
  h.timers.intervals[0].fn();
  assert.deepEqual(h.drawn[1], [image, size, y, size, size, 0, 0, size, size]);
  h.timers.intervals[0].fn();
  assert.deepEqual(h.drawn[2], h.drawn[0]);
  assert.ok(find(screen.root, '.intro-mascot').classList.contains('is-visible'));
  screen.destroy();
  assert.equal(h.timers.intervals[0].cleared, true, 'the breathing timer is stopped');
  h.fake.restore();
});

test('reduced motion: the mascot is one still frame, with no timer', () => {
  const h = harness({ reduced: true });
  const screen = open(h);
  assert.equal(screen.showMascot({}), true);
  assert.equal(h.drawn.length, 1);
  assert.equal(h.timers.intervals.length, 0);
  screen.destroy();
  h.fake.restore();
});

test('the drawn placeholder is fitted into the frame, not stretched', () => {
  const h = harness();
  const screen = open(h);
  const placeholder = { width: 64, height: 96 };
  assert.equal(screen.showMascot(placeholder, { sheet: false }), true);
  const [, dx, dy, dw, dh] = h.drawn[0];
  assert.ok(Math.abs(dw / dh - 64 / 96) < 1e-9, 'same shape as the picture');
  assert.ok(dw <= CHARACTER.frameSize && dh <= CHARACTER.frameSize);
  assert.equal(Math.round(dy + dh), CHARACTER.frameSize, 'standing on the bottom of the frame');
  assert.ok(Math.abs(dx - (CHARACTER.frameSize - dw) / 2) < 1e-9, 'centred');
  assert.equal(h.timers.intervals.length, 0);
  screen.destroy();
  h.fake.restore();
});

test('no picture, or a broken canvas, never breaks the intro', () => {
  const h = harness();
  const screen = open(h);
  assert.equal(screen.showMascot(null), false);
  assert.equal(screen.showMascot(undefined), false);
  h.doc.createElement = h.doc.createElement; // (unchanged)
  find(screen.root, '.intro-mascot').getContext = () => { throw new Error('no canvas'); };
  assert.equal(screen.showMascot({}), false);
  screen.playButton.click();
  assert.equal(h.played.length, 1);
  screen.destroy();
  h.fake.restore();
});

test('the idle frames come from the sheet layout (front row, the idle columns)', () => {
  const rects = idleFrameRects();
  assert.equal(rects.length, CHARACTER.animations.idle.frames.length);
  rects.forEach((r, i) => {
    assert.equal(r.size, CHARACTER.frameSize);
    assert.equal(r.x, CHARACTER.animations.idle.frames[i] * CHARACTER.frameSize);
    assert.equal(r.y, CHARACTER.rowOfView.front * CHARACTER.frameSize);
  });
});

test('the mascot is sized to its slot, and the layout follows the screen shape on resize', () => {
  const h = harness({ size: { width: 393, height: 800 } });
  const screen = open(h);
  assert.equal(screen.root.dataset.arrangement, 'stacked');
  screen.showMascot({});
  const canvas = find(screen.root, '.intro-mascot');
  assert.match(canvas.style.width, /^\d+px$/);
  assert.equal(canvas.style.width, canvas.style.height, 'never distorted');
  assert.ok(parseInt(canvas.style.width, 10) <= 128 * 3 / 2 + 1, 'not enlarged past the artwork\'s crisp size');

  h.win.innerWidth = 800;
  h.win.innerHeight = 360;
  assert.equal(h.resizeHandlers.size, 1);
  [...h.resizeHandlers][0]();
  assert.equal(screen.root.dataset.arrangement, 'side');
  screen.destroy();
  assert.equal(h.resizeHandlers.size, 0, 'the resize listener is removed');
  h.fake.restore();
});

/* ------------------------------------------------------------- teardown */

test('dismiss: a short fade (200 ms or less), then everything is removed', () => {
  const h = harness();
  const screen = open(h);
  screen.showMascot({});
  screen.dismiss();
  assert.ok(screen.root.classList.contains('is-leaving'));
  assert.ok(h.host.contains(screen.root), 'still there during the fade');
  assert.ok(h.timers.timeouts[0].ms <= 200 && h.timers.timeouts[0].ms >= FADE_MS);
  h.timers.timeouts[0].fn();
  assert.equal(h.host.contains(screen.root), false);
  assert.equal(h.timers.intervals[0].cleared, true);
  assert.equal(h.fake.window.listenerCount('keydown'), 0);
  h.fake.restore();
});

test('dismiss with reduced motion is instant', () => {
  const h = harness({ reduced: true });
  const screen = open(h);
  screen.dismiss();
  assert.equal(h.host.contains(screen.root), false);
  assert.equal(h.timers.timeouts.length, 0);
  h.fake.restore();
});

test('destroy and dismiss are safe to repeat, in any order', () => {
  const h = harness();
  const screen = open(h);
  screen.dismiss();
  screen.dismiss();
  assert.equal(h.timers.timeouts.length, 1, 'only one fade timer');
  screen.destroy();
  assert.equal(h.timers.timeouts[0].cleared, true);
  assert.doesNotThrow(() => { screen.destroy(); screen.dismiss(); screen.setNotice(null); screen.layout(); });
  assert.equal(screen.showMascot({}), false);
  h.fake.restore();
});

test('without a place to mount, or without onPlay, the screen is inert (the scene can skip the intro)', () => {
  const h = harness();
  const noHost = createIntroScreen({ onPlay: () => {}, host: null, doc: h.doc, win: h.win });
  const noPlay = createIntroScreen({ host: h.host, doc: h.doc, win: h.win });
  for (const screen of [noHost, noPlay]) {
    assert.equal(screen.active, false);
    assert.equal(screen.play(), false);
    assert.doesNotThrow(() => { screen.setNotice({ text: 'x' }); screen.showMascot({}); screen.dismiss(); screen.destroy(); });
  }
  assert.equal(h.host.children.length, 1, 'nothing was added to the page (only the HUD that was already there)');
  h.fake.restore();
});

/* ------------------------------------------------- no saves, no missions */

test('a whole visit (settings, notice, mascot, Play, dismiss) never touches progress, saves or missions', () => {
  const h = harness();
  const events = [];
  const watched = ['money-changed', 'progress-changed', 'message', 'message-clear'];
  const handlers = watched.map((name) => { const fn = () => events.push(name); gameState.on(name, fn); return [name, fn]; });
  const before = JSON.stringify(gameState.snapshotProgress());
  const savesBefore = getSaveManager();

  const screen = open(h, { notice: describeSaveStatus(null) });
  screen.showMascot({});
  find(screen.settingsHost, '.settings-btn').click();
  find(screen.settingsHost, '.settings-btn').click();
  screen.playButton.click();
  screen.dismiss();
  h.timers.timeouts.forEach((t) => !t.cleared && t.fn());

  handlers.forEach(([name, fn]) => gameState.off(name, fn));
  assert.deepEqual(events, [], 'no money, progress or message events');
  assert.equal(JSON.stringify(gameState.snapshotProgress()), before);
  assert.equal(getSaveManager(), savesBefore, 'no save manager was started or replaced');
  assert.deepEqual(h.stored, [], 'nothing at all was written to storage');
  h.fake.restore();
});

test('the source never mentions saves, game state, missions, the world or other scenes', () => {
  const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
  for (const file of ['src/ui/IntroScreen.js', 'src/startup/introCamera.js']) {
    const source = strip(fs.readFileSync(path.join(ROOT, file), 'utf8'));
    assert.doesNotMatch(source, /\b(startSaveSystem|getSaveManager|SaveManager|hydrate|snapshotProgress|markDirty|flush|setItem|removeItem|localStorage)\b/, file);
    assert.doesNotMatch(source, /gameState|GameState|MissionSystem|MissionUI|MissionFlow|Coins|Player|VirtualJoystick|InputController|Hud\b/, file);
    assert.doesNotMatch(source, /\bscene\.start\b|GameScene|IntroScene|BootScene/, file);
  }
});

test('GameScene does not know the intro; BootScene names the scene by key only (no import)', () => {
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'src/scenes/GameScene.js'), 'utf8'), /IntroScene|IntroScreen|introCamera/);
  const boot = fs.readFileSync(path.join(ROOT, 'src/scenes/BootScene.js'), 'utf8');
  assert.doesNotMatch(boot, /import[^;]*(IntroScene|IntroScreen|introCamera)/);
});

test('dismiss releases the settings panel at once, before the fade (the game builds its own next)', () => {
  const h = harness();
  const screen = open(h);
  assert.ok(find(h.host, '.settings-btn'));
  screen.dismiss();
  assert.equal(find(h.host, '.settings-btn'), null, 'gear gone immediately');
  assert.equal(find(h.host, '.settings-panel'), null, 'panel gone immediately');
  assert.equal(h.fake.window.listenerCount('keydown'), 0);
  assert.ok(h.host.contains(screen.root), 'the overlay itself is still fading');
  h.timers.timeouts[0].fn();
  assert.equal(h.host.contains(screen.root), false);
  h.fake.restore();
});
