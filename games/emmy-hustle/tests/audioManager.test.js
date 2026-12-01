// src/audio/AudioManager.js: the central audio layer. It talks to a stand-in for Phaser's sound manager,
// so these tests prove exactly what it asks Phaser to do. Stage 4: only src/main.js attaches it, and nothing plays yet.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryStorage } from './support/memoryStorage.js';
import { makeFakeGame } from './support/fakeSound.js';
import { Settings } from '../src/state/Settings.js';
import defaultManager, { AudioManager, REASON } from '../src/audio/AudioManager.js';
import { CUES } from '../src/audio/cues.js';
import gameState from '../src/state/GameState.js';
import { getSaveManager } from '../src/state/saveSystem.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
const KEY = 'emmys-hustle:settings:v1';

// Test cues (the real table is empty). Names and keys are made up.
const CUES_FOR_TESTS = {
  tap: { channel: 'sfx', key: 'tap-key' },
  coin: { channel: 'sfx', key: 'coin-key', volume: 0.5, maxConcurrent: 3 },
  slow: { channel: 'sfx', key: 'slow-key', cooldownMs: 500 },
  quiet: { channel: 'sfx', key: 'quiet-key', volume: 0 },
  title: { channel: 'music', key: 'title-key', volume: 0.5 },
  plaza: { channel: 'music', key: 'plaza-key' },
  once: { channel: 'music', key: 'once-key', loop: false },
};

// A manager wired to real Settings (on a memory store), a fake game and a fake clock.
function setup({ locked = true, stored, cues = CUES_FOR_TESTS, limits, noAttach = false, cacheHas } = {}) {
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const previous = globalThis.window;
  const storage = new MemoryStorage(stored ? { [KEY]: JSON.stringify(stored) } : {});
  globalThis.window = { localStorage: storage };
  const prefs = new Settings();
  let time = 1000;
  const manager = new AudioManager({ settings: prefs, cues, now: () => time, limits });
  const game = makeFakeGame({ locked, cacheHas });
  if (!noAttach) assert.equal(manager.attach(game), true);
  return {
    manager, prefs, game, sm: game.sound, storage,
    advance: (ms) => { time += ms; },
    sounds: (key) => game.sound.sounds.filter((s) => s.key === key),
    restore: () => { manager.detach(); if (hadWindow) globalThis.window = previous; else delete globalThis.window; },
  };
}
const run = (options, fn) => { const t = setup(options); try { return fn(t); } finally { t.restore(); } };
const quietLogs = (fn) => { const w = console.warn; console.warn = () => {}; try { return fn(); } finally { console.warn = w; } };

/* ------------------------------------------------ attach and detach */

test('attach hands the manager the real game\'s sound manager and returns true', () => {
  run({ noAttach: true }, (t) => {
    assert.equal(t.manager.attached, false);
    assert.equal(t.manager.attach(t.game), true);
    assert.equal(t.manager.attached, true);
    assert.equal(t.manager.status.attached, true);
  });
});

test('attaching the same game again is a no-op: still one subscription of each kind', () => {
  run({ noAttach: true }, (t) => {
    t.manager.attach(t.game);
    t.manager.attach(t.game);
    t.manager.attach(t.game);
    assert.equal(t.sm.listenerCount('unlocked'), 1);
    assert.equal(t.prefs.listenerCount('audio-changed'), 1);
    assert.equal(t.sm.methodCalls('on').length, 1, 'subscribed once');
  });
});

test('a second, different game is refused while one is attached; the first is unaffected', () => {
  run({ noAttach: true }, (t) => {
    t.manager.attach(t.game);
    const other = makeFakeGame();
    assert.equal(quietLogs(() => t.manager.attach(other)), false);
    assert.equal(other.sound.listenerTotal, 0);
    assert.equal(other.sound.calls.length, 0, 'the refused game was never touched');
    assert.equal(t.sm.listenerCount('unlocked'), 1);
    assert.equal(t.manager.game, t.game);
  });
});

test('things that are not a game with sound are refused without crashing', () => {
  run({ noAttach: true }, (t) => {
    for (const bad of [undefined, null, {}, { sound: null }, { sound: {} }, { sound: { on: 'no' } }, 5, 'game']) {
      assert.equal(t.manager.attach(bad), false, JSON.stringify(bad));
    }
    assert.equal(t.manager.attached, false);
  });
});

test('detach removes every listener, forgets the game, and is safe to repeat', () => {
  run({ noAttach: true }, (t) => {
    t.manager.attach(t.game);
    t.manager.detach();
    assert.equal(t.manager.attached, false);
    assert.equal(t.manager.game, null);
    assert.equal(t.manager.soundManager, null);
    assert.equal(t.sm.listenerCount('unlocked'), 0);
    assert.equal(t.prefs.listenerCount('audio-changed'), 0);
    assert.doesNotThrow(() => { t.manager.detach(); t.manager.detach(); });
  });
});

