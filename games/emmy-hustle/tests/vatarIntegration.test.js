// Vatar SDK integration (Stage 1).
//
// Real: src/vatar/vatar.js, the shared AudioManager class and the real cue table, and (in one test)
// the real MissionSystem, save system and GameState. Faked: the Vatar SDK (it behaves like the real
// one: callbacks return an unsubscribe function, init() is a promise that can reject with a coded
// error), Phaser's game and sound manager (tests/support/fakeSound.js), timers, and localStorage.
// MOCK-BASED: this proves what the game does at each Vatar event, not how it sounds or how Vatar's own
// page behaves. The real SDK and the real Vatar player are only exercised in the sandbox.

import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { AudioManager, REASON } from '../src/audio/AudioManager.js';
import { CUES } from '../src/audio/cues.js';
import gameState from '../src/state/GameState.js';
import { SAVE_KEYS } from '../src/state/saveSchema.js';
import { FIRST_DELIVERY } from '../src/missions/missionData.js';
import { ECONOMY } from '../src/config.js';
import { VatarBridge, STATUS, SDK_ELEMENT_ID, isUsableSdk, waitForVatarSdk } from '../src/vatar/vatar.js';
import { makeFakeGame } from './support/fakeSound.js';
import { MemoryStorage } from './support/memoryStorage.js';
import { accept, cust, launch, pick, storageWith } from './support/missionGame.js';

const GAME_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => fs.readFileSync(path.join(GAME_DIR, ...parts), 'utf8');

const TOKEN = 'session-token-abc123-DO-NOT-LOG';
const MUSIC_KEY = CUES['emmy-hustle-theme'].key;
const COIN_KEY = CUES['coin-a'].key;

/* ------------------------------------------------------------ stand-ins */

// A Vatar SDK that behaves like the real one (vatar-games-v1.js): init() is a promise, each on...()
// adds a callback and returns an unsubscribe, and the player's page can fire pause / resume / theme.
function makeSdk({ init } = {}) {
  const handlers = { pause: [], resume: [], theme: [] };
  const listen = (kind) => (cb) => {
    if (typeof cb === 'function') handlers[kind].push(cb);
    return () => {
      handlers[kind] = handlers[kind].filter((x) => x !== cb);
    };
  };
  const sdk = {
    initCalls: 0,
    init() {
      sdk.initCalls += 1;
      return init ? init() : Promise.resolve(okReply());
    },
    onPause: listen('pause'),
    onResume: listen('resume'),
    onTheme: listen('theme'),
    count: (kind) => handlers[kind].length,
    fire(kind, data) {
      handlers[kind].forEach((fn) => fn(data));
    },
  };
  return sdk;
}

const okReply = (over = {}) => ({
  player: { id: 'p-42', name: 'Ada', avatar: 'https://example.test/ada.png' },
  session: TOKEN,
  mode: 'test',
  theme: 'dark',
  ...over,
});

const sdkError = (code) => Object.assign(new Error(`Vatar: ${code}`), { code });

// A log that remembers what it was told.
function makeLog() {
  const log = { info: [], warn: [] };
  log.infoFn = (...a) => log.info.push(a.join(' '));
  log.warnFn = (...a) => log.warn.push(a.join(' '));
  return { info: log.infoFn, warn: log.warnFn, lines: log };
}

// Phaser's game, as far as Vatar uses it. Modelled on the installed Phaser 3.90.0 (src/core/Game.js):
//   pause()  sets game.isPaused = true, and emits PAUSE only when it was not already paused
//   resume() sets game.isPaused = false, and emits RESUME only when it was paused
// Neither knows who asked, which is why Vatar has to track ownership itself. The tab being hidden or the
// window losing focus is NOT isPaused: Phaser handles that on the game loop (loop.pause / loop.blur).
// `loop.touched` counts anything Vatar does to the loop (it must stay 0); hideTab() flips the loop's own
// paused state the way the browser would. The contract test at the end checks these rules against the
// real Phaser source.
function makePhaserGame({ throwOnPause = false } = {}) {
  const game = {
    pauseCalls: 0, // every call to pause(), from anyone
    resumeCalls: 0,
    pauseEvents: 0, // PAUSE events (only on a real change)
    resumeEvents: 0,
    isPaused: false,
    loop: {
      paused: false, // the tab-hidden state, owned by Phaser's visibility handler
      touched: 0,
      pause() {
        game.loop.touched += 1;
      },
      resume() {
        game.loop.touched += 1;
      },
      blur() {
        game.loop.touched += 1;
      },
      focus() {
        game.loop.touched += 1;
      },
    },
    hideTab() {
      game.loop.paused = true;
    },
    pause() {
      game.pauseCalls += 1;
      if (throwOnPause) throw new Error('pause failed');
      const wasPaused = game.isPaused;
      game.isPaused = true;
      if (!wasPaused) game.pauseEvents += 1;
    },
    resume() {
      game.resumeCalls += 1;
      const wasPaused = game.isPaused;
      game.isPaused = false;
      if (wasPaused) game.resumeEvents += 1;
    },
  };
  return game;
}

// The REAL AudioManager on a fake Phaser sound manager, with the theme requested and playing.
function makeAudio({ locked = false, muted = false, startMusic = true, musicVolume = 0.7 } = {}) {
  const prefs = Object.assign(new EventEmitter(), { audioMuted: muted, musicVolume, sfxVolume: 1 });
  const manager = new AudioManager({ settings: prefs });
  const fake = makeFakeGame({ locked, cacheHas: [MUSIC_KEY, COIN_KEY] });
  assert.equal(manager.attach(fake), true);
  if (startMusic) manager.playMusic('emmy-hustle-theme');
  return { manager, prefs, fake, sounds: fake.sound };
}

function makeBridge({ sdk = makeSdk(), wait, log = makeLog() } = {}) {
  const bridge = new VatarBridge({ getSdk: () => sdk, wait: wait ?? (() => Promise.resolve(sdk)), log });
  return { bridge, sdk, log };
}

