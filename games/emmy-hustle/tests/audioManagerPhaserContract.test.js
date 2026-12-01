// MOCK-BASED. These tests run the AudioManager against tests/support/fakeSound.js, a stand-in for
// Phaser. They are NOT real Phaser verification.
//
// What they add over audioManager.test.js: the stand-in copies the lifecycle rules shown in the real
// Phaser 3.90.0 source excerpts (phaser-audiomanager-compat-findings.txt), including the order of the
// 'stop' / 'complete' / 'destroy' / 'unlocked' events, the missing-key throw, destroyed sounds that
// throw when touched, and the order in which a game destroys its sound manager. Each test names the
// Phaser method whose behaviour it relies on. Whether the stand-in matches the real library is
// checked only by the browser contract check (_browser-checks-optional/phaser-audio-contract/).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryStorage } from './support/memoryStorage.js';
import { makeFakeGame, FakeSound } from './support/fakeSound.js';
import { Settings } from '../src/state/Settings.js';
import { AudioManager, REASON } from '../src/audio/AudioManager.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
const flush = () => new Promise((resolve) => setImmediate(resolve)); // lets the manager's deferred clean-up run

const CUES_FOR_TESTS = {
  tap: { channel: 'sfx', key: 'tap-key' },
  coin: { channel: 'sfx', key: 'coin-key', volume: 0.5, maxConcurrent: 3 },
  title: { channel: 'music', key: 'title-key', volume: 0.5 },
  plaza: { channel: 'music', key: 'plaza-key' },
};

function setup({ locked = true, cacheHas, noAttach = false, game: given } = {}) {
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const previous = globalThis.window;
  globalThis.window = { localStorage: new MemoryStorage({}) };
  const prefs = new Settings();
  const manager = new AudioManager({ settings: prefs, cues: CUES_FOR_TESTS, now: () => 1000 });
  const game = given ?? makeFakeGame({ locked, cacheHas });
  if (!noAttach) assert.equal(manager.attach(game), true);
  return {
    manager, prefs, game, sm: game.sound,
    restore: () => { manager.detach(); if (hadWindow) globalThis.window = previous; else delete globalThis.window; },
  };
}
const run = (options, fn) => { const t = setup(options); try { return fn(t); } finally { t.restore(); } };
const runAsync = async (options, fn) => { const t = setup(options); try { return await fn(t); } finally { t.restore(); } };
const quietLogs = (fn) => { const w = console.warn; console.warn = () => {}; try { return fn(); } finally { console.warn = w; } };
// Listeners on the game's event emitter that are not the fake sound manager's own destroy subscription.
const ourGameListeners = (game) => game.events.listenerCount('destroy') - 1;

/* ------------- WebAudioSound constructor / sound.add(key, config): missing keys */

test('[mock] the stand-in reproduces Phaser: add() throws for a key that is not in game.cache.audio', () => {
  const game = makeFakeGame({ locked: false, cacheHas: ['coin-key'] });
  assert.throws(() => game.sound.add('nope', {}), /Audio key "nope" not found in cache/); // WebAudioSound constructor
  assert.equal(game.sound.sounds.length, 0, 'nothing is added when the constructor throws (WebAudioSoundManager.add)');
});

test('a key missing from the audio cache is refused before Phaser is asked to add it (WebAudioSound constructor: cache.audio.get)', () => {
  run({ locked: false, cacheHas: ['coin-key'] }, (t) => {
    assert.deepEqual(t.manager.playSfx('tap'), { ok: false, reason: REASON.MISSING_ASSET });
    assert.deepEqual(t.manager.playMusic('title'), { ok: false, reason: REASON.MISSING_ASSET });
    assert.equal(t.sm.methodCalls('add').length, 0, 'add() was never called for a missing key');
    assert.equal(t.manager.playSfx('coin').ok, true, 'a key that is in the cache plays');
  });
});

