// Stage 4, Step 3: the AudioManager is attached to the real game by src/main.js.
//
// main.js cannot be imported in Node (it creates a real Phaser game at the top level), so, like the
// other tests that cover it, this file works in two clearly separate ways:
//
//   [source]  reads the text of main.js and the files around it and checks what they say.
//   [mock]    runs the shared AudioManager (and the exact attach block taken from main.js) against
//             tests/support/fakeSound.js, a stand-in for Phaser.
//
// Neither is real Phaser verification. The real thing is checked by the browser contract check in
// _browser-checks-optional/phaser-audio-contract/ and by running the game.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryStorage } from './support/memoryStorage.js';
import { makeFakeGame } from './support/fakeSound.js';
import settings from '../src/state/Settings.js';
import audio, { REASON } from '../src/audio/AudioManager.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');
const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
const MAIN = read('src/main.js');
const MAIN_CODE = strip(MAIN);

const walk = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
const quietLogs = (fn) => {
  const w = console.warn;
  console.warn = () => {};
  try {
    return fn();
  } finally {
    console.warn = w;
  }
};

// The attach block exactly as written in main.js: `try { audio.attach(game); } catch (error) { ... }`.
const ATTACH_BLOCK = /try \{\n\s*audio\.attach\(game\);\n\} catch \(error\) \{[\s\S]*?\n\}/.exec(MAIN)?.[0] ?? '';
const runAttachBlock = (audioLike, game, consoleLike) => new Function('audio', 'game', 'console', ATTACH_BLOCK)(audioLike, game, consoleLike);

// The shared manager is one object for the whole test file; leave it detached after every test.
const run = (fn) => {
  audio.detach();
  try {
    return fn();
  } finally {
    audio.detach();
  }
};

/* ======================================================= [source] main.js */

