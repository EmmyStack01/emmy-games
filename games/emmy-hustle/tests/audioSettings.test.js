// src/state/Settings.js: the player's preferences, now including audio (muted, music volume, effects volume).
// Settings only stores values and announces changes. It is not connected to any sound code yet.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryStorage } from './support/memoryStorage.js';
import defaultSettings, { Settings, SETTINGS_EVENTS, DEFAULT_MUSIC_VOLUME, DEFAULT_SFX_VOLUME } from '../src/state/Settings.js';
import { SAVE_KEYS } from '../src/state/saveSchema.js';
import gameState from '../src/state/GameState.js';
import { getSaveManager } from '../src/state/saveSystem.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'emmys-hustle:settings:v1';
const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

// Puts a storage stand-in where Settings looks for localStorage (window.localStorage), for one test.
function env(initial = {}, failures = {}) {
  const storage = new MemoryStorage(initial, failures);
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const previous = globalThis.window;
  globalThis.window = { localStorage: storage };
  return {
    storage,
    make: () => new Settings(),
    stored: () => JSON.parse(storage.data.get(KEY)),
    restore: () => { if (hadWindow) globalThis.window = previous; else delete globalThis.window; },
  };
}
const withEnv = (initial, failures, fn) => { const e = env(initial, failures); try { return fn(e); } finally { e.restore(); } };

/* ---------------------------------------------------------- defaults */

test('a first-time player gets the default audio settings: sound on, music 0.7, effects 0.8', () => {
  withEnv({}, {}, (e) => {
    const s = e.make();
    assert.equal(s.audioMuted, false);
    assert.equal(s.musicVolume, 0.7);
    assert.equal(s.sfxVolume, 0.8);
    assert.equal(DEFAULT_MUSIC_VOLUME, 0.7);
    assert.equal(DEFAULT_SFX_VOLUME, 0.8);
    assert.deepEqual(s.audio, { audioMuted: false, musicVolume: 0.7, sfxVolume: 0.8 });
    assert.equal(s.joystickSide, 'right');
  });
});

test('reading settings never writes to storage (an old file is not rewritten just by loading)', () => {
  withEnv({ [KEY]: JSON.stringify({ joystickSide: 'left' }) }, {}, (e) => {
    e.make();
    assert.equal(e.storage.writesTo(KEY), 0);
  });
});

/* ---------------------------------------- existing settings intact */

test('the existing joystick setting behaves exactly as before', () => {
  withEnv({}, {}, (e) => {
    const s = e.make();
    const heard = [];
    s.on('joystick-side-changed', (side) => heard.push(side));
    s.setJoystickSide('left');
    s.setJoystickSide('left'); // no change: no event
    s.setJoystickSide('middle'); // invalid: ignored
    s.setJoystickSide(undefined);
    s.setJoystickSide('right');
    assert.deepEqual(heard, ['left', 'right']);
    assert.equal(s.joystickSide, 'right');
    assert.equal(e.stored().joystickSide, 'right');
    assert.equal(SETTINGS_EVENTS.JOYSTICK_SIDE_CHANGED, 'joystick-side-changed');
  });
});

test('a saved joystick side survives into a new session', () => {
  withEnv({}, {}, (e) => {
    e.make().setJoystickSide('left');
    assert.equal(e.make().joystickSide, 'left');
  });
});

test('the settings key is unchanged, and it is still the only key settings ever use', () => {
  withEnv({}, {}, (e) => {
    const s = e.make();
    s.setJoystickSide('left');
    s.setAudioMuted(true);
    s.setMusicVolume(0.2);
    s.setSfxVolume(0.3);
    assert.deepEqual(e.storage.keys(), [KEY]);
    assert.equal(KEY, 'emmys-hustle:settings:v1');
    assert.ok(e.storage.calls.every(([, key]) => key === KEY), 'no other key was read or written');
  });
});

/* ----------------------------------------- old files, new fields */

test('an old settings file (joystick only) keeps its joystick and gets the audio defaults', () => {
  withEnv({ [KEY]: JSON.stringify({ joystickSide: 'left' }) }, {}, (e) => {
    const s = e.make();
    assert.equal(s.joystickSide, 'left');
    assert.deepEqual(s.audio, { audioMuted: false, musicVolume: 0.7, sfxVolume: 0.8 });
  });
});