test('if the cache cannot be asked, the throw from add() is caught and leaves nothing behind', () => {
  run({ locked: false }, (t) => {
    t.game.cache = { audio: { get: (key) => (key === 'coin-key' ? {} : undefined) } };
    t.sm.game = t.game;
    const calls = t.sm.methodCalls('add').length;
    delete t.game.cache.audio.get; // the pre-check now has nothing to ask
    t.game.cache.audio.get = undefined;
    // add() itself is what throws in this setup: give the stand-in a cache that says "missing".
    t.sm.game = { cache: { audio: { get: () => undefined } } };
    assert.deepEqual(t.manager.playSfx('tap'), { ok: false, reason: REASON.PLAY_FAILED });
    assert.equal(t.sm.methodCalls('add').length, calls + 1, 'add() was tried and threw');
    assert.equal(t.sm.sounds.length, 0);
    assert.equal(t.manager.status.sfxPlaying, 0);
    assert.equal(t.manager.playMusic('title').reason, REASON.PLAY_FAILED);
    assert.equal(t.manager.status.musicPlaying, null);
  });
});

test('the volume and loop go in with play() (BaseSound.play merges the config), music loops and effects do not', () => {
  run({ locked: false }, (t) => {
    t.manager.playSfx('coin');
    t.manager.playMusic('plaza');
    const [coin, plaza] = t.sm.sounds;
    assert.deepEqual(coin.playConfigs, [{ volume: 0.8 * 0.5, loop: false }]);
    assert.deepEqual(plaza.playConfigs, [{ volume: 0.7, loop: true }]);
    assert.equal(plaza.currentConfig.loop, true);
    assert.equal(coin.currentConfig.loop, false);
  });
});

/* ------------------- locked / unlocked lifecycle (BaseSoundManager.update, unlock) */

test('while locked nothing is added to Phaser at all: Phaser 3.90.0 has no locked-action queue to rely on', () => {
  run({ locked: true }, (t) => {
    t.manager.playSfx('tap');
    t.manager.playSfx('coin');
    t.manager.playMusic('title');
    assert.equal(t.sm.methodCalls('add').length, 0);
    assert.equal(t.manager.status.pendingMusic, true);
  });
});

test('"unlocked" arrives with locked already false: the waiting music starts once, effects asked for before are not replayed', () => {
  run({ locked: true }, (t) => {
    t.manager.playSfx('tap');
    t.manager.playMusic('title');
    let lockedAtEmit = null;
    t.sm.on('unlocked', () => { lockedAtEmit = t.sm.locked; });
    t.sm.unlock();
    assert.equal(lockedAtEmit, false, 'BaseSoundManager.update sets locked = false before it emits');
    assert.deepEqual(t.sm.sounds.map((s) => s.key), ['title-key'], 'only the music; the effect was dropped, not queued');
    t.sm.emit('unlocked', t.sm); // a stray repeat
    assert.equal(t.sm.sounds.length, 1);
  });
});

test('a context that was never locked never says "unlocked": music starts at once', () => {
  run({ locked: false }, (t) => {
    assert.equal(t.manager.playMusic('title').reason, REASON.PLAYING);
    assert.equal(t.sm.sounds.length, 1);
  });
});

test('a music request made before unlock is replaced by a later one: only the last request starts', () => {
  run({ locked: true }, (t) => {
    t.manager.playMusic('title');
    t.manager.playMusic('plaza');
    t.sm.unlock();
    assert.deepEqual(t.sm.sounds.map((s) => s.key), ['plaza-key']);
  });
});

test('an error inside the unlock handler never reaches Phaser (it runs inside the game step)', () => {
  run({ locked: true, cacheHas: ['title-key'] }, (t) => {
    t.manager.playMusic('title');
    t.game.cache.audio.get = () => { throw new Error('cache exploded'); };
    quietLogs(() => assert.doesNotThrow(() => t.sm.unlock()));
    assert.equal(t.sm.sounds.length, 0);
  });
});

/* --------------------------- natural completion, manual stop, external destroy */

test('natural completion: complete is the only event, the sound is destroyed once, no listener or reference is left', () => {
  run({ locked: false }, (t) => {
    t.manager.playSfx('tap');
    const sound = t.sm.sounds[0];
    const seen = [];
    for (const name of ['stop', 'destroy']) sound.on(name, () => seen.push(name));
    sound.finish(); // WebAudioSound.update: BaseSound.stop (silent), then 'complete'
    assert.deepEqual(seen, ['destroy'], 'no stop event on natural completion; our destroy is the only one');
    assert.equal(sound.destroyed, true);
    assert.equal(sound.listenerTotal, 0);
    assert.equal(t.manager.status.sfxPlaying, 0);
  });
});