test('[source] main.js imports the shared AudioManager and attaches it exactly once, right after the game is created', () => {
  assert.match(MAIN_CODE, /import audio from '\.\/audio\/AudioManager\.js';/);
  assert.equal(MAIN_CODE.match(/audio\.attach\(/g).length, 1, 'one attach call');
  const created = MAIN_CODE.indexOf('const game = new Phaser.Game(config);');
  const attached = MAIN_CODE.indexOf('audio.attach(game);');
  const resize = MAIN_CODE.indexOf('function syncCanvasSize');
  assert.ok(created >= 0 && attached > created, 'attach comes after the game is created');
  assert.ok(attached < resize, 'attach comes before the resize set-up');
  assert.equal(MAIN_CODE.slice(created, attached).split('\n').filter((l) => l.trim() && !/^\s*(try \{|\}|const game)/.test(l)).length, 0, 'nothing between creation and attach');
});

test('[source] the attach is wrapped so a failure is logged clearly and start-up carries on', () => {
  assert.ok(ATTACH_BLOCK, 'the try/catch block exists in the expected form');
  assert.match(ATTACH_BLOCK, /console\.error\('\[Audio\] Could not attach/);
  assert.doesNotMatch(ATTACH_BLOCK, /throw /);
});

test('[source] there is still exactly one real game, no second audio manager, and Phaser\'s audio defaults are untouched', () => {
  assert.equal(MAIN_CODE.match(/new Phaser\.Game\(/g).length, 1);
  assert.doesNotMatch(MAIN_CODE, /new AudioManager/);
  assert.doesNotMatch(MAIN_CODE, /^\s*audio\s*:/m, 'no `audio:` option in the game config');
  assert.doesNotMatch(MAIN_CODE, /pauseOnBlur|AudioContext|webkitAudioContext|\.resume\(|\.suspend\(|unlock/i);
  assert.match(MAIN_CODE, /scene:\s*\[BootScene,\s*IntroScene,\s*GameScene\]/);
});

test('[source] main.js adds no browser listeners for audio: only the three resize-related ones it always had', () => {
  const listeners = [...MAIN_CODE.matchAll(/addEventListener\('(\w+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual(listeners, ['orientationchange', 'resize', 'resize']);
  assert.doesNotMatch(MAIN_CODE, /pointerdown|touchstart|mousedown|keydown|click/);
});

test('[source] the debug reference exists once and only inside the development-only block', () => {
  assert.equal(MAIN_CODE.match(/__emmyAudio/g).length, 1);
  const start = MAIN_CODE.indexOf('if (import.meta.env.DEV) {');
  assert.ok(start >= 0, 'the DEV block exists');
  const end = MAIN_CODE.indexOf('}', start);
  const block = MAIN_CODE.slice(start, end);
  assert.match(block, /window\.__emmy = game;/);
  assert.match(block, /window\.__emmyAudio = audio;/);
  assert.equal(MAIN_CODE.slice(0, start).includes('__emmyAudio') || MAIN_CODE.slice(end).includes('__emmyAudio'), false, 'not outside the DEV block');
  assert.doesNotMatch(MAIN_CODE, /window\.__emmyAudio\s*=(?!\s*audio;)/);
});

test('[source] main.js keeps its Windows (CRLF) line endings', () => {
  const raw = fs.readFileSync(path.join(ROOT, 'src/main.js'), 'utf8');
  assert.equal((raw.match(/\r\n/g) ?? []).length, (raw.match(/\n/g) ?? []).length, 'every line ends CRLF');
  assert.doesNotMatch(raw.replace(/\r\n/g, ''), /\r/, 'no stray carriage returns');
});

/* ========================================== [source] isolation of the preview */

test('[source] only main.js imports the AudioManager (outside src/audio itself)', () => {
  const importers = walk(path.join(ROOT, 'src'))
    .filter((f) => f.endsWith('.js') && !f.includes(`${path.sep}audio${path.sep}`))
    .filter((f) => /audio\/AudioManager|audio\/cues|\.\/AudioManager/.test(fs.readFileSync(f, 'utf8')))
    .map((f) => path.relative(ROOT, f).split(path.sep).join('/'));
  assert.deepEqual(importers, ['src/main.js']);
});

test('[source] the mascot preview page and script know nothing about the audio layer, and its game has no audio', () => {
  const preview = read('src/art/mascot/preview.js');
  const page = read('mascot-preview.html');
  for (const [name, text] of [['preview.js', preview], ['mascot-preview.html', page]]) {
    assert.doesNotMatch(text, /AudioManager|audio\/cues|src\/audio|state\/Settings|main\.js/, name);
  }
  assert.match(page, /src="\/src\/art\/mascot\/preview\.js"/);
  assert.doesNotMatch(page, /src\/main\.js/);
  assert.equal(strip(preview).match(/new Phaser\.Game\(/g).length, 1);
  assert.match(strip(preview), /audio:\s*\{\s*noAudio:\s*true\s*\}/);
  assert.doesNotMatch(read('index.html'), /mascot-preview/);
});

/* ================================================================= [mock] */

test('[mock] the attach block taken from main.js attaches the shared manager to a real-shaped game, and plays nothing', () => {
  run(() => {
    const game = makeFakeGame({ locked: true });
    const logged = [];
    assert.doesNotThrow(() => runAttachBlock(audio, game, { error: (...a) => logged.push(a) }));
    assert.deepEqual(logged, []);
    assert.equal(audio.attached, true);
    assert.equal(audio.game, game);
    assert.equal(game.sound.listenerCount('unlocked'), 1);
    assert.equal(game.sound.methodCalls('add').length, 0, 'no sound was created');
    assert.equal(game.sound.sounds.length, 0);
    assert.deepEqual(game.sound.globalWrites, [], 'Phaser\'s own mute and volume were not touched');
  });
});

test('[mock] no duplicate attachment: the same game again changes nothing, and a different game is refused', () => {
  run(() => {
    const game = makeFakeGame();
    runAttachBlock(audio, game, console);
    const destroyListeners = game.events.listenerCount('destroy');
    runAttachBlock(audio, game, console);
    assert.equal(game.sound.listenerCount('unlocked'), 1);
    assert.equal(game.events.listenerCount('destroy'), destroyListeners);
    assert.equal(settings.listenerCount('audio-changed'), 1);

    const other = makeFakeGame();
    quietLogs(() => runAttachBlock(audio, other, console));
    assert.equal(audio.game, game, 'still attached to the first game');
    assert.equal(other.sound.listenerTotal, 0);
    assert.equal(other.events.listenerCount('destroy'), 1, 'only the fake sound manager\'s own subscription');
  });
});

test('[mock] destroying the game releases the manager, and a later valid game can attach', () => {
  run(() => {
    const game = makeFakeGame({ locked: false });
    runAttachBlock(audio, game, console);
    assert.doesNotThrow(() => game.runDestroy());
    assert.equal(audio.attached, false);
    assert.equal(audio.game, null);
    assert.equal(settings.listenerCount('audio-changed'), 0);
    assert.equal(game.events.listenerCount('destroy'), 0);
    assert.deepEqual(audio.playSfx('anything'), { ok: false, reason: REASON.DETACHED });

    const next = makeFakeGame({ locked: false });
    runAttachBlock(audio, next, console);
    assert.equal(audio.game, next);
    assert.equal(next.sound.listenerCount('unlocked'), 1);
  });
});

test('[mock] a game with no audio (the mascot preview\'s shape, or a device without audio) is refused quietly and never touched', () => {
  run(() => {
    const games = [makeFakeGame({ noAudio: true }), makeFakeGame({ deviceAudio: { webAudio: false, audioData: false } })];
    for (const game of games) {
      const logged = [];
      assert.doesNotThrow(() => runAttachBlock(audio, game, { error: (...a) => logged.push(a) }));
      assert.deepEqual(logged, [], 'not an error: the game simply has no audio');
      assert.equal(audio.attached, false);
      assert.equal(game.sound.calls.length, 0);
      assert.equal(game.sound.listenerTotal, 0);
      assert.equal(game.events.listenerCount('destroy'), 1);
    }
    assert.equal(settings.listenerCount('audio-changed'), 0);
  });
});

test('[mock] an attach that throws is logged as an error and does not stop start-up', () => {
  const boom = new Error('audio layer exploded');
  const logged = [];
  let reachedNext = false;
  assert.doesNotThrow(() => {
    runAttachBlock({ attach: () => { throw boom; } }, makeFakeGame(), { error: (...a) => logged.push(a) });
    reachedNext = true; // stands for the resize set-up that follows in main.js
  });
  assert.equal(reachedNext, true);
  assert.equal(logged.length, 1);
  assert.match(logged[0][0], /^\[Audio\]/);
  assert.equal(logged[0][1], boom);
});

test('[mock] attaching leaves the saved settings and their events exactly as they were', () => {
  run(() => {
    const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
    const previous = globalThis.window;
    const storage = new MemoryStorage({ 'emmys-hustle:settings:v1': JSON.stringify({ audioMuted: true, musicVolume: 0.3, sfxVolume: 0.6 }) });
    globalThis.window = { localStorage: storage };
    try {
      const before = JSON.stringify(settings.values);
      const emitted = [];
      const spy = (payload) => emitted.push(payload);
      settings.on('audio-changed', spy);
      const game = makeFakeGame();
      runAttachBlock(audio, game, console);
      game.runDestroy();
      settings.off('audio-changed', spy);
      assert.equal(JSON.stringify(settings.values), before, 'values unchanged');
      assert.deepEqual(emitted, [], 'no audio-changed event');
      assert.equal(storage.calls.length, 0, 'storage was neither read nor written');
      assert.equal(settings.listenerCount('audio-changed'), 0);
    } finally {
      if (hadWindow) globalThis.window = previous;
      else delete globalThis.window;
    }
  });
});

test('[mock] after attaching, the existing audio setters still reach the manager (the settings contract is unchanged)', () => {
  run(() => {
    const game = makeFakeGame();
    runAttachBlock(audio, game, console);
    const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
    const previous = globalThis.window;
    globalThis.window = { localStorage: new MemoryStorage({}) };
    const originalValues = { ...settings.values };
    try {
      settings.setMusicVolume(0.1);
      assert.equal(audio.status.musicVolume, 0.1);
      settings.setAudioMuted(true);
      assert.equal(audio.status.muted, true);
    } finally {
      Object.assign(settings.values, originalValues);
      if (hadWindow) globalThis.window = previous;
      else delete globalThis.window;
    }
  });
});