test('after the first change, an old file is saved with all four values', () => {
  withEnv({ [KEY]: JSON.stringify({ joystickSide: 'left' }) }, {}, (e) => {
    const s = e.make();
    s.setMusicVolume(0.5);
    assert.deepEqual(e.stored(), { joystickSide: 'left', audioMuted: false, musicVolume: 0.5, sfxVolume: 0.8 });
  });
});

test('audio settings round-trip through storage', () => {
  withEnv({}, {}, (e) => {
    const first = e.make();
    first.setAudioMuted(true);
    first.setMusicVolume(0.25);
    first.setSfxVolume(1);
    const second = e.make();
    assert.deepEqual(second.audio, { audioMuted: true, musicVolume: 0.25, sfxVolume: 1 });
  });
});

test('a volume of 0 is a real value, not "missing" (silent music stays silent after a reload)', () => {
  withEnv({}, {}, (e) => {
    const s = e.make();
    s.setMusicVolume(0);
    s.setSfxVolume(0);
    const again = e.make();
    assert.equal(again.musicVolume, 0);
    assert.equal(again.sfxVolume, 0);
  });
});

/* ----------------------------------- invalid stored data is safe */

test('malformed or unusable stored JSON gives the defaults, never a crash', () => {
  const bad = ['', '{', '{"joystickSide":', 'not json', 'null', '42', '"text"', 'true', '[]', '[1,2,3]', '{"a":1', '\u0000', 'undefined'];
  for (const raw of bad) {
    withEnv({ [KEY]: raw }, {}, (e) => {
      const s = e.make();
      assert.deepEqual(s.audio, { audioMuted: false, musicVolume: 0.7, sfxVolume: 0.8 }, JSON.stringify(raw));
      assert.equal(s.joystickSide, 'right', JSON.stringify(raw));
    });
  }
});

test('invalid stored mute values fall back to the default (only a real boolean counts)', () => {
  for (const bad of ['true', 'false', 1, 0, null, [], {}, 'yes', '']) {
    withEnv({ [KEY]: JSON.stringify({ audioMuted: bad }) }, {}, (e) => {
      assert.equal(e.make().audioMuted, false, JSON.stringify(bad));
    });
  }
  withEnv({ [KEY]: JSON.stringify({ audioMuted: true }) }, {}, (e) => assert.equal(e.make().audioMuted, true));
});

test('invalid stored volumes fall back to the default; out-of-range numbers are clamped', () => {
  for (const bad of ['loud', '0.5', '', null, true, false, [], [0.5], {}, { a: 1 }]) {
    withEnv({ [KEY]: JSON.stringify({ musicVolume: bad, sfxVolume: bad }) }, {}, (e) => {
      const s = e.make();
      assert.equal(s.musicVolume, 0.7, JSON.stringify(bad));
      assert.equal(s.sfxVolume, 0.8, JSON.stringify(bad));
    });
  }
  const clamped = [[5, 1], [1.0001, 1], [-3, 0], [-0.0001, 0], [1e308, 1], [0.123456, 0.12], [0.999, 1], [0.5, 0.5], [0, 0], [1, 1]];
  for (const [stored, expected] of clamped) {
    withEnv({ [KEY]: JSON.stringify({ musicVolume: stored, sfxVolume: stored }) }, {}, (e) => {
      const s = e.make();
      assert.equal(s.musicVolume, expected, `stored ${stored}`);
      assert.equal(s.sfxVolume, expected, `stored ${stored}`);
      assert.ok(Object.is(s.musicVolume, expected), `no negative zero for ${stored}`);
    });
  }
});

test('one bad field does not spoil the others', () => {
  withEnv({ [KEY]: JSON.stringify({ joystickSide: 'up', audioMuted: 'x', musicVolume: 0.3, sfxVolume: 'bad' }) }, {}, (e) => {
    const s = e.make();
    assert.equal(s.joystickSide, 'right');
    assert.equal(s.audioMuted, false);
    assert.equal(s.musicVolume, 0.3);
    assert.equal(s.sfxVolume, 0.8);
  });
});