test('detach before ever attaching is harmless', () => {
  run({ noAttach: true }, (t) => {
    assert.doesNotThrow(() => t.manager.detach());
    assert.equal(t.prefs.listenerCount('audio-changed'), 0);
  });
});

test('after detach the manager can attach again (to the same or another game) and works normally', () => {
  run({ noAttach: true }, (t) => {
    t.manager.attach(t.game);
    t.manager.detach();
    const again = makeFakeGame({ locked: false });
    assert.equal(t.manager.attach(again), true);
    assert.equal(t.manager.playSfx('tap').ok, true);
    assert.equal(again.sound.sounds.length, 1);
    assert.equal(t.sm.sounds.length, 0, 'the old game was left alone');
  });
});

test('detach stops and releases everything it started, and nothing stays subscribed', () => {
  run({ locked: false }, (t) => {
    t.manager.playMusic('title');
    t.manager.playSfx('tap');
    const sounds = [...t.sm.sounds];
    assert.equal(sounds.length, 2);
    t.manager.detach();
    for (const s of sounds) {
      assert.equal(s.stopped, true);
      assert.equal(s.destroyed, true);
      assert.equal(s.listenerTotal, 0, 'no listeners left on a sound');
    }
    assert.equal(t.sm.listenerTotal, 0);
    assert.equal(t.prefs.listenerCount('audio-changed'), 0);
    assert.equal(t.manager.status.musicPlaying, null);
    assert.equal(t.manager.status.sfxPlaying, 0);
    assert.equal(t.manager.requestedMusic, null);
  });
});

test('after detach, every play request is refused and starts nothing', () => {
  run({ locked: false }, (t) => {
    t.manager.detach();
    const before = t.sm.calls.length;
    assert.deepEqual(t.manager.playSfx('tap'), { ok: false, reason: REASON.DETACHED });
    assert.deepEqual(t.manager.playMusic('title'), { ok: false, reason: REASON.DETACHED });
    assert.doesNotThrow(() => t.manager.stopMusic());
    assert.equal(t.sm.calls.length, before);
  });
});

test('settings changes after detach are ignored (no subscription is left)', () => {
  run({ locked: false }, (t) => {
    t.manager.detach();
    assert.doesNotThrow(() => t.prefs.setMusicVolume(0.1));
    assert.equal(t.manager.status.musicVolume, 0.1, 'status still reads Settings');
  });
});

/* ----------------------------------- the separate mascot preview game */

test('a game with audio switched off (like the mascot preview game) is refused and never touched', () => {
  run({ noAttach: true }, (t) => {
    // The same two conditions as SoundManagerCreator.create: the `noAudio` audio option, or a device with no audio support.
    const noAudioDevice = makeFakeGame({ deviceAudio: { webAudio: false, audioData: false } });
    const truthyOption = makeFakeGame();
    truthyOption.config.audio.noAudio = 1; // Phaser tests it for truthiness, not for `=== true`
    for (const preview of [makeFakeGame({ noAudio: true }), noAudioDevice, truthyOption]) {
      assert.equal(t.manager.attach(preview), false);
      assert.equal(preview.sound.calls.length, 0, 'no method of the preview\'s sound manager was used');
      assert.equal(preview.sound.listenerTotal, 0, 'no listener was added to it');
    }
    assert.equal(t.manager.attached, false);
  });
});

test('the preview game cannot take the place of, or disturb, the real game', () => {
  run({ noAttach: true, locked: false }, (t) => {
    const preview = makeFakeGame({ noAudio: true });
    t.manager.attach(preview); // refused
    assert.equal(t.manager.attach(t.game), true);
    t.manager.playSfx('tap');
    assert.equal(t.sm.sounds.length, 1);
    assert.equal(preview.sound.sounds.length, 0);
    assert.equal(t.manager.attach(preview), false, 'and still refused afterwards');
    assert.equal(preview.sound.calls.length, 0);
    assert.equal(t.manager.game, t.game);
  });
});

