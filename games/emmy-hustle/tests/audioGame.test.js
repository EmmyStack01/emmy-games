// Stage 5: the game's side of the audio layer (src/audio/gameAudio.js and the cue table).
//
// MOCK-BASED. These run against fake scenes, loaders and sound managers (tests/support/fakeSound.js),
// not real Phaser. They prove what the game code asks for; the real-browser checks are the manual
// ones in the delivery notes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { MemoryStorage } from './support/memoryStorage.js';
import { makeFakeGame } from './support/fakeSound.js';
import { Settings } from '../src/state/Settings.js';
import { AudioManager, REASON } from '../src/audio/AudioManager.js';
import { CUES, CHANNELS } from '../src/audio/cues.js';
import { MUSIC_CUE, COIN_CUES, audioAssets, playSfx, playCoin, resetCoinCycle, loadGameAudio, resetFailedAudio } from '../src/audio/gameAudio.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');
const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
const EVENTS = { FILE_COMPLETE: 'filecomplete', FILE_LOAD_ERROR: 'loaderror', COMPLETE: 'complete' };

function withManager({ locked = false, cacheHas, now = () => 1000 } = {}, fn) {
  resetFailedAudio(); // the loader remembers failed files for the page session; every test starts clean
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const previous = globalThis.window;
  globalThis.window = { localStorage: new MemoryStorage({}) };
  const game = makeFakeGame({ locked, cacheHas: cacheHas ?? audioAssets().map((a) => a.key) });
  const manager = new AudioManager({ settings: new Settings(), now });
  assert.equal(manager.attach(game), true);
  try {
    return fn({ manager, game, sm: game.sound });
  } finally {
    manager.detach();
    if (hadWindow) globalThis.window = previous;
    else delete globalThis.window;
  }
}

// A stand-in for scene.load / scene.cache: records what is queued and lets a test fire loader events.
function fakeScene({ cached = [] } = {}) {
  const loader = new EventEmitter();
  loader.queued = [];
  loader.started = 0;
  loader.audio = (key, url) => loader.queued.push({ key, url });
  loader.start = () => { loader.started += 1; };
  loader.off = loader.removeListener.bind(loader);
  return { load: loader, cache: { audio: { get: (key) => (cached.includes(key) ? {} : undefined) } } };
}

/* ------------------------------------------------------------ the cue table */

test('[mock] the cue table matches the agreed effects: coin x3, offer, accept, pickup, reward, tap, one music loop', () => {
  assert.equal(CUES[MUSIC_CUE].channel, CHANNELS.MUSIC);
  assert.deepEqual(COIN_CUES, ['coin-a', 'coin-b', 'coin-c']);
  const effects = Object.entries(CUES).filter(([, cue]) => cue.channel === CHANNELS.SFX).map(([id]) => id);
  assert.deepEqual(effects, ['coin-a', 'coin-b', 'coin-c', 'offer-open', 'mission-accept', 'mission-pickup', 'mission-complete', 'ui-tap']);
  assert.deepEqual(Object.values(CUES).map((c) => c.key), ['music-emmy-hustle-theme', 'sfx-coin-01', 'sfx-coin-02', 'sfx-coin-03', 'sfx-offer-open', 'sfx-mission-accept', 'sfx-mission-pickup', 'sfx-mission-complete', 'sfx-ui-tap']);
});

test('[mock] the music cue loops and the effects do not; the reward sound is one at a time', () => {
  withManager({}, ({ manager, sm }) => {
    assert.equal(manager.playMusic(MUSIC_CUE).reason, REASON.PLAYING);
    assert.equal(manager.playSfx('mission-complete').ok, true);
    const [music, reward] = sm.sounds;
    assert.equal(music.currentConfig.loop, true);
    assert.equal(reward.currentConfig.loop, false);
    assert.equal(manager.playSfx('mission-complete').reason, REASON.LIMIT, 'a second reward sound is not stacked');
  });
});