test('unknown keys are ignored, and are not saved back', () => {
  withEnv({ [KEY]: JSON.stringify({ joystickSide: 'left', theme: 'dark', masterVolume: 0.1, __proto__: { polluted: true } }) }, {}, (e) => {
    const s = e.make();
    assert.equal(s.theme, undefined);
    assert.equal(s.values.masterVolume, undefined);
    assert.equal({}.polluted, undefined, 'no prototype pollution');
    s.setSfxVolume(0.4);
    assert.deepEqual(Object.keys(e.stored()).sort(), ['audioMuted', 'joystickSide', 'musicVolume', 'sfxVolume']);
  });
});

/* -------------------------------------------------- setters: mute */

test('mute accepts only true or false', () => {
  withEnv({}, {}, (e) => {
    const s = e.make();
    for (const bad of ['true', 'false', 1, 0, null, undefined, NaN, [], {}, 'on', 'muted']) s.setAudioMuted(bad);
    assert.equal(s.audioMuted, false, 'nothing but a real boolean changed it');
    assert.equal(e.storage.writesTo(KEY), 0, 'and nothing was saved');
    s.setAudioMuted(true);
    assert.equal(s.audioMuted, true);
    s.setAudioMuted(false);
    assert.equal(s.audioMuted, false);
    assert.equal(e.storage.writesTo(KEY), 2);
  });
});

/* ------------------------------------------------ setters: volume */

test('volume setters clamp to 0..1 and round to two decimals', () => {
  withEnv({}, {}, (e) => {
    const s = e.make();
    const cases = [[2, 1], [-1, 0], [0.5, 0.5], [0.333333, 0.33], [0.666666, 0.67], [0.1 + 0.2, 0.3], [1e9, 1], [-1e9, 0], [0, 0], [1, 1]];
    for (const [given, expected] of cases) {
      s.setMusicVolume(given);
      assert.equal(s.musicVolume, expected, `music ${given}`);
      s.setSfxVolume(given);
      assert.equal(s.sfxVolume, expected, `sfx ${given}`);
    }
  });
});

test('volume setters ignore anything that is not a finite number', () => {
  withEnv({}, {}, (e) => {
    const s = e.make();
    for (const bad of ['0.5', '', null, undefined, NaN, Infinity, -Infinity, true, false, [], [0.5], {}, () => 0.5]) {
      s.setMusicVolume(bad);
      s.setSfxVolume(bad);
    }
    assert.equal(s.musicVolume, 0.7);
    assert.equal(s.sfxVolume, 0.8);
    assert.equal(e.storage.writesTo(KEY), 0);
  });
});

test('music and effects volumes are independent, and muting leaves the volumes alone', () => {
  withEnv({}, {}, (e) => {
    const s = e.make();
    s.setMusicVolume(0.1);
    assert.equal(s.sfxVolume, 0.8);
    s.setSfxVolume(0.9);
    assert.equal(s.musicVolume, 0.1);
    s.setAudioMuted(true);
    assert.deepEqual(s.audio, { audioMuted: true, musicVolume: 0.1, sfxVolume: 0.9 });
    s.setAudioMuted(false);
    assert.deepEqual(s.audio, { audioMuted: false, musicVolume: 0.1, sfxVolume: 0.9 });
  });
});

test('the audio getter is a copy: changing it changes nothing', () => {
  withEnv({}, {}, (e) => {
    const s = e.make();
    const copy = s.audio;
    copy.musicVolume = 0;
    copy.audioMuted = true;
    assert.equal(s.musicVolume, 0.7);
    assert.equal(s.audioMuted, false);
  });
});

/* ------------------------------------------------------------ events */

test('audio-changed fires once per real change, with the new values and which one changed', () => {
  withEnv({}, {}, (e) => {
    const s = e.make();
    const heard = [];
    s.on(SETTINGS_EVENTS.AUDIO_CHANGED, (payload) => heard.push(payload));
    s.setMusicVolume(0.4);
    s.setSfxVolume(0.5);
    s.setAudioMuted(true);
    assert.deepEqual(heard, [
      { audioMuted: false, musicVolume: 0.4, sfxVolume: 0.8, changed: 'musicVolume' },
      { audioMuted: false, musicVolume: 0.4, sfxVolume: 0.5, changed: 'sfxVolume' },
      { audioMuted: true, musicVolume: 0.4, sfxVolume: 0.5, changed: 'audioMuted' },
    ]);
    assert.equal(SETTINGS_EVENTS.AUDIO_CHANGED, 'audio-changed');
  });
});