test('natural completion of music frees the slot, and the same track can then be requested again', () => {
  run({ locked: false }, (t) => {
    t.manager.playMusic('title');
    t.sm.sounds[0].finish();
    assert.equal(t.manager.status.musicPlaying, null);
    assert.equal(t.manager.playMusic('title').reason, REASON.PLAYING);
    assert.equal(t.sm.sounds.length, 2);
  });
});

test('manual stop by our own code: stopped and destroyed at once, and our stop listener is not answered', () => {
  run({ locked: false }, (t) => {
    t.manager.playMusic('title');
    const sound = t.sm.sounds[0];
    t.manager.stopMusic();
    assert.equal(sound.stopped, true);
    assert.equal(sound.destroyed, true);
    assert.equal(sound.listenerTotal, 0);
    assert.equal(t.manager.status.musicPlaying, null);
    assert.equal(t.manager.status.requestedMusic, null);
  });
});

test('manual stop by someone else (stopAll): forgotten at once, then destroyed so it does not pile up in Phaser', async () => {
  await runAsync({ locked: false }, async (t) => {
    t.manager.playSfx('tap');
    t.manager.playMusic('title');
    const sounds = [...t.sm.sounds];
    t.sm.stopAll(); // BaseSoundManager.stopAll: stop() on each, no destroy
    assert.equal(t.manager.status.sfxPlaying, 0);
    assert.equal(t.manager.status.musicPlaying, null);
    assert.ok(sounds.every((s) => !s.destroyed), 'not destroyed inside the stop event');
    await flush();
    assert.ok(sounds.every((s) => s.destroyed && s.listenerTotal === 0));
  });
});

test('[mock] the stand-in reproduces the hazard: destroying a sound from inside its own stop event makes Phaser\'s destroy throw', () => {
  const game = makeFakeGame({ locked: false });
  const sound = game.sound.add('k', {});
  sound.play();
  sound.once('stop', () => sound.destroy()); // what a destroy-inside-stop handler would do
  assert.throws(() => sound.destroy(), TypeError, 'WebAudioSound.destroy: muteNode is already null');
});

test('external destroy of a PLAYING sound (removeByKey, removeAll): no error escapes, and it is forgotten', () => {
  run({ locked: false }, (t) => {
    t.manager.playSfx('tap');
    t.manager.playMusic('title');
    const [tap, title] = t.sm.sounds;
    assert.doesNotThrow(() => { tap.destroy(); title.destroy(); }); // emits stop, then destroy, inside Phaser
    assert.equal(t.manager.status.sfxPlaying, 0);
    assert.equal(t.manager.status.musicPlaying, null);
    assert.equal(tap.listenerTotal, 0);
    assert.equal(title.listenerTotal, 0);
  });
});

test('external destroy of a sound that is not playing is still noticed (the destroy event)', () => {
  run({ locked: false }, (t) => {
    t.manager.playSfx('tap');
    const sound = t.sm.sounds[0];
    sound.playing = false; // e.g. paused or already stopped: destroy then emits no stop
    sound.destroy();
    assert.equal(t.manager.status.sfxPlaying, 0);
  });
});

test('a stale sound (pendingRemove, no event seen) is never touched again: volumes skip it and it frees its cue slot', () => {
  run({ locked: false }, (t) => {
    t.manager.playSfx('tap');
    t.manager.playMusic('title');
    const [tap, title] = t.sm.sounds;
    tap.pendingRemove = true;
    title.pendingRemove = true;
    tap.destroyed = true; // volume setter now throws, as in Phaser (currentConfig is null)
    title.destroyed = true;
    assert.doesNotThrow(() => t.prefs.setMusicVolume(0.2));
    assert.equal(tap.volumeHistory.length, 0);
    assert.equal(title.volumeHistory.length, 0);
    assert.equal(t.manager.status.musicPlaying, null, 'the stale music reference is gone');
    assert.equal(t.manager.status.sfxPlaying, 0);
    assert.equal(t.manager.playMusic('title').reason, REASON.PLAYING, 'asking again plays a fresh copy, not "already current"');
  });
});