test('[mock] file names: one .ogg per cue key, under music/ or sfx/, lowercase with hyphens', () => {
  const assets = audioAssets();
  assert.equal(assets.length, 9);
  assert.equal(new Set(assets.map((a) => a.key)).size, 9);
  for (const a of assets) {
    assert.match(a.path, /^assets\/audio\/(music|sfx)\/[a-z0-9-]+\.ogg$/);
    assert.ok(a.path.includes(`/${a.channel === 'music' ? 'music' : 'sfx'}/`));
    assert.ok(a.path.endsWith(`${a.key}.ogg`));
  }
  assert.equal(assets.find((a) => a.key === 'music-emmy-hustle-theme').path, 'assets/audio/music/music-emmy-hustle-theme.ogg');
});

/* ------------------------------------------------------------------ helpers */

test('[mock] playSfx never throws, even if the manager does', () => {
  assert.deepEqual(playSfx('ui-tap', { playSfx() { throw new Error('boom'); } }), { ok: false, reason: REASON.ERROR });
});

test('[mock] coins rotate through the three variations', () => {
  resetCoinCycle();
  const asked = [];
  const manager = { playSfx: (id) => { asked.push(id); return { ok: true, reason: REASON.PLAYING }; } };
  for (let i = 0; i < 7; i += 1) playCoin(manager);
  assert.deepEqual(asked, ['coin-a', 'coin-b', 'coin-c', 'coin-a', 'coin-b', 'coin-c', 'coin-a']);
});

test('[mock] a coin variation whose file is missing is skipped, so a partly supplied set still plays', () => {
  resetCoinCycle();
  const have = new Set(['coin-c']);
  const asked = [];
  const manager = { playSfx: (id) => { asked.push(id); return have.has(id) ? { ok: true, reason: REASON.PLAYING } : { ok: false, reason: REASON.MISSING_ASSET }; } };
  assert.equal(playCoin(manager).ok, true);
  assert.deepEqual(asked, ['coin-a', 'coin-b', 'coin-c']);
  asked.length = 0;
  assert.equal(playCoin(manager).ok, true);
  assert.deepEqual(asked, ['coin-a', 'coin-b', 'coin-c'], 'it tries from the next slot and finds the one that exists');
});

test('[mock] when every coin file is missing, or audio is locked or muted, a coin makes no sound and nothing throws', () => {
  resetCoinCycle();
  assert.equal(playCoin({ playSfx: () => ({ ok: false, reason: REASON.MISSING_ASSET }) }).reason, REASON.MISSING_ASSET);
  let calls = 0;
  const locked = { playSfx: () => { calls += 1; return { ok: false, reason: REASON.LOCKED }; } };
  assert.equal(playCoin(locked).reason, REASON.LOCKED);
  assert.equal(calls, 1, 'a locked refusal stops at once instead of trying every variation');
});

test('[mock] a burst of coins never stacks the same variation, and each plays once', () => {
  resetCoinCycle();
  let now = 1000;
  withManager({ now: () => now }, ({ manager, sm }) => {
    const results = [];
    for (let i = 0; i < 4; i += 1) results.push(playCoin(manager));
    assert.deepEqual(sm.sounds.map((s) => s.key), ['sfx-coin-01', 'sfx-coin-02', 'sfx-coin-03']);
    assert.equal(results[3].reason, REASON.COOLDOWN, 'the fourth coin lands inside the first variation\'s cooldown');
    now += 100;
    assert.equal(playCoin(manager).ok, true);
    assert.equal(sm.sounds.at(-1).key, 'sfx-coin-01');
  });
});

/* ------------------------------------------------------------------- loader */

test('[mock] the loader downloads nothing when the audio layer is not attached (no sound on the device)', () => {
  const scene = fakeScene();
  const manager = new AudioManager({ settings: new Settings() });
  const result = loadGameAudio(scene, { events: EVENTS, manager });
  assert.deepEqual(result.queued, []);
  assert.equal(scene.load.queued.length, 0);
  assert.equal(scene.load.started, 0);
});