test('the preview tool never imports or mentions the audio layer, and the audio layer never mentions the preview', () => {
  const preview = fs.readFileSync(path.join(ROOT, 'src/art/mascot/preview.js'), 'utf8');
  assert.doesNotMatch(strip(preview), /audio\/AudioManager|AudioManager|from '\.\.\/\.\.\/audio/);
  assert.match(preview, /audio:\s*\{\s*noAudio:\s*true\s*\}/, 'the preview still switches audio off');
  assert.doesNotMatch(strip(fs.readFileSync(path.join(ROOT, 'src/audio/AudioManager.js'), 'utf8')), /preview/i);
});

/* ------------------------------------------------ settings integration */

test('it reads the saved audio preferences', () => {
  run({ stored: { audioMuted: true, musicVolume: 0.2, sfxVolume: 0.9 } }, (t) => {
    assert.deepEqual(
      [t.manager.status.muted, t.manager.status.musicVolume, t.manager.status.sfxVolume],
      [true, 0.2, 0.9],
    );
  });
});

test('with no saved preferences it uses the defaults: sound on, music 0.7, effects 0.8', () => {
  run({}, (t) => {
    assert.deepEqual([t.manager.status.muted, t.manager.status.musicVolume, t.manager.status.sfxVolume], [false, 0.7, 0.8]);
  });
});

test('changing a volume in Settings updates the music that is playing, live', () => {
  run({ locked: false }, (t) => {
    t.manager.playMusic('title'); // cue volume 0.5
    const music = t.sounds('title-key')[0];
    assert.equal(music.volume, 0.35); // 0.7 x 0.5
    t.prefs.setMusicVolume(1);
    assert.equal(music.volume, 0.5);
    t.prefs.setMusicVolume(0);
    assert.equal(music.volume, 0);
  });
});

test('changing the effects volume updates effects that are playing', () => {
  run({ locked: false }, (t) => {
    t.manager.playSfx('coin'); // cue volume 0.5
    const coin = t.sounds('coin-key')[0];
    assert.equal(coin.volume, 0.4); // 0.8 x 0.5
    t.prefs.setSfxVolume(0.2);
    assert.equal(coin.volume, 0.1);
  });
});

test('muting silences playing sounds (volume 0) and unmuting restores them; nothing is paused or stopped', () => {
  run({ locked: false }, (t) => {
    t.manager.playMusic('plaza'); // cue volume 1
    const music = t.sounds('plaza-key')[0];
    assert.equal(music.volume, 0.7);
    t.prefs.setAudioMuted(true);
    assert.equal(music.volume, 0);
    assert.equal(music.playing, true, 'it plays on, silent, keeping its place');
    assert.equal(music.stopped, false);
    t.prefs.setAudioMuted(false);
    assert.equal(music.volume, 0.7);
  });
});

test('a settings change that happens before attach is picked up at attach', () => {
  run({ noAttach: true, locked: false }, (t) => {
    t.prefs.setMusicVolume(0.3);
    t.manager.attach(t.game);
    t.manager.playMusic('plaza');
    assert.equal(t.sounds('plaza-key')[0].volume, 0.3);
  });
});

test('settings events do nothing, and play nothing, when nothing is playing', () => {
  run({ locked: false }, (t) => {
    const before = t.sm.calls.length;
    t.prefs.setMusicVolume(0.1); t.prefs.setSfxVolume(0.1); t.prefs.setAudioMuted(true); t.prefs.setAudioMuted(false);
    assert.equal(t.sm.calls.length, before);
    assert.equal(t.sm.sounds.length, 0);
  });
});

/* ----------------------------------------- volume maths and mute */

test('effective volume = master x channel volume x cue volume, and 0 when muted', () => {
  run({ stored: { musicVolume: 0.5, sfxVolume: 0.8 } }, (t) => {
    const m = t.manager;
    assert.equal(m.getEffectiveVolume('music'), 0.5);
    assert.equal(m.getEffectiveVolume('sfx'), 0.8);
    assert.ok(Math.abs(m.getEffectiveVolume('music', 0.5) - 0.25) < 1e-12);
    assert.ok(Math.abs(m.getEffectiveVolume('sfx', 0.5) - 0.4) < 1e-12);
    m.setMasterVolume(0.5);
    assert.ok(Math.abs(m.getEffectiveVolume('music') - 0.25) < 1e-12);
    t.prefs.setAudioMuted(true);
    assert.equal(m.getEffectiveVolume('music'), 0);
    assert.equal(m.getEffectiveVolume('sfx', 1), 0);
  });
});

test('effective volume stays within 0..1 and unknown channels are silent', () => {
  run({}, (t) => {
    const m = t.manager;
    for (const cue of [-5, 0, 0.3, 1, 7, NaN, undefined, 'x']) {
      const v = m.getEffectiveVolume('sfx', cue);
      assert.ok(v >= 0 && v <= 1, `cue ${cue} -> ${v}`);
    }
    assert.equal(m.getEffectiveVolume('voice'), 0);
    assert.equal(m.getEffectiveVolume(undefined), 0);
  });
});

test('the master volume is internal: it clamps, ignores nonsense, and is not a saved setting', () => {
  run({ locked: false }, (t) => {
    const m = t.manager;
    assert.equal(m.masterVolume, 1);
    m.setMasterVolume(7); assert.equal(m.masterVolume, 1);
    m.setMasterVolume(-1); assert.equal(m.masterVolume, 0);
    m.setMasterVolume(0.4); assert.equal(m.masterVolume, 0.4);
    for (const bad of ['0.5', NaN, Infinity, null, undefined]) m.setMasterVolume(bad);
    assert.equal(m.masterVolume, 0.4);
    assert.equal(t.storage.data.has(KEY), false, 'nothing about it was saved');
  });
});

test('changing the master volume updates what is playing', () => {
  run({ locked: false }, (t) => {
    t.manager.playMusic('plaza');
    t.manager.setMasterVolume(0.5);
    assert.ok(Math.abs(t.sounds('plaza-key')[0].volume - 0.35) < 1e-12);
  });
});

/* ------------------------------------------------ channel separation */

test('music and effects use their own volumes: changing one never changes the other', () => {
  run({ locked: false }, (t) => {
    t.manager.playMusic('plaza');
    t.manager.playSfx('tap');
    const music = t.sounds('plaza-key')[0];
    const tap = t.sounds('tap-key')[0];
    assert.equal(music.volume, 0.7);
    assert.equal(tap.volume, 0.8);
    t.prefs.setMusicVolume(0.2);
    assert.equal(music.volume, 0.2);
    assert.equal(tap.volume, 0.8, 'the effect did not change');
    t.prefs.setSfxVolume(0.3);
    assert.equal(tap.volume, 0.3);
    assert.equal(music.volume, 0.2, 'the music did not change');
  });
});

test('a music cue cannot be played as an effect, and an effect cue cannot be played as music', () => {
  run({ locked: false }, (t) => {
    assert.deepEqual(t.manager.playSfx('title'), { ok: false, reason: REASON.WRONG_CHANNEL });
    assert.deepEqual(t.manager.playMusic('tap'), { ok: false, reason: REASON.WRONG_CHANNEL });
    assert.equal(t.sm.sounds.length, 0);
  });
});

test('effects keep playing when music is replaced or stopped, and the music keeps playing when effects end', () => {
  run({ locked: false }, (t) => {
    t.manager.playMusic('title');
    t.manager.playSfx('tap');
    t.manager.playMusic('plaza');
    assert.equal(t.sounds('tap-key')[0].playing, true);
    t.sounds('tap-key')[0].finish();
    assert.equal(t.sounds('plaza-key')[0].playing, true);
    t.manager.stopMusic();
    assert.equal(t.manager.status.sfxPlaying, 0);
  });
});

/* ------------------------------------------------------- locked state */

test('effects requested while audio is locked are dropped, and never play later when it unlocks', () => {
  run({ locked: true }, (t) => {
    for (let i = 0; i < 5; i++) assert.deepEqual(t.manager.playSfx('tap'), { ok: false, reason: REASON.LOCKED });
    assert.deepEqual(t.manager.playSfx('coin'), { ok: false, reason: REASON.LOCKED });
    assert.equal(t.sm.methodCalls('add').length, 0);
    t.sm.unlock();
    assert.equal(t.sm.methodCalls('add').length, 0, 'unlocking played none of the dropped effects');
    assert.equal(t.sm.sounds.length, 0);
    assert.equal(t.manager.playSfx('tap').ok, true, 'but new requests work now');
  });
});

test('music requested while locked is remembered, not started', () => {
  run({ locked: true }, (t) => {
    assert.deepEqual(t.manager.playMusic('title'), { ok: true, reason: REASON.PENDING_LOCKED });
    assert.equal(t.sm.methodCalls('add').length, 0);
    assert.equal(t.manager.status.requestedMusic, 'title');
    assert.equal(t.manager.status.pendingMusic, true);
    assert.equal(t.manager.status.musicPlaying, null);
  });
});

test('remembered music starts once Phaser announces "unlocked"', () => {
  run({ locked: true }, (t) => {
    t.manager.playMusic('title');
    t.sm.unlock();
    assert.equal(t.sm.sounds.length, 1);
    assert.equal(t.sm.sounds[0].key, 'title-key');
    assert.equal(t.sm.sounds[0].playing, true);
    assert.equal(t.sm.sounds[0].loop, true);
    assert.equal(t.sm.sounds[0].volume, 0.35);
    assert.equal(t.manager.status.pendingMusic, false);
    assert.equal(t.manager.status.musicPlaying, 'title');
  });
});

test('only the latest request counts: a track replaced while locked never starts', () => {
  run({ locked: true }, (t) => {
    t.manager.playMusic('title');
    t.manager.playMusic('plaza');
    t.sm.unlock();
    assert.deepEqual(t.sm.sounds.map((s) => s.key), ['plaza-key']);
  });
});

test('music stopped while locked is forgotten: it does not start on unlock', () => {
  run({ locked: true }, (t) => {
    t.manager.playMusic('title');
    t.manager.stopMusic();
    t.sm.unlock();
    assert.equal(t.sm.sounds.length, 0);
    assert.equal(t.manager.status.requestedMusic, null);
  });
});

test('"unlocked" with nothing waiting starts nothing; a repeated "unlocked" never starts music twice', () => {
  run({ locked: true }, (t) => {
    t.sm.unlock();
    assert.equal(t.sm.sounds.length, 0);
    t.manager.playMusic('title');
    t.sm.emit('unlocked');
    t.sm.emit('unlocked');
    t.sm.emit('unlocked');
    assert.equal(t.sm.sounds.length, 1);
  });
});

test('music requested after unlock starts at once; the locked flag is read live from Phaser', () => {
  run({ locked: true }, (t) => {
    assert.equal(t.manager.locked, true);
    t.sm.unlock();
    assert.equal(t.manager.locked, false);
    assert.deepEqual(t.manager.playMusic('title'), { ok: true, reason: REASON.PLAYING });
    assert.equal(t.sm.sounds.length, 1);
  });
});

test('a game that never reports "locked" is treated as unlocked', () => {
  run({ noAttach: true }, (t) => {
    const game = makeFakeGame();
    delete game.sound.locked;
    t.manager.attach(game);
    assert.equal(t.manager.locked, false);
    assert.equal(t.manager.playSfx('tap').ok, true);
  });
});

/* ------------------------------------- music slot: no duplicates */

test('asking for the current track again never starts a second copy or restarts it', () => {
  run({ locked: false }, (t) => {
    assert.deepEqual(t.manager.playMusic('title'), { ok: true, reason: REASON.PLAYING });
    for (let i = 0; i < 4; i++) assert.deepEqual(t.manager.playMusic('title'), { ok: true, reason: REASON.ALREADY_CURRENT });
    assert.equal(t.sm.sounds.length, 1);
    assert.equal(t.sm.sounds[0].playCalls, 1);
  });
});

test('the same request while still locked is also a single remembered request', () => {
  run({ locked: true }, (t) => {
    t.manager.playMusic('title');
    assert.deepEqual(t.manager.playMusic('title'), { ok: true, reason: REASON.ALREADY_CURRENT });
    t.sm.unlock();
    assert.equal(t.sm.sounds.length, 1);
  });
});

test('a different track replaces the current one: one at a time, the old one stopped and released', () => {
  run({ locked: false }, (t) => {
    t.manager.playMusic('title');
    const first = t.sm.sounds[0];
    t.manager.playMusic('plaza');
    assert.equal(first.stopped, true);
    assert.equal(first.destroyed, true);
    assert.equal(first.listenerTotal, 0);
    assert.deepEqual(t.sm.playing().map((s) => s.key), ['plaza-key']);
    assert.equal(t.manager.status.musicPlaying, 'plaza');
    t.manager.playMusic('title'); // back again
    assert.deepEqual(t.sm.playing().map((s) => s.key), ['title-key']);
    assert.equal(t.sm.sounds.length, 3);
  });
});

test('stopMusic stops and releases the track, and the same track can be requested again afterwards', () => {
  run({ locked: false }, (t) => {
    t.manager.playMusic('title');
    t.manager.stopMusic();
    assert.equal(t.sm.sounds[0].stopped, true);
    assert.equal(t.sm.sounds[0].destroyed, true);
    assert.equal(t.manager.status.musicPlaying, null);
    assert.equal(t.manager.playMusic('title').reason, REASON.PLAYING);
    assert.equal(t.sm.playing().length, 1);
  });
});

test('a track that failed to start is retried when asked for again', () => {
  run({ locked: false }, (t) => {
    t.sm.failPlayFor.add('title-key');
    assert.deepEqual(t.manager.playMusic('title'), { ok: false, reason: REASON.PLAY_FAILED });
    assert.equal(t.manager.status.musicPlaying, null);
    t.sm.failPlayFor.clear();
    assert.deepEqual(t.manager.playMusic('title'), { ok: true, reason: REASON.PLAYING });
    assert.equal(t.sm.playing().length, 1);
  });
});

test('a track that ends by itself is forgotten, and asking for it again plays it again', () => {
  run({ locked: false }, (t) => {
    t.manager.playMusic('once');
    t.sm.sounds[0].finish();
    assert.equal(t.manager.status.musicPlaying, null);
    assert.equal(t.sm.sounds[0].listenerTotal, 0);
    assert.equal(t.manager.playMusic('once').reason, REASON.PLAYING);
    assert.equal(t.sm.sounds.length, 2);
  });
});

test('music that is muted still starts (silently), so it is there when the player unmutes', () => {
  run({ locked: false, stored: { audioMuted: true } }, (t) => {
    assert.equal(t.manager.playMusic('plaza').ok, true);
    assert.equal(t.sm.sounds[0].volume, 0);
    t.prefs.setAudioMuted(false);
    assert.equal(t.sm.sounds[0].volume, 0.7);
  });
});

/* ------------------------------------------- effect cue rules */

test('a cue that is already sounding is not layered on top of itself (default: one at a time)', () => {
  run({ locked: false }, (t) => {
    assert.equal(t.manager.playSfx('tap').ok, true);
    assert.deepEqual(t.manager.playSfx('tap'), { ok: false, reason: REASON.LIMIT });
    assert.equal(t.sm.sounds.length, 1);
    t.sounds('tap-key')[0].finish();
    assert.equal(t.manager.playSfx('tap').ok, true, 'free again once it has finished');
  });
});

test('maxConcurrent allows that many copies, and drops the next (it does not queue or steal)', () => {
  run({ locked: false }, (t) => {
    for (let i = 0; i < 3; i++) assert.equal(t.manager.playSfx('coin').ok, true);
    assert.deepEqual(t.manager.playSfx('coin'), { ok: false, reason: REASON.LIMIT });
    assert.equal(t.sm.sounds.length, 3);
    assert.ok(t.sm.sounds.every((s) => s.playing && !s.stopped), 'the ones playing were not cut off');
    t.sm.sounds[0].finish();
    assert.equal(t.manager.playSfx('coin').ok, true);
    assert.equal(t.sm.sounds.length, 4);
  });
});

test('limits are per cue: a busy cue does not block a different one', () => {
  run({ locked: false }, (t) => {
    t.manager.playSfx('tap');
    assert.equal(t.manager.playSfx('tap').ok, false);
    assert.equal(t.manager.playSfx('coin').ok, true);
  });
});

test('cooldown: a cue cannot restart until its cooldown has passed, even if the first copy has ended', () => {
  run({ locked: false }, (t) => {
    assert.equal(t.manager.playSfx('slow').ok, true);
    t.sounds('slow-key')[0].finish();
    t.advance(499);
    assert.deepEqual(t.manager.playSfx('slow'), { ok: false, reason: REASON.COOLDOWN });
    t.advance(1);
    assert.equal(t.manager.playSfx('slow').ok, true);
    assert.equal(t.sm.sounds.length, 2);
  });
});

test('a dropped attempt does not extend the cooldown', () => {
  run({ locked: false }, (t) => {
    t.manager.playSfx('slow');
    t.sounds('slow-key')[0].finish();
    t.advance(400);
    assert.equal(t.manager.playSfx('slow').ok, false);
    t.advance(100); // 500 since the real start
    assert.equal(t.manager.playSfx('slow').ok, true);
  });
});

test('there is a ceiling on effects sounding at once (protects low-end phones)', () => {
  const cues = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`fx${i}`, { channel: 'sfx', key: `fx${i}-key` }]));
  run({ locked: false, cues, limits: { maxTotalSfx: 4 } }, (t) => {
    for (let i = 0; i < 4; i++) assert.equal(t.manager.playSfx(`fx${i}`).ok, true);
    assert.deepEqual(t.manager.playSfx('fx5'), { ok: false, reason: REASON.BUSY });
    t.sm.sounds[0].finish();
    assert.equal(t.manager.playSfx('fx5').ok, true);
  });
  run({ locked: false, cues }, (t) => {
    assert.equal(t.manager.limits.maxTotalSfx, 8, 'the default ceiling');
  });
});