// A clock that only moves when the test says so.
function makeClock() {
  let now = 0;
  let nextId = 0;
  const timers = new Map();
  return {
    setTimer(fn, ms) {
      nextId += 1;
      timers.set(nextId, { at: now + ms, fn });
      return nextId;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    },
    pending: () => timers.size,
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

/* ----------------------------------------------------- finding the SDK */

describe('waitForVatarSdk', () => {
  test('an SDK that is already there is returned at once, with no timers', async () => {
    const clock = makeClock();
    const sdk = makeSdk();
    const found = await waitForVatarSdk({ getSdk: () => sdk, element: null, ...clock });
    assert.equal(found, sdk);
    assert.equal(clock.pending(), 0);
  });

  test("an SDK that arrives when the script's load event fires is returned, and the wait cleans up", async () => {
    const clock = makeClock();
    const element = new EventTarget();
    let sdk = null;
    const waiting = waitForVatarSdk({ getSdk: () => sdk, element, ...clock });
    sdk = makeSdk();
    element.dispatchEvent(new Event('load'));
    assert.equal(await waiting, sdk);
    assert.equal(clock.pending(), 0, 'both timers are cancelled');
  });

  test('a script that fails to download ends the wait at once with null (no ceiling needed)', async () => {
    const clock = makeClock();
    const element = new EventTarget();
    const waiting = waitForVatarSdk({ getSdk: () => undefined, element, ...clock });
    element.dispatchEvent(new Event('error'));
    assert.equal(await waiting, null);
    assert.equal(clock.pending(), 0);
  });

  test('a script that loads but never defines Vatar gives null', async () => {
    const element = new EventTarget();
    const waiting = waitForVatarSdk({ getSdk: () => undefined, element, ...makeClock() });
    element.dispatchEvent(new Event('load'));
    assert.equal(await waiting, null);
  });

  test('with no events at all, the slow poll still finds an SDK that appears later', async () => {
    const clock = makeClock();
    let sdk = null;
    const waiting = waitForVatarSdk({ getSdk: () => sdk, element: null, pollMs: 100, timeoutMs: 15000, ...clock });
    clock.advance(500);
    sdk = makeSdk();
    clock.advance(100);
    assert.equal(await waiting, sdk);
  });

  test('if nothing ever turns up, the ceiling ends the wait with null', async () => {
    const clock = makeClock();
    const waiting = waitForVatarSdk({ getSdk: () => undefined, element: null, timeoutMs: 15000, ...clock });
    clock.advance(14999);
    assert.equal(clock.pending() > 0, true, 'still waiting just before the ceiling');
    clock.advance(1);
    assert.equal(await waiting, null);
    assert.equal(clock.pending(), 0);
  });

  test('an object that is not a full SDK is refused, and a reader that throws gives null (never a rejection)', async () => {
    assert.equal(isUsableSdk({ init() {} }), false);
    assert.equal(isUsableSdk(null), false);
    assert.equal(isUsableSdk(makeSdk()), true);
    const element = new EventTarget();
    const waiting = waitForVatarSdk({
      getSdk: () => {
        throw new Error('boom');
      },
      element,
      ...makeClock(),
    });
    element.dispatchEvent(new Event('error'));
    assert.equal(await waiting, null);
  });
});

/* ------------------------------------------------- start-up outcomes */

describe('start-up outcomes', () => {
  test('SDK unavailable: start() settles quietly, nothing is paused or silenced, and nothing throws', async () => {
    const { manager, sounds } = makeAudio();
    const game = makePhaserGame();
    const { bridge, log } = makeBridge({ wait: () => Promise.resolve(null) });
    const state = await bridge.start({ game, audio: manager });
    assert.equal(state.status, STATUS.UNAVAILABLE);
    assert.equal(state.available, false);
    assert.equal(state.inVatar, false);
    assert.equal(state.player, null);
    assert.equal(state.mode, null);
    assert.equal(state.theme, null);
    assert.equal(bridge.getSession(), null);
    assert.equal(game.pauseCalls + game.resumeCalls, 0);
    assert.equal(manager.masterVolume, 1);
    assert.equal(sounds.sounds.length, 1, 'the music is untouched');
    assert.deepEqual(log.lines.warn, [], 'an absent SDK is not worth a warning');
  });

  test('a wait that itself fails is treated as unavailable', async () => {
    const { bridge } = makeBridge({ wait: () => Promise.reject(new Error('boom')) });
    const state = await bridge.start({ game: makePhaserGame(), audio: makeAudio().manager });
    assert.equal(state.status, STATUS.UNAVAILABLE);
  });

  test('the whole path with the real waiter: SDK blocked (script error) leaves the game playable', async () => {
    const element = new EventTarget();
    const clock = makeClock();
    const bridge = new VatarBridge({
      getSdk: () => undefined,
      wait: (o) => waitForVatarSdk({ ...o, element, ...clock }),
      log: makeLog(),
    });
    const started = bridge.start({ game: makePhaserGame(), audio: makeAudio().manager });
    element.dispatchEvent(new Event('error'));
    assert.equal((await started).status, STATUS.UNAVAILABLE);
  });

  test('the whole path with the real waiter: an SDK that arrives late is still initialised', async () => {
    let sdk = null;
    const clock = makeClock();
    const bridge = new VatarBridge({
      getSdk: () => sdk,
      wait: (o) => waitForVatarSdk({ ...o, element: null, ...clock }),
      log: makeLog(),
    });
    const started = bridge.start({ game: makePhaserGame(), audio: makeAudio().manager });
    clock.advance(300);
    sdk = makeSdk();
    clock.advance(100);
    const state = await started;
    assert.equal(state.status, STATUS.READY);
    assert.equal(sdk.initCalls, 1);
  });

  test('opened outside Vatar (init rejects not_framed): normal play stays available, quietly', async () => {
    const sdk = makeSdk({ init: () => Promise.reject(sdkError('not_framed')) });
    const { manager } = makeAudio();
    const game = makePhaserGame();
    const { bridge, log } = makeBridge({ sdk });
    const state = await bridge.start({ game, audio: manager });
    assert.equal(state.status, STATUS.NOT_FRAMED);
    assert.equal(state.errorCode, 'not_framed');
    assert.equal(state.available, true);
    assert.equal(state.inVatar, false);
    assert.equal(state.player, null);
    assert.equal(bridge.getSession(), null);
    assert.deepEqual(log.lines.warn, [], 'not being inside Vatar is normal, not a warning');
    assert.equal(game.pauseCalls, 0);
    assert.equal(manager.masterVolume, 1);
    assert.equal(manager.status.musicPlaying, 'emmy-hustle-theme');
  });

  test('successful init: player, session, mode and theme are captured', async () => {
    const { bridge, sdk } = makeBridge();
    const heard = [];
    bridge.onChange((kind) => heard.push(kind));
    const state = await bridge.start({ game: makePhaserGame(), audio: makeAudio().manager });

    assert.equal(sdk.initCalls, 1);
    assert.equal(state.status, STATUS.READY);
    assert.equal(state.inVatar, true);
    assert.deepEqual(state.player, { id: 'p-42', name: 'Ada', avatar: 'https://example.test/ada.png' });
    assert.deepEqual(bridge.player, state.player);
    assert.equal(bridge.getSession(), TOKEN);
    assert.equal(state.hasSession, true);
    assert.equal(state.mode, 'test');
    assert.equal(bridge.mode, 'test');
    assert.equal(state.theme, 'dark');
    assert.equal(bridge.theme, 'dark');
    assert.equal(state.errorCode, null);
    assert.deepEqual(heard, ['ready']);
  });

  test('the public state never contains the session token, and the snapshot cannot change the stored player', async () => {
    const { bridge } = makeBridge();
    await bridge.start({ game: makePhaserGame(), audio: makeAudio().manager });
    assert.equal(JSON.stringify(bridge.getState()).includes(TOKEN), false);
    const snapshot = bridge.getState();
    snapshot.player.name = 'Changed';
    assert.equal(bridge.player.name, 'Ada');
    assert.equal(Object.isFrozen(bridge.player), true);
  });

  test('a numeric player id is kept as text, and a missing avatar becomes null', async () => {
    const sdk = makeSdk({ init: () => Promise.resolve(okReply({ player: { id: 7, name: 'Bola' } })) });
    const { bridge } = makeBridge({ sdk });
    const state = await bridge.start({ game: makePhaserGame(), audio: makeAudio().manager });
    assert.deepEqual(state.player, { id: '7', name: 'Bola', avatar: null });
  });

  test('live mode is captured too, and an unknown mode or theme is dropped rather than trusted', async () => {
    const live = makeBridge({ sdk: makeSdk({ init: () => Promise.resolve(okReply({ mode: 'live', theme: 'light' })) }) });
    const liveState = await live.bridge.start({});
    assert.equal(liveState.mode, 'live');
    assert.equal(liveState.theme, 'light');

    const odd = makeBridge({ sdk: makeSdk({ init: () => Promise.resolve(okReply({ mode: 'staging', theme: 'purple' })) }) });
    const oddState = await odd.bridge.start({});
    assert.equal(oddState.status, STATUS.READY);
    assert.equal(oddState.mode, null);
    assert.equal(oddState.theme, null);
  });

  test('failed init (timeout): graceful fallback, a one-line warning with only the code, game untouched', async () => {
    const sdk = makeSdk({ init: () => Promise.reject(sdkError('timeout')) });
    const { manager } = makeAudio();
    const game = makePhaserGame();
    const { bridge, log } = makeBridge({ sdk });
    const state = await bridge.start({ game, audio: manager });
    assert.equal(state.status, STATUS.ERROR);
    assert.equal(state.errorCode, 'timeout');
    assert.equal(state.inVatar, false);
    assert.equal(state.player, null);
    assert.equal(log.lines.warn.length, 1);
    assert.match(log.lines.warn[0], /timeout/);
    assert.equal(game.pauseCalls, 0);
    assert.equal(manager.masterVolume, 1);
  });

  test('failed init: a reply without a player or session is refused, and a thrown init is caught', async () => {
    for (const reply of [undefined, null, {}, { player: { id: 'x' } }, { session: TOKEN }, { player: { name: 'No id' }, session: TOKEN }]) {
      const { bridge } = makeBridge({ sdk: makeSdk({ init: () => Promise.resolve(reply) }) });
      const state = await bridge.start({});
      assert.equal(state.status, STATUS.ERROR, JSON.stringify(reply));
      assert.equal(state.errorCode, 'bad_reply');
      assert.equal(state.player, null);
      assert.equal(bridge.getSession(), null);
    }
    const thrown = makeBridge({
      sdk: makeSdk({
        init: () => {
          throw new Error('sync failure');
        },
      }),
    });
    assert.equal((await thrown.bridge.start({})).status, STATUS.ERROR);
  });

  test('only a short code is ever logged: an odd error message (even one holding a token) never reaches the log', async () => {
    const sdk = makeSdk({ init: () => Promise.reject(new Error(`leaked ${TOKEN}`)) });
    const { bridge, log } = makeBridge({ sdk });
    const state = await bridge.start({});
    assert.equal(state.errorCode, 'error');
    assert.equal(JSON.stringify(log.lines).includes(TOKEN), false);
  });

  test('the real console never sees the session token through a full run (init, pause, resume, theme)', async () => {
    const seen = [];
    for (const name of ['log', 'info', 'warn', 'error', 'debug']) mock.method(console, name, (...args) => seen.push(args.map(String).join(' ')));
    try {
      const sdk = makeSdk();
      const bridge = new VatarBridge({ getSdk: () => sdk, wait: () => Promise.resolve(sdk) }); // default log: console
      await bridge.start({ game: makePhaserGame(), audio: makeAudio().manager });
      sdk.fire('pause');
      sdk.fire('resume');
      sdk.fire('theme', 'light');
    } finally {
      mock.restoreAll();
    }
    assert.ok(seen.length > 0, 'something was logged, so this check is meaningful');
    assert.equal(seen.join('\n').includes(TOKEN), false);
  });

  test('start() twice gives one init and one set of callbacks; stop() removes them and start() can run again', async () => {
    const { bridge, sdk } = makeBridge();
    const first = bridge.start({ game: makePhaserGame(), audio: makeAudio().manager });
    const second = bridge.start({ game: makePhaserGame(), audio: makeAudio().manager });
    assert.equal(first, second);
    await first;
    assert.equal(sdk.initCalls, 1);
    assert.deepEqual([sdk.count('pause'), sdk.count('resume'), sdk.count('theme')], [1, 1, 1]);

    bridge.stop();
    assert.deepEqual([sdk.count('pause'), sdk.count('resume'), sdk.count('theme')], [0, 0, 0]);

    await bridge.start({ game: makePhaserGame(), audio: makeAudio().manager });
    assert.deepEqual([sdk.count('pause'), sdk.count('resume'), sdk.count('theme')], [1, 1, 1]);
  });

  test('a start() that cannot even read the SDK global never throws or rejects', async () => {
    const bridge = new VatarBridge({
      getSdk: () => {
        throw new Error('no global');
      },
      log: makeLog(),
    });
    const state = await bridge.start({});
    assert.equal(state.status, STATUS.UNAVAILABLE);
  });
});

/* ------------------------------------------- pause / resume callbacks */

describe('pause and resume', () => {
  let ctx;

  beforeEach(async () => {
    const audio = makeAudio();
    const game = makePhaserGame();
    const { bridge, sdk } = makeBridge();
    await bridge.start({ game, audio: audio.manager });
    const music = audio.sounds.sounds[0];
    ctx = { ...audio, game, bridge, sdk, music, volumeBefore: music.volume };
  });

  test('the callbacks are registered exactly once each', () => {
    assert.deepEqual([ctx.sdk.count('pause'), ctx.sdk.count('resume'), ctx.sdk.count('theme')], [1, 1, 1]);
  });

  test('pause: the game is paused once and the audio goes silent without stopping or restarting anything', () => {
    assert.ok(ctx.volumeBefore > 0, 'the theme is audible before the pause');
    ctx.sdk.fire('pause');

    assert.equal(ctx.game.pauseCalls, 1);
    assert.equal(ctx.game.isPaused, true);
    assert.equal(ctx.bridge.getState().paused, true);
    assert.equal(ctx.manager.masterVolume, 0);
    assert.equal(ctx.music.volume, 0, 'the playing theme is silent');
    assert.equal(ctx.music.playing, true, 'but it is not stopped');
    assert.equal(ctx.sounds.sounds.length, 1, 'no second copy');
    assert.equal(ctx.music.playCalls, 1, 'and no restart');
    assert.equal(ctx.manager.status.requestedMusic, 'emmy-hustle-theme');
    assert.equal(ctx.manager.status.musicPlaying, 'emmy-hustle-theme');
  });

  test('pause: an effect asked for while paused is refused as silent, so nothing new sounds', () => {
    ctx.sdk.fire('pause');
    assert.deepEqual(ctx.manager.playSfx('coin-a'), { ok: false, reason: REASON.SILENT });
    assert.equal(ctx.sounds.sounds.length, 1);
  });

  test('resume: the game carries on and the exact earlier volume is restored on the same single track', () => {
    ctx.sdk.fire('pause');
    ctx.sdk.fire('resume');

    assert.equal(ctx.game.resumeCalls, 1);
    assert.equal(ctx.game.isPaused, false);
    assert.equal(ctx.bridge.getState().paused, false);
    assert.equal(ctx.manager.masterVolume, 1);
    assert.equal(ctx.music.volume, ctx.volumeBefore);
    assert.equal(ctx.sounds.sounds.length, 1);
    assert.equal(ctx.music.playCalls, 1);
    assert.deepEqual(ctx.manager.playMusic('emmy-hustle-theme'), { ok: true, reason: REASON.ALREADY_CURRENT });
    assert.equal(ctx.sounds.sounds.length, 1, 'asking for the theme again still does not layer it');
    assert.equal(ctx.manager.playSfx('coin-a').ok, true, 'effects sound again');
  });

  test('a repeated pause changes nothing, so the volume that comes back is the real one, not 0', () => {
    ctx.sdk.fire('pause');
    ctx.sdk.fire('pause');
    ctx.sdk.fire('pause');
    assert.equal(ctx.game.pauseCalls, 1);
    ctx.sdk.fire('resume');
    assert.equal(ctx.manager.masterVolume, 1);
    assert.equal(ctx.music.volume, ctx.volumeBefore);
  });

  test('a repeated resume, or a resume with no pause, does nothing', () => {
    ctx.sdk.fire('resume');
    assert.equal(ctx.game.resumeCalls, 0);
    assert.equal(ctx.manager.masterVolume, 1);
    assert.equal(ctx.music.volume, ctx.volumeBefore);

    ctx.sdk.fire('pause');
    ctx.sdk.fire('resume');
    ctx.sdk.fire('resume');
    assert.equal(ctx.game.resumeCalls, 1);
    assert.equal(ctx.manager.masterVolume, 1);
  });

  test('many pause / resume rounds leave the audio exactly as it started', () => {
    for (let i = 0; i < 5; i += 1) {
      ctx.sdk.fire('pause');
      ctx.sdk.fire('resume');
    }
    assert.equal(ctx.game.pauseCalls, 5);
    assert.equal(ctx.game.resumeCalls, 5);
    assert.equal(ctx.manager.masterVolume, 1);
    assert.equal(ctx.music.volume, ctx.volumeBefore);
    assert.equal(ctx.sounds.sounds.length, 1);
    assert.equal(ctx.music.playCalls, 1);
  });

  test("the player's own mute is respected: muted stays silent after resume, and unmuting then works", () => {
    ctx.prefs.audioMuted = true;
    ctx.manager.onSettingsChanged();
    assert.equal(ctx.music.volume, 0);
    ctx.sdk.fire('pause');
    ctx.sdk.fire('resume');
    assert.equal(ctx.music.volume, 0, 'still muted');
    ctx.prefs.audioMuted = false;
    ctx.manager.onSettingsChanged();
    assert.equal(ctx.music.volume, ctx.volumeBefore, 'and unmuting restores the real level');
  });

  test('changing the volume sliders during a pause does not make sound until resume', () => {
    ctx.sdk.fire('pause');
    ctx.prefs.musicVolume = 1;
    ctx.manager.onSettingsChanged();
    assert.equal(ctx.music.volume, 0);
    ctx.sdk.fire('resume');
    assert.equal(ctx.music.volume, ctx.manager.getEffectiveVolume('music', CUES['emmy-hustle-theme'].volume));
    assert.ok(ctx.music.volume > ctx.volumeBefore);
  });

  test('a game whose pause() throws does not break the audio side, the callback, or the later resume', () => {
    const { bridge, sdk } = makeBridge();
    const audio = makeAudio();
    const game = makePhaserGame({ throwOnPause: true });
    return bridge.start({ game, audio: audio.manager }).then(() => {
      assert.doesNotThrow(() => sdk.fire('pause'));
      assert.equal(audio.manager.masterVolume, 0);
      assert.equal(bridge.getState().paused, true);
      assert.doesNotThrow(() => sdk.fire('resume'));
      assert.equal(audio.manager.masterVolume, 1);
      assert.equal(game.resumeCalls, 0, 'it never paused the game, so it does not resume one');
    });
  });

  test('a pause that arrives while init() is still answering is not missed (callbacks are registered first)', async () => {
    let answer;
    const sdk = makeSdk({ init: () => new Promise((resolve) => (answer = resolve)) });
    const { bridge } = makeBridge({ sdk });
    const audio = makeAudio();
    const game = makePhaserGame();
    const started = bridge.start({ game, audio: audio.manager });
    await flush();
    sdk.fire('pause');
    assert.equal(game.pauseCalls, 1);
    answer(okReply());
    assert.equal((await started).status, STATUS.READY);
    assert.equal(bridge.getState().paused, true, 'finishing init does not undo the pause');
    sdk.fire('resume');
    assert.equal(game.resumeCalls, 1);
  });

  test('music that was still waiting for the browser to unlock audio starts once, silent while paused, audible on resume', async () => {
    const audio = makeAudio({ locked: true });
    const game = makePhaserGame();
    const { bridge, sdk } = makeBridge();
    await bridge.start({ game, audio: audio.manager });
    assert.equal(audio.manager.status.pendingMusic, true);
    assert.equal(audio.sounds.sounds.length, 0);

    sdk.fire('pause');
    audio.sounds.unlock(); // the player's first tap lands while Vatar has the game paused
    assert.equal(audio.sounds.sounds.length, 1, 'one track starts');
    const music = audio.sounds.sounds[0];
    assert.equal(music.volume, 0, 'but silently');

    sdk.fire('resume');
    assert.equal(audio.sounds.sounds.length, 1, 'still one track');
    assert.equal(music.volume, audio.manager.getEffectiveVolume('music', CUES['emmy-hustle-theme'].volume));
    assert.ok(music.volume > 0);
    assert.equal(music.playCalls, 1);
  });

  test('stop() while paused puts the game and the audio back', () => {
    ctx.sdk.fire('pause');
    ctx.bridge.stop();
    assert.equal(ctx.game.isPaused, false);
    assert.equal(ctx.manager.masterVolume, 1);
    assert.equal(ctx.music.volume, ctx.volumeBefore);
    ctx.sdk.fire('pause'); // the callbacks are gone
    assert.equal(ctx.game.pauseCalls, 1);
  });

  test('no audio layer or no game handed over: pause and resume still work and do not throw', async () => {
    const { bridge, sdk } = makeBridge();
    await bridge.start({});
    assert.doesNotThrow(() => sdk.fire('pause'));
    assert.equal(bridge.getState().paused, true);
    assert.doesNotThrow(() => sdk.fire('resume'));
    assert.equal(bridge.getState().paused, false);
  });

  test('listeners hear pause and resume, and one that throws cannot stop the rest', () => {
    const heard = [];
    ctx.bridge.onChange(() => {
      throw new Error('bad listener');
    });
    ctx.bridge.onChange((kind) => heard.push(kind));
    ctx.sdk.fire('pause');
    ctx.sdk.fire('resume');
    assert.deepEqual(heard, ['pause', 'resume']);
  });
});

/* ------------------------------------------------ pause ownership */

// Phaser's game.pause() / game.resume() share one flag (game.isPaused) and cannot tell who asked. These
// tests check both Phaser's state and the audio state for every combination that matters.
describe('pause ownership: Vatar only resumes a game it paused itself', () => {
  async function rig({ alreadyPaused = false, muted = false, master, musicVolume } = {}) {
    const audio = makeAudio({ muted, musicVolume });
    if (master !== undefined) audio.manager.setMasterVolume(master);
    const game = makePhaserGame();
    const { bridge, sdk } = makeBridge();
    await bridge.start({ game, audio: audio.manager });
    const music = audio.sounds.sounds[0];
    if (alreadyPaused) game.pause(); // some other system pauses the game first
    const base = { pauseCalls: game.pauseCalls, resumeCalls: game.resumeCalls, pauseEvents: game.pauseEvents, resumeEvents: game.resumeEvents };
    const expectedMusic = () => audio.manager.getEffectiveVolume('music', CUES['emmy-hustle-theme'].volume);
    return { ...audio, game, bridge, sdk, music, base, expectedMusic, volumeBefore: music.volume, masterBefore: audio.manager.masterVolume };
  }

  // The audio side of "paused by Vatar": silent, one track, never stopped, never restarted.
  const assertSilent = (c) => {
    assert.equal(c.manager.masterVolume, 0, 'master is ducked');
    assert.equal(c.music.volume, 0, 'the theme is silent');
    assert.equal(c.music.playing, true, 'but not stopped');
    assert.equal(c.sounds.sounds.length, 1, 'one track');
    assert.equal(c.music.playCalls, 1, 'not restarted');
  };
  // The audio side of "back to normal": the exact earlier levels, same single track.
  const assertRestored = (c) => {
    assert.equal(c.manager.masterVolume, c.masterBefore, 'master is back to what it was');
    assert.equal(c.music.volume, c.volumeBefore, 'the theme is back to its exact earlier volume');
    assert.equal(c.sounds.sounds.length, 1);
    assert.equal(c.music.playCalls, 1);
    assert.deepEqual(c.manager.playMusic('emmy-hustle-theme'), { ok: true, reason: REASON.ALREADY_CURRENT });
    assert.equal(c.sounds.sounds.length, 1, 'asking for the theme again does not layer it');
  };

  test('game running -> Vatar pause -> Vatar resume: Vatar pauses the game, owns that pause, and undoes it', async () => {
    const c = await rig();
    assert.equal(c.game.isPaused, false);
    assert.ok(c.volumeBefore > 0);

    c.sdk.fire('pause');
    assert.equal(c.game.isPaused, true);
    assert.equal(c.game.pauseCalls, c.base.pauseCalls + 1);
    assert.equal(c.game.pauseEvents, c.base.pauseEvents + 1);
    assert.equal(c.bridge.getState().paused, true);
    assert.equal(c.bridge.getState().ownsGamePause, true, 'Vatar is the one holding the pause');
    assertSilent(c);

    c.sdk.fire('resume');
    assert.equal(c.game.isPaused, false);
    assert.equal(c.game.resumeCalls, c.base.resumeCalls + 1);
    assert.equal(c.game.resumeEvents, c.base.resumeEvents + 1);
    assert.equal(c.bridge.getState().paused, false);
    assert.equal(c.bridge.getState().ownsGamePause, false);
    assertRestored(c);
  });

  test('game already paused -> Vatar pause -> Vatar resume: the game stays paused, because Vatar did not pause it', async () => {
    const c = await rig({ alreadyPaused: true });
    assert.equal(c.game.isPaused, true);

    c.sdk.fire('pause');
    assert.equal(c.game.pauseCalls, c.base.pauseCalls, 'Vatar did not call game.pause() on a game that was already paused');
    assert.equal(c.game.isPaused, true);
    assert.equal(c.bridge.getState().paused, true, "Vatar's own pause is still tracked");
    assert.equal(c.bridge.getState().ownsGamePause, false, 'but it does not own the game pause');
    assertSilent(c); // the audio is still Vatar's to silence

    c.sdk.fire('resume');
    assert.equal(c.game.resumeCalls, c.base.resumeCalls, 'Vatar never called game.resume()');
    assert.equal(c.game.resumeEvents, c.base.resumeEvents);
    assert.equal(c.game.isPaused, true, 'the game is STILL paused: whoever paused it first decides when it resumes');
    assert.equal(c.bridge.getState().paused, false);
    assertRestored(c);

    c.game.resume(); // the other system finally lets go: that still works
    assert.equal(c.game.isPaused, false);
  });

  test('already paused, many Vatar rounds: the other system\'s pause is never lost', async () => {
    const c = await rig({ alreadyPaused: true });
    for (let i = 0; i < 4; i += 1) {
      c.sdk.fire('pause');
      c.sdk.fire('resume');
      assert.equal(c.game.isPaused, true, `round ${i + 1}`);
    }
    assert.equal(c.game.pauseCalls, c.base.pauseCalls);
    assert.equal(c.game.resumeCalls, c.base.resumeCalls);
    assertRestored(c);
  });

  test('something else resumed the game while Vatar held it: Vatar does not call resume() again', async () => {
    const c = await rig();
    c.sdk.fire('pause');
    assert.equal(c.bridge.getState().ownsGamePause, true);
    c.game.resume(); // another system resumes it
    assert.equal(c.game.isPaused, false);
    const resumesSoFar = c.game.resumeCalls;

    c.sdk.fire('resume');
    assert.equal(c.game.resumeCalls, resumesSoFar, 'nothing left for Vatar to undo');
    assert.equal(c.game.isPaused, false);
    assert.equal(c.bridge.getState().ownsGamePause, false);
    assertRestored(c);
  });

  test('repeated Vatar pause callbacks: one pause, one owner, and the original volume still comes back', async () => {
    for (const alreadyPaused of [false, true]) {
      const c = await rig({ alreadyPaused });
      for (let i = 0; i < 4; i += 1) c.sdk.fire('pause');
      assert.equal(c.game.pauseCalls, c.base.pauseCalls + (alreadyPaused ? 0 : 1), `alreadyPaused=${alreadyPaused}`);
      assert.equal(c.game.pauseEvents, c.base.pauseEvents + (alreadyPaused ? 0 : 1));
      assert.equal(c.bridge.getState().ownsGamePause, !alreadyPaused);
      assertSilent(c);

      c.sdk.fire('resume'); // ONE resume undoes the lot, and restores 1, not the ducked 0
      assert.equal(c.game.isPaused, alreadyPaused);
      assert.equal(c.game.resumeCalls, c.base.resumeCalls + (alreadyPaused ? 0 : 1));
      assertRestored(c);
    }
  });

  test('repeated Vatar resume callbacks (and a resume with no pause): nothing extra happens', async () => {
    for (const alreadyPaused of [false, true]) {
      const c = await rig({ alreadyPaused });
      c.sdk.fire('resume'); // no pause yet
      assert.equal(c.game.resumeCalls, c.base.resumeCalls);
      assert.equal(c.game.isPaused, alreadyPaused);
      assertRestored(c);

      c.sdk.fire('pause');
      c.sdk.fire('resume');
      c.sdk.fire('resume');
      c.sdk.fire('resume');
      assert.equal(c.game.resumeCalls, c.base.resumeCalls + (alreadyPaused ? 0 : 1), `alreadyPaused=${alreadyPaused}`);
      assert.equal(c.game.isPaused, alreadyPaused);
      assertRestored(c);
    }
  });

  test('audio already muted before Vatar pause: it stays muted through pause and resume, and unmuting then restores the real level', async () => {
    for (const alreadyPaused of [false, true]) {
      const c = await rig({ muted: true, alreadyPaused });
      assert.equal(c.volumeBefore, 0, 'muted before Vatar does anything');

      c.sdk.fire('pause');
      assert.equal(c.manager.masterVolume, 0);
      assert.equal(c.music.volume, 0);
      assert.equal(c.game.isPaused, true);

      c.sdk.fire('resume');
      assert.equal(c.manager.masterVolume, 1, 'master is back, even though the player is muted');
      assert.equal(c.music.volume, 0, "the player's mute still holds");
      assert.equal(c.game.isPaused, alreadyPaused);
      assert.equal(c.sounds.sounds.length, 1);
      assert.equal(c.music.playCalls, 1);

      c.prefs.audioMuted = false; // the player unmutes
      c.manager.onSettingsChanged();
      assert.ok(c.expectedMusic() > 0);
      assert.equal(c.music.volume, c.expectedMusic(), 'the real level, not a stuck 0');
    }
  });

  test('the original audio volume is restored exactly, even with non-default sliders and a non-default master', async () => {
    for (const alreadyPaused of [false, true]) {
      const c = await rig({ alreadyPaused, musicVolume: 0.35, master: 0.5 });
      assert.equal(c.masterBefore, 0.5);
      assert.equal(c.volumeBefore, c.expectedMusic());
      assert.ok(c.volumeBefore > 0 && c.volumeBefore < 0.2);

      c.sdk.fire('pause');
      c.sdk.fire('pause');
      assertSilent(c);
      c.sdk.fire('resume');

      assert.equal(c.manager.masterVolume, 0.5, 'the earlier master of 0.5, not 1 and not 0');
      assert.equal(c.music.volume, c.volumeBefore);
      assert.equal(c.game.isPaused, alreadyPaused);
      assertRestored(c);
    }
  });

  test('the tab being hidden is a different switch: Vatar still pauses and resumes its own pause, and never touches the loop', async () => {
    const c = await rig();
    c.game.hideTab(); // the browser pauses the game loop; game.isPaused stays false
    assert.equal(c.game.isPaused, false);

    c.sdk.fire('pause');
    assert.equal(c.game.isPaused, true, 'Vatar still pauses (otherwise the game would run on when the tab returns)');
    assert.equal(c.bridge.getState().ownsGamePause, true);
    c.sdk.fire('resume');
    assert.equal(c.game.isPaused, false);
    assert.equal(c.game.loop.paused, true, "the browser's own pause is untouched");
    assert.equal(c.game.loop.touched, 0, 'Vatar never calls the loop');
    assertRestored(c);
  });

  test('stop() releases only what Vatar holds: it resumes a game it paused, and leaves one it did not', async () => {
    const mine = await rig();
    mine.sdk.fire('pause');
    mine.bridge.stop();
    assert.equal(mine.game.isPaused, false);
    assertRestored(mine);

    const theirs = await rig({ alreadyPaused: true });
    theirs.sdk.fire('pause');
    theirs.bridge.stop();
    assert.equal(theirs.game.isPaused, true);
    assert.equal(theirs.game.resumeCalls, theirs.base.resumeCalls);
    assertRestored(theirs);
  });

  test('a game.pause() that throws leaves nothing owned, so the later resume calls nothing', async () => {
    const audio = makeAudio();
    const game = makePhaserGame({ throwOnPause: true });
    const { bridge, sdk } = makeBridge();
    await bridge.start({ game, audio: audio.manager });
    sdk.fire('pause');
    assert.equal(bridge.getState().ownsGamePause, false);
    sdk.fire('resume');
    assert.equal(game.resumeCalls, 0);
    assert.equal(audio.manager.masterVolume, 1);
  });
});

describe('pausing in the middle of a mission', () => {
  let savedWindow;
  let hadWindow;

  beforeEach(() => {
    mock.method(console, 'warn', () => {});
    mock.method(console, 'error', () => {});
    hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
    savedWindow = globalThis.window;
    globalThis.window = { localStorage: new MemoryStorage({}) };
    gameState.removeAllListeners();
    gameState.hydrate({ money: ECONOMY.startMoney, collectedCoins: {} });
  });
  afterEach(() => {
    mock.restoreAll();
    if (hadWindow) globalThis.window = savedWindow;
    else delete globalThis.window;
  });

  test('a Vatar pause in the middle of a mission changes nothing about the mission or the save, whether the game was running or already paused', async () => {
    for (const alreadyPaused of [false, true]) {
      const storage = storageWith();
      const game = launch(storage);
      accept(game, FIRST_DELIVERY);
      assert.equal(game.state(FIRST_DELIVERY.id), 'pickup');

      const audio = makeAudio();
      const phaser = makePhaserGame();
      if (alreadyPaused) phaser.pause();
      const { bridge, sdk } = makeBridge();
      await bridge.start({ game: phaser, audio: audio.manager });
      const music = audio.sounds.sounds[0];
      const volumeBefore = music.volume;
      const saveBefore = storage.data.get(SAVE_KEYS.main);
      const writesBefore = storage.writesTo(SAVE_KEYS.main);
      const moneyBefore = gameState.money;

      sdk.fire('pause');
      assert.equal(game.state(FIRST_DELIVERY.id), 'pickup', 'a pause does not advance the mission');
      assert.equal(phaser.isPaused, true);
      assert.equal(music.volume, 0);
      sdk.fire('resume');

      // Phaser state: only a game Vatar paused is resumed. Audio state: exactly as before.
      assert.equal(phaser.isPaused, alreadyPaused, `alreadyPaused=${alreadyPaused}`);
      assert.equal(audio.manager.masterVolume, 1);
      assert.equal(music.volume, volumeBefore);
      assert.equal(audio.sounds.sounds.length, 1);
      assert.equal(music.playCalls, 1, 'the music was not restarted');
      // Mission and save state: untouched.
      assert.equal(game.state(FIRST_DELIVERY.id), 'pickup', 'the mission was not restarted or advanced');
      assert.equal(storage.data.get(SAVE_KEYS.main), saveBefore, 'the save is byte-for-byte the same');
      assert.equal(storage.writesTo(SAVE_KEYS.main), writesBefore, 'nothing was written');
      assert.equal(gameState.money, moneyBefore);

      game.at(pick(FIRST_DELIVERY));
      assert.equal(game.state(FIRST_DELIVERY.id), 'deliver');
      game.at(cust(FIRST_DELIVERY));
      game.waitDone();
      assert.equal(game.moneyEvents.length, 1, 'paid exactly once');
      assert.equal(game.state(FIRST_DELIVERY.id), 'available');
      game.close();
      gameState.removeAllListeners();
      gameState.hydrate({ money: ECONOMY.startMoney, collectedCoins: {} });
    }
  });
});

/* ---------------------------------------------------------------- theme */

describe('theme', () => {
  test('the theme from init() is stored, and onTheme updates it', async () => {
    const { bridge, sdk } = makeBridge();
    const heard = [];
    bridge.onChange((kind, state) => heard.push([kind, state.theme]));
    await bridge.start({});
    assert.equal(bridge.theme, 'dark');

    sdk.fire('theme', 'light');
    assert.equal(bridge.theme, 'light');
    assert.equal(bridge.getState().theme, 'light');
    sdk.fire('theme', 'dark');
    assert.equal(bridge.theme, 'dark');
    assert.deepEqual(heard, [['ready', 'dark'], ['theme', 'light'], ['theme', 'dark']]);
  });

  test('anything that is not "dark" or "light" is ignored and the stored theme stays', async () => {
    const { bridge, sdk } = makeBridge();
    await bridge.start({});
    for (const bad of ['blue', '', undefined, null, 1, {}, 'DARK']) sdk.fire('theme', bad);
    assert.equal(bridge.theme, 'dark');
  });

  test('a theme change does not pause, silence or touch the game', async () => {
    const audio = makeAudio();
    const game = makePhaserGame();
    const { bridge, sdk } = makeBridge();
    await bridge.start({ game, audio: audio.manager });
    sdk.fire('theme', 'light');
    assert.equal(game.pauseCalls + game.resumeCalls, 0);
    assert.equal(audio.manager.masterVolume, 1);
    assert.equal(bridge.getState().paused, false);
  });

  test('a theme change that arrives before init() answers is kept until init says otherwise, and later changes win', async () => {
    let answer;
    const sdk = makeSdk({ init: () => new Promise((resolve) => (answer = resolve)) });
    const { bridge } = makeBridge({ sdk });
    const started = bridge.start({});
    await flush();
    sdk.fire('theme', 'light');
    assert.equal(bridge.theme, 'light');
    answer(okReply({ theme: 'dark' }));
    await started;
    assert.equal(bridge.theme, 'dark', "init()'s reply is the newer word");
    sdk.fire('theme', 'light');
    assert.equal(bridge.theme, 'light');
  });

  test('an init reply with no theme keeps a theme that was already received', async () => {
    let answer;
    const sdk = makeSdk({ init: () => new Promise((resolve) => (answer = resolve)) });
    const { bridge } = makeBridge({ sdk });
    const started = bridge.start({});
    await flush();
    sdk.fire('theme', 'light');
    answer(okReply({ theme: undefined }));
    await started;
    assert.equal(bridge.theme, 'light');
  });
});

/* --------------------------------------- how it is wired into the page */

describe('wiring: index.html and main.js', () => {
  const html = read('index.html');
  const main = read('src', 'main.js');
  const SDK_URL = 'https://lagoslife.app/sdk/vatar-games-v1.js';

  test('index.html loads the official SDK from its documented URL with one plain, async, optional script tag', () => {
    const tags = html.match(/<script\b[^>]*\bsrc="[^"]*vatar[^"]*"[^>]*><\/script>/gi) ?? [];
    assert.equal(tags.length, 1, 'exactly one SDK tag');
    const tag = tags[0];
    assert.ok(tag.includes(`src="${SDK_URL}"`));
    assert.doesNotMatch(tag, /type=/, 'a classic script: the SDK reads document.currentScript');
    assert.match(tag, /\basync\b/, 'it can never hold up the game');
    assert.match(tag, /\bdata-optional\b/);
    assert.ok(tag.includes(`id="${SDK_ELEMENT_ID}"`), 'the integration module finds the tag by this id');
  });

  test('the SDK tag sits after the start-up guard and before the game module, which stays the one module script', () => {
    const guard = html.indexOf('window.__emmyBootGuard');
    const sdk = html.indexOf(`id="${SDK_ELEMENT_ID}"`);
    const game = html.indexOf('<script type="module" src="/src/main.js"></script>');
    assert.ok(guard > 0 && sdk > guard && game > sdk);
    assert.equal((html.match(/<script type="module"/g) ?? []).length, 1);
  });

  test('the SDK is not copied, bundled or self-hosted anywhere in the game', () => {
    const walk = (dir) =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        if (['node_modules', 'dist', '.git'].includes(entry.name)) return [];
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
    const files = walk(GAME_DIR);
    assert.deepEqual(files.filter((f) => /vatar-games/i.test(path.basename(f))), [], 'no copy of the SDK file');
    // The ONE file allowed to call fetch( is the purchases backend client. It sends the game's own two
    // backend paths to the page's own server and nothing else: it has no web address in it at all and exactly
    // one fetch( call (tests/purchases.test.js also checks what it sends). Every other file keeps the old rule.
    const BACKEND_CLIENT = `${path.sep}src${path.sep}vatar${path.sep}purchases.js`;
    for (const file of files.filter((f) => f.includes(`${path.sep}src${path.sep}`) && f.endsWith('.js'))) {
      const text = fs.readFileSync(file, 'utf8');
      const backendClient = file.endsWith(BACKEND_CLIENT);
      // Only index.html loads the SDK. No source file creates a script tag, fetches it, or imports it.
      assert.doesNotMatch(
        text,
        backendClient ? /createElement\(\s*['"]script['"]|\bimport\(|from\s+['"]https?:/ : /createElement\(\s*['"]script['"]|\bfetch\(|\bimport\(|from\s+['"]https?:/,
        `${file} must not load or embed the SDK`,
      );
      if (backendClient) {
        assert.equal((text.match(/\bfetch\(/g) ?? []).length, 1, 'the backend client has exactly one fetch( call');
        assert.doesNotMatch(text.replace(/\/\/.*$/gm, ''), /https?:\/\//i, 'the backend client names no web address: only same-origin paths');
      }
      if (!file.endsWith(`${path.sep}vatar.js`)) assert.equal(text.includes('lagoslife.app/sdk'), false, `${file} must not name the SDK address`);
    }
    assert.doesNotMatch(read('package.json'), /vatar/i, 'no new dependency');
  });

  test('no Vatar credential or secret appears in the page or any source file', () => {
    const secretish = /(vatar|vatarverse|lagos[-_ ]?life)[\w-]{0,20}(secret|api[-_]?key|private[-_]?key|signing)|client[-_]?secret|import\.meta\.env\.VITE_VATAR/i;
    const sources = [['index.html'], ['src', 'main.js'], ['src', 'vatar', 'vatar.js']];
    for (const parts of sources) assert.doesNotMatch(read(...parts), secretish, parts.join('/'));
  });

  test('the integration module imports nothing (no scenes, missions, saves or Phaser)', () => {
    assert.doesNotMatch(read('src', 'vatar', 'vatar.js'), /^\s*import\s/m);
  });

  test('main.js starts Vatar after the game and audio exist, inside a guard, without waiting for it', () => {
    const game = main.indexOf('new Phaser.Game(');
    const attach = main.indexOf('audio.attach(game)');
    const start = main.indexOf('vatar.start(');
    assert.ok(game > 0 && attach > game && start > attach, 'game, then audio, then Vatar');
    assert.match(main, /try\s*\{\s*vatar\.start\(\{ game, audio \}\);\s*\}\s*catch/);
    assert.doesNotMatch(main, /await\s+vatar|vatar\.start\([^)]*\)\s*\.then/, 'start-up never waits for Vatar');
    assert.match(main, /scene: \[BootScene, IntroScene, GameScene\]/, 'the scene list and order are unchanged');
  });

  test('scenes do not talk to Vatar, so a scene restart can never register a second set of callbacks', () => {
    for (const file of ['BootScene.js', 'IntroScene.js', 'GameScene.js']) {
      assert.doesNotMatch(read('src', 'scenes', file), /vatar/i, file);
    }
  });

  // The start-up guard is the small classic script in index.html. Run the REAL one in a sandbox and
  // feed it failed script loads.
  describe('the start-up guard and a failed SDK download', () => {
    function runGuard() {
      const guardSource = /<script>\s*(\(function \(\) \{[\s\S]*?window\.__emmyBootGuard[\s\S]*?)<\/script>/.exec(html)?.[1];
      assert.ok(guardSource, 'found the guard script');
      const texts = { 'data-fatal-label': 'FATAL', 'data-fatal-detail': 'fatal detail', 'data-late-label': 'LATE', 'data-late-detail': 'late detail' };
      const part = () => ({ textContent: '', hidden: true, addEventListener() {}, removeEventListener() {} });
      const parts = { label: part(), detail: part(), percent: part(), reload: part() };
      const root = {
        attrs: { 'data-phase': 'starting' },
        setAttribute(name, value) {
          this.attrs[name] = value;
        },
        getAttribute: (name) => texts[name] ?? null,
        querySelector(selector) {
          if (selector.includes('reload')) return parts.reload;
          if (selector.includes('label')) return parts.label;
          if (selector.includes('detail')) return parts.detail;
          if (selector.includes('percent')) return parts.percent;
          return null;
        },
      };
      const listeners = [];
      const win = {
        location: { origin: 'https://game.emmystack01.com' },
        addEventListener: (type, fn, capture) => listeners.push({ type, fn, capture }),
        removeEventListener() {},
      };
      vm.runInNewContext(guardSource, { document: { getElementById: (id) => (id === 'boot-screen' ? root : null) }, window: win, setTimeout: () => 1, clearTimeout() {} });
      const onError = listeners.find((l) => l.type === 'error' && l.capture === true)?.fn;
      assert.equal(typeof onError, 'function', 'the guard listens for failed resources');
      return { root, fail: (target) => onError({ target }) };
    }

    test('a failed optional script (the Vatar SDK) does NOT show the "game could not start" screen', () => {
      const { root, fail } = runGuard();
      fail({ tagName: 'SCRIPT', hasAttribute: (name) => name === 'data-optional' });
      assert.equal(root.attrs['data-phase'], 'starting');
    });

    test('a failed game script still does', () => {
      const { root, fail } = runGuard();
      fail({ tagName: 'SCRIPT', hasAttribute: () => false });
      assert.equal(root.attrs['data-phase'], 'fatal');
    });

    test('a failed script that cannot say whether it is optional still does (the safe default)', () => {
      const { root, fail } = runGuard();
      fail({ tagName: 'SCRIPT' });
      assert.equal(root.attrs['data-phase'], 'fatal');
    });
  });
});

/* ----------------------------------- contract with the real Phaser */

// The tests above use a fake Phaser game. This reads the REAL installed Phaser source and checks the three
// facts the ownership rule depends on, so a Phaser upgrade that changes them fails here instead of in
// production. It is skipped (not passed) if Phaser's source is not installed.
describe('[contract] the installed Phaser still works the way the ownership rule assumes', () => {
  const gameJs = path.join(GAME_DIR, 'node_modules', 'phaser', 'src', 'core', 'Game.js');
  const have = fs.existsSync(gameJs);
  const source = have ? fs.readFileSync(gameJs, 'utf8').replace(/\r\n/g, '\n') : '';
  const body = (name, args = '') => new RegExp(`\\n    ${name}: function \\(${args}\\)\\n    \\{([\\s\\S]*?)\\n    \\},`).exec(source)?.[1] ?? null;

  test('game.pause() and game.resume() set and clear one shared isPaused flag, and emit only on a real change', { skip: !have && 'Phaser source not installed' }, () => {
    const pause = body('pause');
    const resume = body('resume');
    assert.ok(pause && resume, 'found Game.pause and Game.resume');
    assert.match(pause, /var wasPaused = this\.isPaused;[\s\S]*this\.isPaused = true;[\s\S]*if \(!wasPaused\)[\s\S]*Events\.PAUSE/);
    assert.match(resume, /var wasPaused = this\.isPaused;[\s\S]*this\.isPaused = false;[\s\S]*if \(wasPaused\)[\s\S]*Events\.RESUME/);
    assert.match(source, /this\.isPaused = false;/, 'isPaused starts false');
  });

  test('the game step is skipped while isPaused is true', { skip: !have && 'Phaser source not installed' }, () => {
    assert.match(body('step', 'time, delta'), /if \(this\.isPaused\)\s*\{\s*return;/);
  });

  test('tab hidden / window blur use the game loop, not isPaused', { skip: !have && 'Phaser source not installed' }, () => {
    for (const [name, call] of [['onHidden', 'this.loop.pause()'], ['onVisible', 'this.loop.resume()'], ['onBlur', 'this.loop.blur()'], ['onFocus', 'this.loop.focus()']]) {
      const text = body(name);
      assert.ok(text, `found Game.${name}`);
      assert.ok(text.includes(call), `Game.${name} calls ${call}`);
      assert.equal(text.includes('isPaused'), false, `Game.${name} does not touch isPaused`);
    }
  });

  test('the integration reads game.isPaused and never calls the loop', () => {
    const code = read('src', 'vatar', 'vatar.js').replace(/\/\/.*$/gm, ''); // code only, comments removed
    assert.match(code, /game\.isPaused/);
    assert.doesNotMatch(code, /\.loop\b/);
  });
});