test('no event when nothing changes: the same value, an invalid value, or a value that clamps to the current one', () => {
  withEnv({}, {}, (e) => {
    const s = e.make();
    let count = 0;
    s.on('audio-changed', () => { count += 1; });
    s.setMusicVolume(0.7); // already 0.7
    s.setSfxVolume(0.8);
    s.setAudioMuted(false);
    s.setMusicVolume('0.2');
    s.setSfxVolume(NaN);
    s.setAudioMuted('true');
    s.setMusicVolume(0.704); // rounds to 0.7
    assert.equal(count, 0);
    s.setMusicVolume(5); // clamps to 1: a real change
    s.setMusicVolume(99); // clamps to 1 again: no change
    assert.equal(count, 1);
  });
});

test('joystick and audio events are separate: neither fires for the other\'s changes', () => {
  withEnv({}, {}, (e) => {
    const s = e.make();
    let audio = 0;
    let joystick = 0;
    s.on('audio-changed', () => { audio += 1; });
    s.on('joystick-side-changed', () => { joystick += 1; });
    s.setJoystickSide('left');
    assert.deepEqual([audio, joystick], [0, 1]);
    s.setMusicVolume(0.1);
    s.setAudioMuted(true);
    assert.deepEqual([audio, joystick], [2, 1]);
  });
});

test('the new value is already stored and saved when listeners run', () => {
  withEnv({}, {}, (e) => {
    const s = e.make();
    const seen = [];
    s.on('audio-changed', () => seen.push([s.musicVolume, e.stored().musicVolume]));
    s.setMusicVolume(0.35);
    assert.deepEqual(seen, [[0.35, 0.35]]);
  });
});

test('several listeners all hear a change', () => {
  withEnv({}, {}, (e) => {
    const s = e.make();
    const calls = [];
    s.on('audio-changed', () => calls.push('a'));
    s.on('audio-changed', () => calls.push('b'));
    s.setSfxVolume(0.1);
    assert.deepEqual(calls, ['a', 'b']);
  });
});

test('a listener that unsubscribes stops hearing changes, and the others carry on', () => {
  withEnv({}, {}, (e) => {
    const s = e.make();
    const calls = [];
    const gone = () => calls.push('gone');
    const stays = () => calls.push('stays');
    s.on('audio-changed', gone);
    s.on('audio-changed', stays);
    s.setSfxVolume(0.1);
    s.off('audio-changed', gone);
    s.setSfxVolume(0.2);
    s.setAudioMuted(true);
    assert.deepEqual(calls, ['gone', 'stays', 'stays', 'stays']);
    assert.equal(s.listenerCount('audio-changed'), 1);
    s.off('audio-changed', stays);
    s.setSfxVolume(0.3);
    assert.equal(s.listenerCount('audio-changed'), 0);
    assert.deepEqual(calls, ['gone', 'stays', 'stays', 'stays']);
  });
});

test('a listener can unsubscribe itself while being called, and a once-listener fires only once', () => {
  withEnv({}, {}, (e) => {
    const s = e.make();
    const calls = [];
    const self = () => { calls.push('self'); s.off('audio-changed', self); };
    s.on('audio-changed', self);
    s.once('audio-changed', () => calls.push('once'));
    s.on('audio-changed', () => calls.push('other'));
    s.setMusicVolume(0.1);
    s.setMusicVolume(0.2);
    assert.deepEqual(calls, ['self', 'once', 'other', 'other']);
  });
});

test('unsubscribing something that was never subscribed is harmless', () => {
  withEnv({}, {}, (e) => {
    const s = e.make();
    assert.doesNotThrow(() => { s.off('audio-changed', () => {}); s.off('nothing', () => {}); s.removeAllListeners('audio-changed'); });
  });
});

/* ------------------------------------------------ storage failures */

test('storage that cannot be read: defaults, and no crash', () => {
  withEnv({}, { failGet: '*' }, (e) => {
    const s = e.make();
    assert.deepEqual(s.audio, { audioMuted: false, musicVolume: 0.7, sfxVolume: 0.8 });
    assert.equal(s.joystickSide, 'right');
  });
});