test('muted, or an effects volume of 0, drops effects (no silent sounds pile up)', () => {
  run({ locked: false, stored: { audioMuted: true } }, (t) => {
    assert.deepEqual(t.manager.playSfx('tap'), { ok: false, reason: REASON.MUTED });
    assert.equal(t.sm.sounds.length, 0);
  });
  run({ locked: false, stored: { sfxVolume: 0 } }, (t) => {
    assert.deepEqual(t.manager.playSfx('tap'), { ok: false, reason: REASON.SILENT });
    assert.deepEqual(t.manager.playSfx('quiet'), { ok: false, reason: REASON.SILENT });
  });
});

test('effects started while muted do not exist to be heard after unmuting', () => {
  run({ locked: false }, (t) => {
    t.prefs.setAudioMuted(true);
    t.manager.playSfx('tap');
    t.prefs.setAudioMuted(false);
    assert.equal(t.sm.sounds.length, 0);
  });
});

test('unknown cues and missing audio files are refused cleanly', () => {
  run({ locked: false, cacheHas: ['coin-key'] }, (t) => {
    assert.deepEqual(t.manager.playSfx('nope'), { ok: false, reason: REASON.UNKNOWN_CUE });
    assert.deepEqual(t.manager.playMusic('nope'), { ok: false, reason: REASON.UNKNOWN_CUE });
    for (const bad of [undefined, null, '', 5, {}]) assert.equal(t.manager.playSfx(bad).reason, REASON.UNKNOWN_CUE);
    assert.deepEqual(t.manager.playSfx('tap'), { ok: false, reason: REASON.MISSING_ASSET }, 'the file never loaded');
    assert.deepEqual(t.manager.playMusic('title'), { ok: false, reason: REASON.MISSING_ASSET });
    assert.equal(t.manager.playSfx('coin').ok, true, 'a loaded file plays');
  });
});