test('[mock] the loader queues every audio file once, under the site base, and starts the loader', () => {
  withManager({}, ({ manager }) => {
    const scene = fakeScene();
    const { queued } = loadGameAudio(scene, { events: EVENTS, manager, baseUrl: '/emmy-hustle/' });
    assert.equal(queued.length, 9);
    assert.equal(scene.load.started, 1);
    assert.deepEqual(scene.load.queued[0], { key: 'music-emmy-hustle-theme', url: '/emmy-hustle/assets/audio/music/music-emmy-hustle-theme.ogg' });
    assert.equal(scene.load.queued.at(-1).url, '/emmy-hustle/assets/audio/sfx/sfx-ui-tap.ogg');
    assert.equal(scene.load.listenerCount('filecomplete'), 1);
    assert.equal(scene.load.listenerCount('loaderror'), 1);
  });
});

test('[mock] a base without a trailing slash still gives a correct URL', () => {
  withManager({}, ({ manager }) => {
    const scene = fakeScene();
    loadGameAudio(scene, { events: EVENTS, manager, baseUrl: '/emmy-hustle' });
    assert.equal(scene.load.queued[0].url, '/emmy-hustle/assets/audio/music/music-emmy-hustle-theme.ogg');
  });
});

test('[mock] music is requested only after its file has loaded, never before', () => {
  withManager({ locked: false }, ({ manager, sm }) => {
    const scene = fakeScene();
    loadGameAudio(scene, { events: EVENTS, manager });
    assert.equal(manager.status.requestedMusic, null, 'nothing is requested while the download is still running');
    scene.load.emit('filecomplete', 'sfx-coin-01');
    assert.equal(manager.status.requestedMusic, null, 'an effect finishing does not start music');
    scene.load.emit('filecomplete', 'music-emmy-hustle-theme');
    assert.equal(manager.status.musicPlaying, MUSIC_CUE);
    assert.equal(sm.sounds.length, 1);
  });
});

test('[mock] music that finishes loading while audio is still locked starts once, on unlock', () => {
  withManager({ locked: true }, ({ manager, sm }) => {
    const scene = fakeScene();
    loadGameAudio(scene, { events: EVENTS, manager });
    scene.load.emit('filecomplete', 'music-emmy-hustle-theme');
    assert.equal(manager.status.pendingMusic, true);
    assert.equal(sm.sounds.length, 0, 'nothing is started while locked');
    sm.unlock();
    assert.deepEqual(sm.sounds.map((s) => s.key), ['music-emmy-hustle-theme']);
    assert.equal(sm.sounds[0].currentConfig.loop, true);
  });
});

test('[mock] files that fail are noted once, the rest load, and the game carries on', () => {
  withManager({ locked: false }, ({ manager }) => {
    const scene = fakeScene();
    const notes = [];
    loadGameAudio(scene, { events: EVENTS, manager, log: { info: (m) => notes.push(m) } });
    scene.load.emit('loaderror', { key: 'sfx-coin-02' });
    scene.load.emit('loaderror', { key: 'music-emmy-hustle-theme' });
    assert.doesNotThrow(() => scene.load.emit('complete'));
    assert.equal(notes.length, 1);
    assert.match(notes[0], /sfx-coin-02, music-emmy-hustle-theme/);
    assert.equal(manager.status.requestedMusic, null, 'music that failed to load is never requested');
  });
});

test('[mock] no note at all when everything loads', () => {
  withManager({}, ({ manager }) => {
    const scene = fakeScene();
    const notes = [];
    loadGameAudio(scene, { events: EVENTS, manager, log: { info: (m) => notes.push(m) } });
    scene.load.emit('complete');
    assert.deepEqual(notes, []);
  });
});