test('storage that cannot be written: the change still works for this session and still announces itself', () => {
  withEnv({}, { failSet: '*' }, (e) => {
    const s = e.make();
    const heard = [];
    s.on('audio-changed', (p) => heard.push(p.changed));
    assert.doesNotThrow(() => { s.setMusicVolume(0.2); s.setSfxVolume(0.3); s.setAudioMuted(true); s.setJoystickSide('left'); });
    assert.deepEqual(s.audio, { audioMuted: true, musicVolume: 0.2, sfxVolume: 0.3 });
    assert.equal(s.joystickSide, 'left');
    assert.deepEqual(heard, ['musicVolume', 'sfxVolume', 'audioMuted']);
    assert.equal(e.storage.data.has(KEY), false, 'nothing was stored');
  });
});

test('no storage at all (window or localStorage missing, or a getter that throws): defaults, no crash', () => {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const previous = globalThis.window;
  try {
    for (const fake of [undefined, {}, { localStorage: null }, { get localStorage() { throw new Error('blocked'); } }]) {
      if (fake === undefined) delete globalThis.window; else globalThis.window = fake;
      const s = new Settings();
      assert.deepEqual(s.audio, { audioMuted: false, musicVolume: 0.7, sfxVolume: 0.8 });
      assert.doesNotThrow(() => { s.setMusicVolume(0.1); s.setAudioMuted(true); s.setJoystickSide('left'); });
      assert.equal(s.musicVolume, 0.1);
    }
  } finally {
    if (had) globalThis.window = previous; else delete globalThis.window;
  }
});

/* ---------------------------------- the game save is never touched */

test('using audio settings never reads or writes the game save, progress or save manager', () => {
  withEnv({}, {}, (e) => {
    const manager = getSaveManager();
    const before = JSON.stringify(gameState.snapshotProgress());
    const events = [];
    const names = ['money-changed', 'progress-changed', 'message'];
    const handlers = names.map((n) => { const f = () => events.push(n); gameState.on(n, f); return [n, f]; });

    const s = e.make();
    s.setAudioMuted(true); s.setMusicVolume(0.1); s.setSfxVolume(0.2); s.setJoystickSide('left');
    e.make();

    handlers.forEach(([n, f]) => gameState.off(n, f));
    for (const key of Object.values(SAVE_KEYS)) assert.equal(e.storage.touched(key), false, key);
    assert.deepEqual(e.storage.keys(), [KEY]);
    assert.deepEqual(events, []);
    assert.equal(JSON.stringify(gameState.snapshotProgress()), before);
    assert.equal(getSaveManager(), manager);
  });
});

test('the save system never learns about settings: its keys and schema are unchanged', () => {
  assert.deepEqual(SAVE_KEYS, { main: 'emmys-hustle:save', backup: 'emmys-hustle:save:backup', corrupt: 'emmys-hustle:save:corrupt' });
  assert.ok(!Object.values(SAVE_KEYS).includes(KEY), 'the save never shares the settings key');
  const schema = strip(fs.readFileSync(path.join(ROOT, 'src/state/saveSchema.js'), 'utf8')); // code only: a comment may mention the settings key
  assert.ok(!schema.includes(KEY) && !/musicVolume|sfxVolume|audioMuted/.test(schema));
});

/* ------------------------------------ not connected to anything yet */

test('Settings.js only stores preferences: no sound, Phaser audio, save or progress code', () => {
  const source = strip(fs.readFileSync(path.join(ROOT, 'src/state/Settings.js'), 'utf8'));
  assert.doesNotMatch(source, /AudioManager|AudioContext|\bsound\b|audioUnlock|audioLifecycle|pauseOnBlur|\.mute\b|visibilitychange/);
  assert.doesNotMatch(source, /saveSystem|SaveManager|saveSchema|GameState|gameState|SAVE_KEYS/);
  assert.match(source, /const STORAGE_KEY = 'emmys-hustle:settings:v1';/);
  assert.equal([...source.matchAll(/localStorage/g)].length, 2, 'storage is touched in exactly two places: load and save');
});

test('the game still uses one shared Settings; the exported class makes independent copies', () => {
  assert.equal(typeof defaultSettings.setAudioMuted, 'function');
  assert.ok(defaultSettings instanceof Settings);
  withEnv({}, {}, (e) => {
    const a = e.make();
    const b = e.make();
    a.setMusicVolume(0.1);
    assert.equal(b.musicVolume, 0.7, 'copies do not share state until they reload');
    assert.notEqual(a, defaultSettings);
  });
});