test('a sound that cannot be created or will not play is handled quietly and leaves nothing behind', () => {
  run({ locked: false }, (t) => {
    t.sm.failAdd = true;
    assert.deepEqual(t.manager.playSfx('tap'), { ok: false, reason: REASON.PLAY_FAILED });
    assert.deepEqual(t.manager.playMusic('title'), { ok: false, reason: REASON.PLAY_FAILED });
    t.sm.failAdd = false;
    t.sm.failPlayFor.add('tap-key');
    assert.deepEqual(t.manager.playSfx('tap'), { ok: false, reason: REASON.PLAY_FAILED });
    assert.equal(t.manager.status.sfxPlaying, 0, 'the failed sound was released');
    assert.equal(t.sm.sounds.at(-1).destroyed, true);
    assert.equal(t.sm.sounds.at(-1).listenerTotal, 0);
    t.sm.failPlayFor.clear();
    assert.equal(t.manager.playSfx('tap').ok, true, 'and the cue is not stuck busy');
  });
});

test('a finished effect leaves no listeners and no reference behind', () => {
  run({ locked: false }, (t) => {
    t.manager.playSfx('tap');
    const sound = t.sm.sounds[0];
    assert.equal(sound.listenerTotal, 3, 'complete, stop and destroy');
    sound.finish();
    assert.equal(sound.listenerTotal, 0);
    assert.equal(sound.destroyed, true);
    assert.equal(t.manager.status.sfxPlaying, 0);
  });
});