test('[mock] files already in the cache are not fetched again, and cached music is requested at once', () => {
  withManager({ locked: false }, ({ manager }) => {
    const scene = fakeScene({ cached: ['music-emmy-hustle-theme', 'sfx-ui-tap'] });
    const { queued } = loadGameAudio(scene, { events: EVENTS, manager });
    assert.equal(queued.length, 7);
    assert.ok(!scene.load.queued.some((f) => f.key === 'music-emmy-hustle-theme'));
    assert.equal(manager.status.musicPlaying, MUSIC_CUE);
  });
  withManager({ locked: false }, ({ manager }) => {
    const all = audioAssets().map((a) => a.key);
    const scene = fakeScene({ cached: all });
    assert.deepEqual(loadGameAudio(scene, { events: EVENTS, manager }).queued, []);
    assert.equal(scene.load.started, 0, 'nothing to download, so the loader is not started');
    assert.equal(manager.status.musicPlaying, MUSIC_CUE);
  });
});

test('[mock] dispose removes the loader listeners and stops the music', () => {
  withManager({ locked: false }, ({ manager, sm }) => {
    const scene = fakeScene();
    const loaded = loadGameAudio(scene, { events: EVENTS, manager });
    scene.load.emit('filecomplete', 'music-emmy-hustle-theme');
    assert.equal(sm.sounds.length, 1);
    loaded.dispose();
    assert.equal(scene.load.listenerCount('filecomplete') + scene.load.listenerCount('loaderror') + scene.load.listenerCount('complete'), 0);
    assert.equal(manager.status.musicPlaying, null);
    assert.equal(sm.sounds[0].destroyed, true);
  });
});

test('[mock] regression: with every file already cached, dispose still stops the music', () => {
  withManager({ locked: false }, ({ manager, sm }) => {
    const scene = fakeScene({ cached: audioAssets().map((a) => a.key) });
    const loaded = loadGameAudio(scene, { events: EVENTS, manager });
    assert.deepEqual(loaded.queued, []);
    assert.equal(scene.load.started, 0);
    assert.equal(manager.status.musicPlaying, MUSIC_CUE, 'cached music starts at once');
    assert.equal(sm.sounds.length, 1);
    assert.doesNotThrow(() => loaded.dispose());
    assert.equal(manager.status.musicPlaying, null, 'scene shutdown stops the music');
    assert.equal(sm.sounds[0].destroyed, true);
    assert.doesNotThrow(() => loaded.dispose(), 'a second dispose is harmless');
  });
});

test('[mock] dispose never throws into scene shutdown, even if stopping the music fails', () => {
  withManager({}, ({ manager }) => {
    const failing = Object.create(manager);
    failing.stopMusic = () => { throw new Error('boom'); };
    const cached = audioAssets().map((a) => a.key);
    assert.doesNotThrow(() => loadGameAudio(fakeScene({ cached }), { events: EVENTS, manager: failing }).dispose());
    assert.doesNotThrow(() => loadGameAudio(fakeScene(), { events: EVENTS, manager: failing }).dispose());
  });
});

test('[mock] a file that failed is not requested or logged again when the scene starts again', () => {
  withManager({ locked: false }, ({ manager }) => {
    const notes = [];
    const log = { info: (m) => notes.push(m) };

    const first = fakeScene();
    loadGameAudio(first, { events: EVENTS, manager, log });
    first.load.emit('loaderror', { key: 'sfx-coin-02' });
    first.load.emit('filecomplete', 'music-emmy-hustle-theme'); // the music had finished downloading by the time the scene restarts
    first.load.emit('complete');
    assert.equal(notes.length, 1);

    // Same page session, the scene starts again: the missing file is left alone and nothing is repeated.
    const second = fakeScene();
    const { queued } = loadGameAudio(second, { events: EVENTS, manager, log });
    assert.equal(queued.length, 8);
    assert.ok(!second.load.queued.some((f) => f.key === 'sfx-coin-02'));
    second.load.emit('complete');
    assert.equal(notes.length, 1, 'no second note for a file already reported');
  });
});