test('music replacement: the old track is stopped and destroyed, the new one starts, nothing is left listening', () => {
  run({ locked: false }, (t) => {
    t.manager.playMusic('title');
    const old = t.sm.sounds[0];
    assert.equal(t.manager.playMusic('plaza').reason, REASON.PLAYING);
    assert.equal(old.destroyed, true);
    assert.equal(old.listenerTotal, 0);
    assert.equal(t.sm.sounds.filter((s) => s.playing).length, 1);
    assert.equal(t.manager.status.musicPlaying, 'plaza');
  });
});

test('a sound that refuses to play (play() returns false) is released and not counted', () => {
  run({ locked: false }, (t) => {
    t.sm.failPlayFor.add('tap-key');
    assert.equal(t.manager.playSfx('tap').reason, REASON.PLAY_FAILED);
    assert.equal(t.sm.sounds[0].destroyed, true);
    assert.equal(t.manager.status.sfxPlaying, 0);
  });
});

/* -------------------------------------------- game and sound-manager destruction */

test('game destruction (Game.runDestroy): the manager lets go of everything and nothing throws', () => {
  run({ locked: false }, (t) => {
    t.manager.playMusic('title');
    t.manager.playSfx('tap');
    const sounds = [...t.sm.sounds];
    assert.doesNotThrow(() => t.game.runDestroy());
    // The sound manager (first in line on 'destroy') destroyed its sounds and nulled itself before we ran.
    assert.equal(t.sm.sounds, null);
    assert.ok(sounds.every((s) => s.destroyed && s.listenerTotal === 0));
    assert.equal(t.manager.attached, false);
    assert.equal(t.manager.game, null);
    assert.equal(t.prefs.listenerCount('audio-changed'), 0);
    assert.equal(t.game.events.listenerCount('destroy'), 0);
    assert.deepEqual(t.manager.playSfx('tap'), { ok: false, reason: REASON.DETACHED });
  });
});

test('after the game is destroyed the manager can attach to a new game', () => {
  run({ locked: false }, (t) => {
    t.game.runDestroy();
    const next = makeFakeGame({ locked: false });
    assert.equal(t.manager.attach(next), true);
    assert.equal(t.manager.playSfx('tap').ok, true);
    assert.equal(next.sound.sounds.length, 1);
  });
});

test('game destruction while music is still waiting for unlock forgets the request', () => {
  run({ locked: true }, (t) => {
    t.manager.playMusic('title');
    t.game.runDestroy();
    assert.equal(t.manager.status.pendingMusic, false);
    assert.equal(t.manager.status.requestedMusic, null);
  });
});

test('the game destroy handler works whichever of us runs first', () => {
  const game = makeFakeGame({ locked: false });
  game.events.removeAllListeners();
  const t = setup({ locked: false, game, noAttach: true });
  try {
    t.manager.attach(game); // we subscribe first; the fake sound manager is then added after us
    game.events.once('destroy', () => game.sound.destroy());
    t.manager.playMusic('title');
    assert.doesNotThrow(() => game.runDestroy());
    assert.equal(t.manager.attached, false);
  } finally {
    t.restore();
  }
});

test('a sound manager destroyed on its own (BaseSoundManager.destroy) is let go of at the next request', () => {
  run({ locked: false }, (t) => {
    t.manager.playMusic('title');
    t.sm.destroy(); // sounds and game become null; its listeners are removed
    assert.deepEqual(t.manager.playSfx('tap'), { ok: false, reason: REASON.DETACHED });
    assert.equal(t.manager.attached, false);
    assert.equal(t.prefs.listenerCount('audio-changed'), 0);
    assert.equal(ourGameListeners(t.game), 0, 'our game subscription is gone (the one left is the fake sound manager\'s own)');
    assert.equal(t.manager.attach(makeFakeGame({ locked: false })), true, 'and a new game can be attached');
  });
});

test('attaching to an already destroyed sound manager is refused', () => {
  run({ noAttach: true }, (t) => {
    const dead = makeFakeGame();
    dead.sound.destroy();
    assert.equal(t.manager.attach(dead), false);
    assert.equal(t.manager.attached, false);
  });
});

/* ------------------------------------ attach / detach idempotency, no-audio manager */