test('an effect stopped by someone else is forgotten too', () => {
  run({ locked: false }, (t) => {
    t.manager.playSfx('tap');
    t.sm.sounds[0].stop();
    assert.equal(t.manager.status.sfxPlaying, 0);
    assert.equal(t.manager.playSfx('tap').ok, true);
  });
});

/* ------------------------ invalid cue tables never crash the game */

test('a bad cue in the table is left out with a warning, never a crash', () => {
  const warnings = [];
  const original = console.warn;
  console.warn = (m) => warnings.push(m);
  try {
    const prefs = new Settings();
    const manager = new AudioManager({ settings: prefs, cues: { ok: { channel: 'sfx', key: 'a' }, bad: { channel: 'nope' } } });
    assert.equal(manager.cues.size, 1);
    assert.equal(manager.cueProblems.length > 0, true);
    assert.equal(warnings.length, 1);
  } finally { console.warn = original; }
});

/* --------------------------------- no playback during Stage 4 */

test('with the real cue table, names that are not cues are refused and Phaser is never asked', () => {
  for (const name of ['tap', 'coin', 'click', 'title', 'anything']) assert.equal(name in CUES, false, `${name} is not a real cue`);
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const previous = globalThis.window;
  globalThis.window = { localStorage: new MemoryStorage() };
  try {
    const manager = new AudioManager({ settings: new Settings() });
    const game = makeFakeGame({ locked: false });
    manager.attach(game);
    for (const cue of ['tap', 'coin', 'click', 'title', 'anything']) {
      assert.deepEqual(manager.playSfx(cue), { ok: false, reason: REASON.UNKNOWN_CUE });
      assert.deepEqual(manager.playMusic(cue), { ok: false, reason: REASON.UNKNOWN_CUE });
    }
    assert.equal(game.sound.methodCalls('add').length, 0);
    assert.equal(game.sound.sounds.length, 0);
    manager.detach();
  } finally { if (hadWindow) globalThis.window = previous; else delete globalThis.window; }
});