test('[mock] when every file is known to be missing, a restarted scene downloads nothing and shutdown is still clean', () => {
  withManager({ locked: false }, ({ manager }) => {
    const first = fakeScene();
    loadGameAudio(first, { events: EVENTS, manager, log: { info() {} } });
    for (const { key } of audioAssets()) first.load.emit('loaderror', { key });
    first.load.emit('complete');

    const second = fakeScene();
    const loaded = loadGameAudio(second, { events: EVENTS, manager, log: { info() { assert.fail('must not log'); } } });
    assert.deepEqual(loaded.queued, []);
    assert.equal(second.load.started, 0);
    assert.equal(second.load.queued.length, 0);
    assert.doesNotThrow(() => loaded.dispose());
  });
});

test('[mock] all failures in one run share one note (a failure with no key is shown as unknown), and startup is never affected', () => {
  withManager({ locked: false }, ({ manager }) => {
    const notes = [];
    const scene = fakeScene();
    assert.doesNotThrow(() => loadGameAudio(scene, { events: EVENTS, manager, log: { info: (m) => notes.push(m) } }));
    scene.load.emit('loaderror', { key: 'sfx-ui-tap' });
    scene.load.emit('loaderror', undefined);
    scene.load.emit('complete');
    assert.equal(notes.length, 1);
    assert.match(notes[0], /sfx-ui-tap, unknown/);
  });
});

/* ------------------------------------------------------------ source rules */

test('[source] gameAudio.js has no Phaser import, no browser listeners and no AudioContext or unlock code', () => {
  const source = strip(read('src/audio/gameAudio.js'));
  assert.doesNotMatch(source, /from 'phaser'/);
  assert.doesNotMatch(source, /addEventListener|\bdocument\b|\bwindow\b|AudioContext|\.resume\(|\.suspend\(|\.unlock\(|pauseOnBlur/);
  assert.doesNotMatch(source, /setTimeout|setInterval|requestAnimationFrame/);
});

test('[source] the title screen and GameScene load the audio; the boot step, the title overlay, the mascot preview and the pages stay audio-free', () => {
  const game = strip(read('src/scenes/GameScene.js'));
  assert.match(game, /import \{ loadGameAudio \} from '\.\.\/audio\/gameAudio\.js'/);
  assert.match(game, /loadGameAudio\(this, \{ events: Phaser\.Loader\.Events, baseUrl: import\.meta\.env\.BASE_URL \}\)/);
  assert.match(game, /this\.audioLoader\.dispose\(\)/);
  // The title screen starts the theme (the one deliberate audio use outside the game scene). It stops
  // listening on shutdown but leaves the music playing, so the theme carries on into the game.
  const intro = strip(read('src/scenes/IntroScene.js'));
  assert.match(intro, /import \{ loadGameAudio \} from '\.\.\/audio\/gameAudio\.js'/);
  assert.match(intro, /loadGameAudio\(this, \{ events: Phaser\.Loader\.Events, baseUrl: import\.meta\.env\.BASE_URL, stopMusicOnDispose: false \}\)/);
  assert.match(intro, /this\.audioLoader\.dispose\(\)/);
  assert.doesNotMatch(intro, /stopMusic\(|AudioManager|audio\/cues|load\.audio/, 'the title screen never stops or controls the music itself');
  for (const file of ['src/scenes/BootScene.js', 'src/ui/BootScreen.js', 'src/ui/IntroScreen.js', 'src/art/mascot/preview.js', 'mascot-preview.html', 'index.html']) {
    assert.doesNotMatch(read(file), /gameAudio|audio\/|load\.audio|AudioManager/, `${file} must stay audio-free`);
  }
});

test('[source] only the expected files use gameAudio.js', () => {
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  const users = walk(path.join(ROOT, 'src'))
    .filter((f) => f.endsWith('.js') && !f.endsWith(`${path.sep}audio${path.sep}gameAudio.js`))
    .filter((f) => /audio\/gameAudio\.js/.test(fs.readFileSync(f, 'utf8')))
    .map((f) => path.relative(ROOT, f).split(path.sep).join('/'))
    .sort();
  assert.deepEqual(users, ['src/missions/MissionSystem.js', 'src/scenes/GameScene.js', 'src/scenes/IntroScene.js', 'src/systems/Coins.js', 'src/ui/SettingsPanel.js']);
});