test('attach is idempotent and adds exactly one listener of each kind', () => {
  run({ noAttach: true }, (t) => {
    const base = t.game.events.listenerCount('destroy'); // the sound manager's own subscription
    for (let i = 0; i < 5; i++) assert.equal(t.manager.attach(t.game), true);
    assert.equal(t.sm.listenerCount('unlocked'), 1);
    assert.equal(t.prefs.listenerCount('audio-changed'), 1);
    assert.equal(t.game.events.listenerCount('destroy'), base + 1);
  });
});

test('detach removes the game, sound-manager and settings listeners, and is safe to repeat', () => {
  run({ noAttach: true }, (t) => {
    const base = t.game.events.listenerCount('destroy');
    t.manager.attach(t.game);
    t.manager.detach();
    t.manager.detach();
    assert.equal(t.sm.listenerCount('unlocked'), 0);
    assert.equal(t.prefs.listenerCount('audio-changed'), 0);
    assert.equal(t.game.events.listenerCount('destroy'), base);
  });
});

test('many attach / detach / destroy cycles never accumulate listeners', () => {
  run({ noAttach: true }, (t) => {
    for (let i = 0; i < 20; i++) {
      const game = makeFakeGame({ locked: false });
      assert.equal(t.manager.attach(game), true);
      t.manager.playSfx('tap');
      if (i % 2 === 0) t.manager.detach(); else game.runDestroy();
      assert.equal(ourGameListeners(game) <= 0, true);
      assert.equal(t.prefs.listenerCount('audio-changed'), 0);
    }
    assert.equal(t.manager.attached, false);
  });
});

test('a second, different game is refused while one is attached, even after the first one is quiet', () => {
  run({ locked: false }, (t) => {
    const other = makeFakeGame({ locked: false });
    quietLogs(() => assert.equal(t.manager.attach(other), false));
    assert.equal(other.events.listenerCount('destroy'), 1, 'the other game got no subscription from us');
    assert.equal(other.sound.listenerTotal, 0);
  });
});

test('no-audio games are refused by the same test SoundManagerCreator.create uses, and are never touched', () => {
  run({ noAttach: true }, (t) => {
    const cases = {
      'audio option noAudio': makeFakeGame({ noAudio: true }),
      'device has neither Web Audio nor audio data': makeFakeGame({ deviceAudio: { webAudio: false, audioData: false } }),
    };
    for (const [name, game] of Object.entries(cases)) {
      assert.equal(t.manager.attach(game), false, name);
      assert.equal(game.sound.calls.length, 0, `${name}: no method of its sound manager was used`);
      assert.equal(game.sound.listenerTotal, 0, `${name}: no sound listener added`);
      assert.equal(game.events.listenerCount('destroy'), 1, `${name}: no game listener added`);
    }
    assert.equal(t.prefs.listenerCount('audio-changed'), 0);
  });
});

test('a device with HTML5 audio data but no Web Audio still gets a real sound manager, so it is attached', () => {
  run({ noAttach: true }, (t) => {
    assert.equal(t.manager.attach(makeFakeGame({ deviceAudio: { webAudio: false, audioData: true } })), true);
  });
});

test('recognising no-audio does not depend on class names or on made-up flags', () => {
  const source = strip(fs.readFileSync(path.join(ROOT, 'src/audio/AudioManager.js'), 'utf8'));
  assert.doesNotMatch(source, /constructor\.name|instanceof|\.noAudio === true|config\?\.noAudio|sound\?\.noAudio/);
  assert.match(source, /audioConfig\.noAudio/);
  assert.match(source, /deviceAudio\.webAudio/);
  assert.match(source, /deviceAudio\.audioData/);
});

/* ------------------------------------------------ mute / unmute and Phaser's own mute */

test('mute plays on at volume 0 and unmute restores the exact level from the settings, even if they changed while muted', () => {
  run({ locked: false }, (t) => {
    t.manager.playMusic('title'); // 0.7 x 0.5
    t.manager.playSfx('coin'); // 0.8 x 0.5
    const [title, coin] = t.sm.sounds;
    t.prefs.setAudioMuted(true);
    assert.equal(title.volume, 0);
    assert.equal(coin.volume, 0);
    t.prefs.setMusicVolume(0.4); // changed while muted: still silent
    assert.equal(title.volume, 0);
    t.prefs.setAudioMuted(false);
    assert.equal(title.volume, 0.4 * 0.5);
    assert.equal(coin.volume, 0.8 * 0.5);
    assert.equal(title.currentConfig.volume, 0.4 * 0.5, 'the sound\'s own config is kept in step (volume setter)');
    assert.equal(title.playing && coin.playing, true, 'nothing was paused or stopped');
  });
});