test('attaching, changing settings and unlocking play nothing and ask Phaser for nothing but a subscription', () => {
  run({ noAttach: true, locked: true }, (t) => {
    t.manager.attach(t.game);
    t.prefs.setMusicVolume(0.1);
    t.prefs.setAudioMuted(true);
    t.sm.unlock();
    t.manager.detach();
    assert.deepEqual(t.sm.calls.map(([name]) => name), ['on', 'off']);
    assert.equal(t.sm.sounds.length, 0);
  });
});

test('the shared manager does nothing on import: not attached, no listeners, silent', () => {
  assert.ok(defaultManager instanceof AudioManager);
  assert.equal(defaultManager.attached, false);
  assert.equal(defaultManager.status.sfxPlaying, 0);
  assert.equal(defaultManager.cues.size, Object.keys(CUES).length);
  assert.deepEqual(defaultManager.playSfx('x'), { ok: false, reason: REASON.DETACHED });
});

/* -------------------------------------------------- no leaked listeners */

test('a full session leaves no listener on Phaser\'s sound manager, on Settings, or on any sound', () => {
  run({ locked: true }, (t) => {
    t.manager.playMusic('title');
    t.sm.unlock();
    t.manager.playSfx('tap'); t.manager.playSfx('coin'); t.manager.playSfx('coin');
    t.prefs.setMusicVolume(0.2); t.prefs.setAudioMuted(true); t.prefs.setAudioMuted(false);
    t.manager.playMusic('plaza');
    t.sounds('tap-key')[0].finish();
    t.manager.detach();
    assert.equal(t.sm.listenerTotal, 0);
    assert.equal(t.prefs.listenerCount('audio-changed'), 0);
    for (const sound of t.sm.sounds) assert.equal(sound.listenerTotal, 0);
    assert.ok(t.sm.sounds.every((s) => s.destroyed));
  });
});

test('attach and detach many times: listeners never accumulate', () => {
  run({ noAttach: true }, (t) => {
    for (let i = 0; i < 25; i++) {
      t.manager.attach(t.game);
      t.manager.attach(t.game);
      t.manager.detach();
    }
    assert.equal(t.sm.listenerTotal, 0);
    assert.equal(t.prefs.listenerCount('audio-changed'), 0);
  });
});

/* ------------------------------------- the rest of the game is untouched */

test('using the manager never touches progress, saves or the save manager', () => {
  run({ locked: false }, (t) => {
    const manager = getSaveManager();
    const before = JSON.stringify(gameState.snapshotProgress());
    const events = [];
    const handlers = ['money-changed', 'progress-changed', 'message'].map((n) => { const f = () => events.push(n); gameState.on(n, f); return [n, f]; });
    t.manager.playMusic('title'); t.manager.playSfx('tap'); t.prefs.setMusicVolume(0.1); t.manager.stopMusic(); t.manager.detach();
    handlers.forEach(([n, f]) => gameState.off(n, f));
    assert.deepEqual(events, []);
    assert.equal(JSON.stringify(gameState.snapshotProgress()), before);
    assert.equal(getSaveManager(), manager);
    assert.deepEqual(t.storage.keys().filter((k) => k !== KEY), [], 'no save key was touched');
  });
});

/* -------------------------------------------- source rules for Stage 4 */

test('the audio layer follows the verified Phaser findings: no Phaser import, no gesture listeners, no context control', () => {
  for (const file of ['src/audio/AudioManager.js', 'src/audio/cues.js']) {
    const source = strip(fs.readFileSync(path.join(ROOT, file), 'utf8'));
    assert.doesNotMatch(source, /from 'phaser'|require\(['"]phaser/, `${file}: no direct Phaser import`);
    assert.doesNotMatch(source, /addEventListener|removeEventListener|\bdocument\b|\bwindow\b|visibilitychange|pagehide|pageshow/, `${file}: no browser listeners`);
    assert.doesNotMatch(source, /AudioContext|\.resume\(|\.suspend\(|createAudioContext|webkitAudioContext/, `${file}: no AudioContext control`);
    assert.doesNotMatch(source, /pauseOnBlur|\.mute\s*=|\.pauseAll|\.resumeAll|\.unlock\(/, `${file}: leaves Phaser's pause, mute and unlock alone`);
    assert.doesNotMatch(source, /setTimeout|setInterval|requestAnimationFrame/, `${file}: no timers`);
  }
});

test('Phaser\'s own event name for unlocking is the one used', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src/audio/AudioManager.js'), 'utf8');
  assert.match(source, /const SOUND_UNLOCKED = 'unlocked'/);
  assert.match(source, /soundManager\.on\(SOUND_UNLOCKED,/);
});

test('the AudioManager itself is wired in only by main.js (see audioWiring.test.js): scenes, panels and screens use it only through gameAudio.js', () => {
  for (const file of ['src/scenes/BootScene.js', 'src/scenes/IntroScene.js', 'src/scenes/GameScene.js', 'src/ui/SettingsPanel.js', 'src/ui/IntroScreen.js', 'src/ui/BootScreen.js', 'src/style.css', 'index.html']) {
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, file), 'utf8'), /AudioManager|audio\/cues|src\/audio/, file);
  }
});

test('audio files live only in public/assets/audio/{music,sfx} as .ogg (the asset register test checks each one)', () => {
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'node_modules' || e.name === 'dist' ? [] : walk(path.join(dir, e.name))) : [path.join(dir, e.name)]));
  const audio = walk(ROOT)
    .filter((f) => /\.(mp3|ogg|wav|m4a|aac|flac|opus|webm|mid)$/i.test(f))
    .map((f) => path.relative(ROOT, f).split(path.sep).join('/'));
  // The game files live in public/. The audio tool also keeps each untouched original beside its licence
  // evidence, outside public/, so it is never shipped: audio-register/evidence/<key>/original-<name>.
  const game = /^public\/assets\/audio\/(music|sfx)\/[a-z0-9-]+\.ogg$/;
  const kept = /^audio-register\/evidence\/[a-z0-9-]+\/original-[^/]+$/;
  for (const file of audio) assert.ok(game.test(file) || kept.test(file), `${file} is in the wrong place or format`);
});