test('the level is never read back from the sound (the volume getter reads a gain value that can lag)', () => {
  run({ locked: false }, (t) => {
    t.manager.playMusic('title');
    const sound = t.sm.sounds[0];
    let stored = sound.volume;
    Object.defineProperty(sound, 'volume', { get() { throw new Error('volume must not be read'); }, set(v) { stored = v; }, configurable: true });
    assert.doesNotThrow(() => { t.prefs.setAudioMuted(true); t.prefs.setAudioMuted(false); t.prefs.setMusicVolume(0.3); });
    assert.equal(sound.currentConfig.volume, 0.3 * 0.5);
    assert.ok(stored >= 0);
  });
});

test('Phaser\'s own sound-manager mute and volume are never written', () => {
  run({ locked: false }, (t) => {
    t.manager.playMusic('title');
    t.manager.playSfx('coin');
    t.prefs.setAudioMuted(true);
    t.prefs.setAudioMuted(false);
    t.prefs.setMusicVolume(0.1);
    t.manager.setMasterVolume(0.5);
    t.manager.stopMusic();
    t.manager.detach();
    assert.deepEqual(t.sm.globalWrites, []);
  });
});

test('music requested while muted starts silent and gets its level on unmute', () => {
  run({ locked: false }, (t) => {
    t.prefs.setAudioMuted(true);
    t.manager.playMusic('title');
    const sound = t.sm.sounds[0];
    assert.equal(sound.currentConfig.volume, 0);
    t.prefs.setAudioMuted(false);
    assert.equal(sound.volume, 0.7 * 0.5);
  });
});

/* ------------------------------------------------------- settings listener cleanup */

test('the settings listener is gone after detach, after game destruction and after a refused attach', () => {
  run({ noAttach: true }, (t) => {
    t.manager.attach(makeFakeGame({ noAudio: true }));
    assert.equal(t.prefs.listenerCount('audio-changed'), 0);
    t.manager.attach(t.game);
    assert.equal(t.prefs.listenerCount('audio-changed'), 1);
    t.game.runDestroy();
    assert.equal(t.prefs.listenerCount('audio-changed'), 0);
    const again = makeFakeGame({ locked: false });
    t.manager.attach(again);
    t.manager.detach();
    assert.equal(t.prefs.listenerCount('audio-changed'), 0);
  });
});

test('an attach that fails half way leaves no listener behind', () => {
  run({ noAttach: true }, (t) => {
    const game = makeFakeGame({ locked: false });
    game.events.once = () => { throw new Error('no events'); };
    quietLogs(() => assert.equal(t.manager.attach(game), false));
    assert.equal(t.manager.attached, false);
    assert.equal(game.sound.listenerTotal, 0);
    assert.equal(t.prefs.listenerCount('audio-changed'), 0);
  });
});

/* -------------------------------------------------------------- source-level rules */

test('source: asks the cache the way the WebAudioSound constructor does, and hands the config to play()', () => {
  const source = strip(fs.readFileSync(path.join(ROOT, 'src/audio/AudioManager.js'), 'utf8'));
  assert.match(source, /cache\.get\(key\)/);
  assert.doesNotMatch(source, /\.exists\(/);
  assert.match(source, /sound\.play\(\{ volume, loop \}\)/);
  assert.match(source, /const GAME_DESTROY = 'destroy'/);
  assert.match(source, /const SOUND_DESTROY = 'destroy'/);
});

test('source: never calls destroy() synchronously from the stop handler, and never touches Phaser\'s own mute or volume', () => {
  const source = strip(fs.readFileSync(path.join(ROOT, 'src/audio/AudioManager.js'), 'utf8'));
  const body = source.slice(source.indexOf('onSoundStopped(record) {'), source.indexOf('release(record) {'));
  assert.match(body, /Promise\.resolve\(\)\.then/);
  assert.doesNotMatch(body.replace(/Promise\.resolve\(\)\.then[\s\S]*$/, ''), /destroy\(/);
  assert.doesNotMatch(source, /soundManager\.(mute|volume)\b/);
  assert.ok(FakeSound);
});
