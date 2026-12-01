// Emmy's Hustle official music: "Emmy_Hustle_Loop_v4_96bpm.ogg" (96 BPM), key music-emmy-hustle-theme.
// It plays on the title screen and carries on through the game, looping, as the one music track.
//
// REAL: the music file on disk, the register and its evidence, the cue table, the shared AudioManager,
// Settings, the game's audio loader, the real IntroScene (title screen), the real settings panel on it,
// and the game source read as text.
// FAKED: Phaser's scene, sound manager and loader, and the page (the usual stand-ins in tests/support).
// The game scene is represented by the exact audio call GameScene makes (a source test pins that call),
// because building the whole game world is not needed to prove the music hand-over.
// MOCK-BASED: this proves what the game asks Phaser to do (one looping track, at the right volume, after
// unlock, never duplicated, cleaned up) and that the file is a sample-exact loop. It does not prove how it
// sounds or that a real browser or phone plays it: that stays a manual check.

import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import Phaser from 'phaser';
import audio, { AudioManager } from '../src/audio/AudioManager.js';
import settings, { Settings, DEFAULT_MUSIC_VOLUME, DEFAULT_SFX_VOLUME } from '../src/state/Settings.js';
import IntroScene from '../src/scenes/IntroScene.js';
import { CUES } from '../src/audio/cues.js';
import { MUSIC_CUE, audioAssets, loadGameAudio, playSfx, resetFailedAudio } from '../src/audio/gameAudio.js';
import { CHARACTER } from '../src/config.js';
import { BOOT_ACTIVE_CLASS } from '../src/ui/BootScreen.js';
import { readRegister, isOggVorbis } from '../tools/audio-tool.mjs';
import { installFakeDom } from './support/fakeDom.js';
import { makeFakeGame } from './support/fakeSound.js';
import { makeWorldScene } from './support/fakeWorldScene.js';
import { MemoryStorage } from './support/memoryStorage.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MUSIC_KEY = 'music-emmy-hustle-theme';
const SUPPLIED_NAME = 'Emmy_Hustle_Loop_v4_96bpm.ogg';
const MUSIC_FILE = path.join(ROOT, 'public', 'assets', 'audio', 'music', `${MUSIC_KEY}.ogg`);
const EVIDENCE = path.join(ROOT, 'audio-register', 'evidence', MUSIC_KEY);
const SETTINGS_KEY = 'emmys-hustle:settings:v1';
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const near = (a, b) => Math.abs(a - b) < 1e-9;
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');
const MUSIC_LEVEL = CUES[MUSIC_CUE].volume;
const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

// Reads the Ogg Vorbis headers directly (no ffmpeg needed): channels, sample rate, exact length.
function oggInfo(file) {
  const buf = fs.readFileSync(file);
  const idPage = buf.indexOf('OggS');
  const payload = idPage + 27 + buf[idPage + 26];
  assert.equal(buf.toString('latin1', payload + 1, payload + 7), 'vorbis');
  const channels = buf[payload + 11];
  const sampleRate = buf.readUInt32LE(payload + 12);
  let page = buf.length - 4;
  while (page >= 0 && !(buf.toString('latin1', page, page + 4) === 'OggS' && buf[page + 5] & 0x04)) page -= 1; // the last page has the end flag
  assert.ok(page >= 0, 'no final Ogg page');
  const samples = Number(buf.readBigUInt64LE(page + 6));
  return { channels, sampleRate, samples, seconds: samples / sampleRate };
}

/* ------------------------------------------------------------ the file and its record */

describe('the official music file, its register entry and its evidence', () => {
  const register = readRegister(ROOT);
  const entry = register.entries[MUSIC_KEY];

  test('the music file exists where the cue table expects it, as stereo 48 kHz OGG Vorbis, small enough for a phone download', () => {
    assert.equal(audioAssets().find((a) => a.channel === 'music').path, `assets/audio/music/${MUSIC_KEY}.ogg`);
    assert.ok(isOggVorbis(MUSIC_FILE));
    const info = oggInfo(MUSIC_FILE);
    assert.equal(info.channels, 2);
    assert.equal(info.sampleRate, 48000);
    assert.ok(fs.statSync(MUSIC_FILE).size < 800 * 1024);
  });

  test('it is a sample-exact loop: exactly 40.0 s, which is 64 beats at 96 BPM, with no encoder padding', () => {
    const info = oggInfo(MUSIC_FILE);
    assert.equal(info.samples, 1920000);
    assert.equal(info.seconds, 40);
    assert.equal(info.seconds * (96 / 60), 64);
  });

  test('it is registered under the new identifier, with the exact filename, tempo, format and audio metadata', () => {
    assert.equal(entry.key, MUSIC_KEY);
    assert.equal(entry.file, `assets/audio/music/${MUSIC_KEY}.ogg`);
    assert.equal(entry.assetName, SUPPLIED_NAME);
    assert.equal(entry.originalFile, SUPPLIED_NAME);
    assert.deepEqual(
      { ...entry.trackDetails, loop: undefined, gameFileBytes: undefined, gameFileLoudnessLUFS: undefined },
      { file: SUPPLIED_NAME, bpm: 96, durationSeconds: 40, beats: 64, format: 'OGG Vorbis', channels: 2, sampleRate: 48000, suppliedBytes: 859316, suppliedNominalBitrate: 192000, suppliedLoudnessLUFS: -15.33, gameFileBytes: undefined, gameFileSamples: 1920000, gameFileLoudnessLUFS: undefined, loop: undefined, use: 'title screen theme and continuous gameplay background music' },
    );
    assert.equal(entry.trackDetails.gameFileBytes, fs.statSync(MUSIC_FILE).size);
    assert.ok(Object.keys(register.entries).every((k) => !/orisun/.test(k)), 'the rejected identifier is gone from the register');
  });

  test('the provenance is recorded as stated: Speechma AI vocals and lyrics, a Claude-made beat, AI-generated, nothing verified', () => {
    assert.equal(entry.aiGenerated, true);
    assert.equal(entry.provenance.vocalsAndLyrics, 'Speechma AI');
    assert.equal(entry.provenance.instrumentalBeat, 'Claude');
    assert.equal(entry.provenance.verified, false);
    assert.match(entry.legal.aiDisclosure, /Speechma AI/);
    assert.match(entry.legal.aiDisclosure, /Claude/);
  });

  test('it does not claim a stock licence or verified third-party terms, and no register field is left as TODO', () => {
    assert.doesNotMatch(`${entry.licenceName} ${entry.licenceUrl} ${entry.sourceUrl}`, /CC0|Creative Commons|Kenney|public domain/i);
    assert.match(entry.licenceName, /No stock or library licence applies, and none is claimed/);
    for (const field of ['commercialUse', 'attribution', 'restrictions', 'modification']) assert.match(entry[field], /^NOT VERIFIED/, field);
    for (const field of ['platformLicence', 'ownershipAssignment']) assert.match(entry.legal[field], /^NOT VERIFIED/, field);
    assert.match(entry.legal.originalitySimilarityRisk, /^Not assessed/);
    const everything = JSON.stringify(entry);
    assert.doesNotMatch(everything, /"TODO/);
  });

  test('the evidence is kept: the untouched supplied file and the owner\'s provenance statement', () => {
    assert.equal(sha256(path.join(EVIDENCE, `original-${SUPPLIED_NAME}`)), 'e5beff8f2aeac1b4acdee61c5674ca1c206881cd2f15fb0c0701aafaccff47d2');
    assert.equal(entry.licenceEvidence, `audio-register/evidence/${MUSIC_KEY}/licence-provenance.txt`);
    const statement = fs.readFileSync(path.join(ROOT, entry.licenceEvidence), 'utf8');
    assert.match(statement, /Speechma AI/);
    assert.match(statement, /Claude/);
    assert.match(statement, /96 BPM/);
    assert.match(statement, /NOT a licence document/);
    assert.match(statement, /nobody has verified/);
  });

  test('its status is a candidate until the owner approves it; an approved entry carries who approved it and when', () => {
    assert.ok(['candidate', 'approved'].includes(entry.status), `unexpected status ${entry.status}`);
    if (entry.status === 'approved') {
      assert.equal(entry.approvedBy, 'EmmyStack01');
      assert.match(entry.approvedOn, /^\d{4}-\d{2}-\d{2}$/);
    } else {
      assert.equal(entry.approvedBy, undefined);
      assert.equal(entry.approvedOn, undefined);
    }
  });

  test('the old identifier is gone from the code and the music folder holds only the new file', () => {
    for (const file of ['src/audio/cues.js', 'src/audio/gameAudio.js', 'src/scenes/IntroScene.js', 'src/scenes/GameScene.js']) assert.doesNotMatch(read(file), /orisun-theme/, file);
    assert.deepEqual(fs.readdirSync(path.join(ROOT, 'public', 'assets', 'audio', 'music')), [`${MUSIC_KEY}.ogg`]);
  });

  test('the music is one looping track that starts low: quieter than every effect at the default settings', () => {
    assert.equal(CUES[MUSIC_CUE].channel, 'music');
    assert.equal(CUES[MUSIC_CUE].key, MUSIC_KEY);
    assert.notEqual(CUES[MUSIC_CUE].loop, false);
    assert.equal(new AudioManager({ settings: new Settings() }).cues.get(MUSIC_CUE).loop, true);
    const musicDefault = MUSIC_LEVEL * DEFAULT_MUSIC_VOLUME;
    assert.ok(near(musicDefault, 0.28));
    for (const cue of Object.values(CUES).filter((c) => c.channel === 'sfx')) {
      assert.ok(musicDefault < cue.volume * DEFAULT_SFX_VOLUME, `${cue.key} is louder than the music at the defaults`);
    }
  });
});

/* ------------------------------------------------- the title screen, the game and the controls */

let fake;
let clock;
let storage;
const closers = [];

beforeEach(() => {
  resetFailedAudio();
  clock = 1000;
  mock.method(performance, 'now', () => clock);
  settings.setAudioMuted(false);
  settings.setMusicVolume(DEFAULT_MUSIC_VOLUME);
  settings.setSfxVolume(DEFAULT_SFX_VOLUME);
  audio.detach();
});
afterEach(() => {
  while (closers.length) closers.pop()();
  audio.detach();
  settings.setAudioMuted(false);
  settings.setMusicVolume(DEFAULT_MUSIC_VOLUME);
  settings.setSfxVolume(DEFAULT_SFX_VOLUME);
  mock.restoreAll();
});

class PhaserLikeEmitter extends EventEmitter {
  once(event, fn, context) {
    return super.once(event, context ? fn.bind(context) : fn);
  }
}

function fakeLoader() {
  const load = new EventEmitter();
  load.queued = [];
  load.started = 0;
  load.audio = (key, url) => load.queued.push({ key, url });
  load.start = () => { load.started += 1; };
  load.off = load.removeListener.bind(load);
  return load;
}

// The real title screen (IntroScene) on stand-ins, with the audio layer attached to a fake game whose
// audio cache starts with `cached` and grows as downloads "finish".
function title({ locked = false, cached = [], noAudio = false } = {}) {
  fake = installFakeDom();
  closers.push(() => fake.restore());
  fake.document.body.classList.add(BOOT_ACTIVE_CLASS);
  storage = new MemoryStorage({});
  Object.assign(fake.window, {
    innerWidth: 393, innerHeight: 800, devicePixelRatio: 2, localStorage: storage, matchMedia: () => ({ matches: false }),
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
  });
  fake.document.addEventListener = () => {};
  fake.document.removeEventListener = () => {};
  const realCreate = fake.document.createElement;
  fake.document.createElement = (tag) => {
    const el = realCreate(tag);
    el.getBoundingClientRect = () => ({ width: 300, height: 300 });
    if (tag === 'canvas') el.getContext = () => ({ clearRect() {}, drawImage() {} });
    return el;
  };

  const cachedKeys = [...cached];
  const game = makeFakeGame({ locked, noAudio, cacheHas: cachedKeys });
  audio.attach(game);
  // Phaser's audio cache emits 'add' (cache, key, data) when a decoded file is put in it (Cache.Events.ADD).
  const cache = { audio: { get: (key) => (cachedKeys.includes(key) ? {} : undefined), events: new EventEmitter() } };

  const scene = new IntroScene();
  const worldScene = makeWorldScene();
  const load = fakeLoader();
  const started = [];
  const textures = new Set(['grass', CHARACTER.sheetKey, 'emmy_idle']);
  Object.assign(scene, {
    zones: worldScene.zones, images: worldScene.images, physics: worldScene.physics, add: worldScene.add, tweens: worldScene.tweens,
    events: new PhaserLikeEmitter(),
    registry: { get: () => undefined, set() {} },
    textures: { exists: (k) => textures.has(k), get: (k) => ({ getSourceImage: () => ({ key: k, width: 64, height: 96 }) }) },
    scale: { width: 393, height: 800, on() {}, off() {} },
    cameras: { main: { setBounds() {}, setZoom() {}, centerOn() {} } },
    scene: { start: (key) => started.push(key) },
    load, cache,
  });

  const sounds = game.sound;
  const t = {
    scene, game, sounds, load, cache, started, storage,
    music: () => sounds.sounds.filter((s) => s.key === MUSIC_KEY),
    playing: () => sounds.sounds.filter((s) => s.key === MUSIC_KEY && s.playing),
    find: (selector) => fake.app.querySelector(selector),
    byId: (id) => fake.document.getElementById(id),
    // Downloads finish: the files reach the audio cache, then the loader announces them.
    finishDownloads(keys = audioAssets().map((a) => a.key), loader = load) {
      for (const key of keys) {
        cachedKeys.push(key);
        cache.audio.events.emit('add', cache.audio, key, {}); // Phaser adds to the cache first ...
        loader.emit('filecomplete', key); // ... then the scene's loader announces the file (if it still has listeners)
      }
      loader.emit('complete');
    },
    shutdownTitle: () => scene.events.emit('shutdown'),
    // What GameScene does for audio when it is created and shut down (the same call; see the source test).
    enterGame() {
      const gameLoad = fakeLoader();
      const gameScene = { load: gameLoad, cache };
      const loader = loadGameAudio(gameScene, { events: Phaser.Loader.Events, baseUrl: '/emmy-hustle/' });
      return { loader, load: gameLoad, shutdown: () => loader.dispose() };
    },
    drag(kind, percent) {
      const input = fake.document.getElementById(`setting-${kind}-volume`);
      input.value = String(percent);
      input.listeners.get('input')?.forEach((fn) => fn({ type: 'input', target: input }));
    },
  };
  closers.push(() => { if (t.scene.screen) t.scene.screen.destroy?.(); });
  return t;
}

describe('[mock] the music starts on the title screen', () => {
  test('the title screen asks for the music in the background and shows the screen without waiting for it', () => {
    const t = title();
    t.scene.create();
    assert.ok(t.find('.intro-play'), 'the Play button is there at once');
    assert.deepEqual(t.started, [], 'the game has not started');
    assert.deepEqual(t.load.queued.find((f) => f.key === MUSIC_KEY), { key: MUSIC_KEY, url: `/emmy-hustle/assets/audio/music/${MUSIC_KEY}.ogg` });
    assert.equal(t.load.started, 1);
    assert.equal(t.music().length, 0, 'nothing plays until the file has arrived');
  });

  test('once the file has arrived (audio already unlocked) the theme plays: one looping sound at cue level x Music slider', () => {
    const t = title({ locked: false });
    t.scene.create();
    t.finishDownloads();
    assert.equal(audio.status.musicPlaying, MUSIC_CUE);
    assert.equal(t.music().length, 1);
    const [music] = t.music();
    assert.equal(music.playing, true);
    assert.equal(music.currentConfig.loop, true, 'the sound is told to loop');
    assert.ok(near(music.currentConfig.volume, MUSIC_LEVEL * DEFAULT_MUSIC_VOLUME));
  });

  test('a failed music download leaves the title screen working, in silence, and the game still starts', () => {
    const t = title();
    t.scene.create();
    t.load.emit('loaderror', { key: MUSIC_KEY });
    t.load.emit('complete');
    assert.equal(t.music().length, 0);
    assert.ok(t.find('.intro-play'));
    t.find('.intro-play').click();
    assert.deepEqual(t.started, ['GameScene']);
  });

  test('a device with no audio gets the same silent, working title screen and downloads nothing', () => {
    const t = title({ noAudio: true });
    t.scene.create();
    assert.equal(t.load.queued.length, 0);
    assert.ok(t.find('.intro-play'));
    t.find('.intro-play').click();
    assert.deepEqual(t.started, ['GameScene']);
  });
});

describe('[mock] browser audio restrictions', () => {
  test('while locked nothing plays and the request waits; the first tap unlocks audio and the theme starts once', () => {
    const t = title({ locked: true });
    t.scene.create();
    t.finishDownloads();
    assert.equal(t.music().length, 0, 'no sound is made while the browser keeps audio locked');
    assert.equal(audio.status.pendingMusic, true);
    t.sounds.unlock();
    assert.equal(t.music().length, 1);
    assert.equal(t.music()[0].playing, true);
    assert.equal(audio.status.pendingMusic, false);
    t.sounds.unlock(); // a second announcement
    assert.equal(t.music().length, 1, 'never a second copy');
  });

  test('pressing Play while still locked keeps one waiting request, and the unlock starts exactly one copy in the game', () => {
    const t = title({ locked: true });
    t.scene.create();
    t.finishDownloads();
    t.find('.intro-play').click();
    t.shutdownTitle();
    const game = t.enterGame();
    assert.equal(t.music().length, 0);
    assert.equal(audio.status.pendingMusic, true);
    t.sounds.unlock();
    assert.equal(t.music().length, 1);
    assert.equal(t.playing().length, 1);
    game.shutdown();
  });
});

describe('[mock] Settings and Play unlock the music the same way', () => {
  for (const control of ['.settings-btn', '.intro-play']) {
    test(`first interaction on ${control}: nothing plays while locked; the unlock Phaser announces starts one copy`, () => {
      const t = title({ locked: true });
      t.scene.create();
      t.finishDownloads(); // file ready before the first interaction
      assert.equal(t.music().length, 0);
      assert.equal(audio.status.pendingMusic, true);
      t.find(control).click(); // the control's own handler neither unlocks nor blocks audio
      t.sounds.unlock(); // what Phaser does on the same touch or click (it listens on the page, not on the button)
      assert.equal(t.music().length, 1);
      assert.equal(t.playing().length, 1);
      assert.equal(audio.status.pendingMusic, false);
    });

    test(`first interaction on ${control} before the file has finished loading: the request is not lost`, () => {
      const t = title({ locked: true });
      t.scene.create();
      t.find(control).click();
      t.sounds.unlock(); // unlocked, but the music is still downloading
      assert.equal(t.music().length, 0);
      t.finishDownloads(); // the file lands after the unlock: it plays at once
      assert.equal(t.music().length, 1);
      assert.equal(t.playing().length, 1);
      assert.equal(t.music()[0].currentConfig.loop, true);
    });
  }

  test('no title-screen control stops the page-level touch, mouse or key events Phaser listens to for the unlock', () => {
    for (const file of ['src/ui/IntroScreen.js', 'src/ui/SettingsPanel.js', 'src/ui/BootScreen.js']) {
      assert.doesNotMatch(strip(read(file)), /stopPropagation|stopImmediatePropagation/, file);
    }
    const phaser = fs.readFileSync(path.join(ROOT, 'node_modules', 'phaser', 'src', 'sound', 'webaudio', 'WebAudioSoundManager.js'), 'utf8');
    for (const event of ['touchstart', 'touchend', 'mousedown', 'mouseup', 'keydown']) assert.match(phaser, new RegExp(`body\\.addEventListener\\('${event}'`));
  });
});

describe('[mock] the music carries on from the title screen into the game', () => {
  test('Play, the title screen shutting down and the game starting never restart, stop or duplicate the music', () => {
    const t = title({ locked: false });
    t.scene.create();
    t.finishDownloads();
    const [theme] = t.music();
    assert.equal(theme.playing, true);

    t.find('.intro-play').click();
    assert.deepEqual(t.started, ['GameScene']);
    t.shutdownTitle(); // Phaser shuts the title screen down before the game is created
    assert.equal(theme.playing, true, 'the theme is still playing after the title screen is gone');
    assert.equal(theme.destroyed, false);
    assert.equal(audio.status.musicPlaying, MUSIC_CUE);

    const game = t.enterGame(); // everything is cached by now, so the game only repeats the request
    assert.deepEqual(game.load.queued, []);
    assert.equal(t.music().length, 1, 'the same sound, never a second one');
    assert.equal(t.music()[0], theme);
    assert.equal(t.playing().length, 1);
    game.shutdown();
  });

  test('Play before the music has downloaded: the download carries on, the game does not repeat it, and the music starts when it lands, once', () => {
    const t = title({ locked: false });
    t.scene.create();
    assert.ok(t.load.listenerCount('filecomplete') > 0);
    assert.equal(t.cache.audio.events.listenerCount('add'), 1, 'the title screen watches the audio cache for the music');
    t.find('.intro-play').click();
    t.shutdownTitle();
    for (const event of ['filecomplete', 'loaderror', 'complete']) assert.equal(t.load.listenerCount(event), 0, `the title screen left no ${event} listener behind`);
    assert.equal(t.cache.audio.events.listenerCount('add'), 0, 'the title screen left no cache listener behind');
    assert.equal(t.music().length, 0);

    const game = t.enterGame();
    assert.ok(!game.load.queued.some((f) => f.key === MUSIC_KEY), 'the title screen\'s download is still arriving, so the game does not start a second one');
    assert.equal(game.load.queued.length, audioAssets().length - 1, 'the game still asks for every effect');
    assert.equal(t.cache.audio.events.listenerCount('add'), 1, 'the game now watches the cache for the music');

    // The title screen's download lands (its own loader is gone, so only the cache announces it).
    t.finishDownloads(undefined, t.load);
    assert.equal(t.music().length, 1);
    assert.equal(t.playing().length, 1);
    assert.equal(t.music()[0].currentConfig.loop, true);
    assert.equal(t.cache.audio.events.listenerCount('add'), 0, 'the game stopped watching once the music was requested');
    // The game's own loader may also report the same files: nothing restarts or doubles.
    t.finishDownloads(undefined, game.load);
    assert.equal(t.music().length, 1);
    assert.equal(t.playing().length, 1);
    game.shutdown();
  });

  test('Play before the music has downloaded, with audio still locked: the music waits for the unlock and starts once', () => {
    const t = title({ locked: true });
    t.scene.create();
    t.find('.intro-play').click();
    t.shutdownTitle();
    const game = t.enterGame();
    t.finishDownloads(undefined, t.load); // the file lands while audio is still locked
    assert.equal(t.music().length, 0);
    assert.equal(audio.status.pendingMusic, true, 'the request is kept');
    t.sounds.unlock();
    assert.equal(t.music().length, 1);
    assert.equal(t.playing().length, 1);
    game.shutdown();
  });

  test('a game that ends before the music landed does not start it afterwards', () => {
    const t = title({ locked: false });
    t.scene.create();
    t.find('.intro-play').click();
    t.shutdownTitle();
    const game = t.enterGame();
    game.shutdown(); // the scene is over; its dispose also stops watching the cache
    assert.equal(t.cache.audio.events.listenerCount('add'), 0);
    t.finishDownloads(undefined, t.load);
    assert.equal(t.music().length, 0);
  });

  test('the effects are never skipped: only the music download is shared between scenes', () => {
    const t = title({ locked: false });
    t.scene.create();
    t.shutdownTitle();
    const game = t.enterGame();
    const expected = audioAssets().map((a) => a.key).filter((k) => k !== MUSIC_KEY);
    assert.deepEqual(game.load.queued.map((f) => f.key), expected);
    game.shutdown();
  });

  // ---- the title screen's music download FAILS after Play (its loader's own listeners are gone) ----
  // Phaser still reports a failed file to whoever listens on that loader, so the game scene listens there.
  const quietly = (fn) => {
    const info = console.info;
    console.info = () => {};
    try {
      return fn();
    } finally {
      console.info = info;
    }
  };
  const musicRequests = (load) => load.queued.filter((f) => f.key === MUSIC_KEY).length;

  test('Play, title shutdown, then the original music download fails: the game recovers with one new request and the music plays once', () => {
    const t = title({ locked: false });
    t.scene.create();
    t.find('.intro-play').click();
    t.shutdownTitle();
    const game = t.enterGame();
    assert.equal(musicRequests(game.load), 0, 'before any failure the game relies on the title screen\'s download');
    assert.equal(t.load.listenerCount('loaderror'), 1, 'the game listens for that download failing');

    t.load.emit('loaderror', { key: MUSIC_KEY }); // the original download fails
    assert.equal(musicRequests(game.load), 1, 'the game asks for the music itself instead of waiting forever');
    assert.ok(game.load.started >= 2, 'and starts that load');
    assert.equal(t.load.listenerCount('loaderror'), 0, 'the listener on the original loader is gone');
    assert.equal(t.music().length, 0);

    t.finishDownloads([MUSIC_KEY], game.load); // the retry arrives
    assert.equal(t.music().length, 1);
    assert.equal(t.playing().length, 1);
    assert.equal(t.music()[0].currentConfig.loop, true);
    // The effects were requested once each by the game scene, exactly as before.
    const effects = audioAssets().map((a) => a.key).filter((k) => k !== MUSIC_KEY);
    assert.deepEqual(game.load.queued.filter((f) => f.key !== MUSIC_KEY).map((f) => f.key), effects);
    game.shutdown();
  });

  test('a failed original download with audio still locked: the retry waits for the unlock and starts once', () => {
    const t = title({ locked: true });
    t.scene.create();
    t.find('.intro-play').click();
    t.shutdownTitle();
    const game = t.enterGame();
    t.load.emit('loaderror', { key: MUSIC_KEY });
    assert.equal(musicRequests(game.load), 1, 'the game asked again');
    t.finishDownloads([MUSIC_KEY], game.load);
    assert.equal(t.music().length, 0);
    assert.equal(audio.status.pendingMusic, true);
    t.sounds.unlock();
    assert.equal(t.music().length, 1);
    assert.equal(t.playing().length, 1);
    game.shutdown();
  });

  test('a failure is retried only once; if the retry also fails the music is remembered as missing and nothing waits or repeats', () => {
    quietly(() => {
      const t = title({ locked: false });
      t.scene.create();
      t.find('.intro-play').click();
      t.shutdownTitle();
      const game = t.enterGame();
      t.load.emit('loaderror', { key: MUSIC_KEY });
      t.load.emit('loaderror', { key: MUSIC_KEY }); // a repeated report from the original loader changes nothing
      assert.equal(musicRequests(game.load), 1);
      game.load.emit('loaderror', { key: MUSIC_KEY }); // the retry fails too
      game.load.emit('complete');
      assert.equal(musicRequests(game.load), 1, 'no third attempt');
      assert.equal(t.music().length, 0);
      assert.equal(audio.status.musicPlaying, null);
      game.shutdown();
      // A later scene neither downloads it again nor stays waiting for it.
      const later = t.enterGame();
      assert.equal(musicRequests(later.load), 0);
      later.shutdown();
    });
  });

  test('a failed effect on the original loader does not trigger a music retry', () => {
    const t = title({ locked: false });
    t.scene.create();
    t.find('.intro-play').click();
    t.shutdownTitle();
    const game = t.enterGame();
    t.load.emit('loaderror', { key: 'sfx-ui-tap' });
    assert.equal(musicRequests(game.load), 0);
    assert.equal(t.load.listenerCount('loaderror'), 1, 'still waiting for the music download');
    t.finishDownloads([MUSIC_KEY]);
    assert.equal(t.music().length, 1);
    game.shutdown();
  });

  test('if the game scene has ended before the original download fails, nothing is retried and nothing is left stuck for the next scene', () => {
    const t = title({ locked: false });
    t.scene.create();
    t.find('.intro-play').click();
    t.shutdownTitle();
    const game = t.enterGame();
    game.shutdown();
    t.load.emit('loaderror', { key: MUSIC_KEY });
    assert.equal(musicRequests(game.load), 0, 'an ended scene asks for nothing');
    assert.equal(t.load.listenerCount('loaderror'), 0);
    assert.equal(t.music().length, 0);
    const next = t.enterGame(); // not stuck: a new scene can ask for the music itself
    assert.equal(musicRequests(next.load), 1);
    t.finishDownloads([MUSIC_KEY], next.load);
    assert.equal(t.music().length, 1);
    assert.equal(t.playing().length, 1);
    next.shutdown();
  });

  test('the original download succeeding leaves no failure listener or flag behind, and a later scene only repeats the request', () => {
    const t = title({ locked: false });
    t.scene.create();
    t.find('.intro-play').click();
    t.shutdownTitle();
    const game = t.enterGame();
    t.finishDownloads([MUSIC_KEY]); // the original lands
    assert.equal(t.load.listenerCount('loaderror'), 0, 'the failure listener is removed on success');
    assert.equal(musicRequests(game.load), 0);
    assert.equal(t.music().length, 1);
    game.shutdown();
    assert.equal(t.playing().length, 0, 'the game scene ending stopped the music');
    const next = t.enterGame(); // cached: only repeats the request, never downloads
    assert.equal(musicRequests(next.load), 0);
    assert.equal(t.playing().length, 1, 'exactly one copy is playing');
    next.shutdown();
  });

  test('both scenes call the same loader; only the title screen hands the music over, and only the game stops it', () => {
    const intro = read('src/scenes/IntroScene.js');
    const game = read('src/scenes/GameScene.js');
    assert.match(intro, /loadGameAudio\(this, \{ events: Phaser\.Loader\.Events, baseUrl: import\.meta\.env\.BASE_URL, stopMusicOnDispose: false \}\)/);
    assert.match(game, /loadGameAudio\(this, \{ events: Phaser\.Loader\.Events, baseUrl: import\.meta\.env\.BASE_URL \}\)/);
    assert.match(game, /if \(this\.audioLoader\) this\.audioLoader\.dispose\(\)/);
    assert.doesNotMatch(game, /stopMusicOnDispose/);
  });
});

describe('[mock] continuous looping', () => {
  test('the music is requested to loop, and is still the same looping sound after the hand-over to the game', () => {
    const t = title({ locked: false });
    t.scene.create();
    t.finishDownloads();
    const [theme] = t.music();
    assert.equal(theme.currentConfig.loop, true);
    t.find('.intro-play').click();
    t.shutdownTitle();
    const game = t.enterGame();
    assert.equal(t.music()[0], theme);
    assert.equal(theme.currentConfig.loop, true);
    assert.equal(theme.playing, true);
    game.shutdown();
  });

  test('the loop flag comes from the cue table: the music loops, effects play once', () => {
    const quiet = new AudioManager({ settings: new Settings() });
    assert.equal(quiet.cues.get(MUSIC_CUE).loop, true);
    assert.equal(quiet.cues.get('ui-tap').loop, false, 'effects play once');
  });
});

describe('[mock] Music volume and the Sound switch respect the settings and persist', () => {
  test('moving the Music slider on the title screen changes the playing music at once and is saved; the Effects slider leaves it alone', () => {
    const t = title({ locked: false });
    t.scene.create();
    t.finishDownloads();
    const [theme] = t.music();
    t.find('.settings-btn').click();
    t.drag('music', 35);
    assert.ok(near(theme.currentConfig.volume, MUSIC_LEVEL * 0.35));
    assert.equal(JSON.parse(storage.data.get(SETTINGS_KEY)).musicVolume, 0.35);
    t.drag('sfx', 10);
    assert.ok(near(theme.currentConfig.volume, MUSIC_LEVEL * 0.35), 'the Effects slider does not touch the music');
    assert.equal(t.music().length, 1);
  });

  test('the chosen level survives into the game, and a brand-new session starts the music at the saved level', () => {
    const t = title({ locked: false });
    t.scene.create();
    t.finishDownloads();
    t.find('.settings-btn').click();
    t.drag('music', 35);
    t.find('.intro-play').click();
    t.shutdownTitle();
    const game = t.enterGame();
    assert.ok(near(t.music()[0].currentConfig.volume, MUSIC_LEVEL * 0.35), 'unchanged in the game');
    game.shutdown();

    // A reload: a fresh Settings reading the same storage, a fresh manager on a fresh game.
    const reloaded = new Settings();
    assert.equal(reloaded.musicVolume, 0.35);
    const next = makeFakeGame({ locked: false, cacheHas: audioAssets().map((a) => a.key) });
    const manager = new AudioManager({ settings: reloaded, now: () => 5000 });
    assert.equal(manager.attach(next), true);
    closers.push(() => manager.detach());
    manager.playMusic(MUSIC_CUE);
    assert.ok(near(next.sound.sounds[0].currentConfig.volume, MUSIC_LEVEL * 0.35));
  });

  test('Sound off silences the music without stopping or restarting it, in the title screen and in the game; Sound on restores the level', () => {
    const t = title({ locked: false });
    t.scene.create();
    t.finishDownloads();
    const [theme] = t.music();
    t.find('.settings-btn').click();
    t.drag('music', 60);
    t.find('.sound-toggle').click(); // off
    assert.equal(theme.currentConfig.volume, 0);
    assert.equal(theme.playing, true, 'it plays on silently, keeping its place');
    t.drag('music', 30);
    assert.equal(theme.currentConfig.volume, 0, 'still silent while off');

    t.find('.intro-play').click();
    t.shutdownTitle();
    const game = t.enterGame();
    assert.equal(t.music().length, 1);
    assert.equal(t.music()[0], theme, 'the same sound carries on in the game');
    assert.equal(theme.currentConfig.volume, 0, 'still off in the game');

    settings.setAudioMuted(false); // the game's own Sound switch drives this same setting
    assert.ok(near(theme.currentConfig.volume, MUSIC_LEVEL * 0.3), 'Sound on restores the level chosen while it was off');
    assert.equal(t.music().length, 1, 'turning sound on made no second copy');
    game.shutdown();
  });

  test('Sound off is saved: a new session starts silent, and turning Sound on brings the music back at the Music level', () => {
    const t = title({ locked: false });
    t.scene.create();
    t.find('.settings-btn').click();
    t.find('.sound-toggle').click();
    t.drag('music', 40);
    const reloaded = new Settings();
    assert.equal(reloaded.audioMuted, true);
    const next = makeFakeGame({ locked: false, cacheHas: audioAssets().map((a) => a.key) });
    const manager = new AudioManager({ settings: reloaded, now: () => 5000 });
    manager.attach(next);
    closers.push(() => manager.detach());
    manager.playMusic(MUSIC_CUE);
    assert.equal(next.sound.sounds[0].currentConfig.volume, 0);
    reloaded.setAudioMuted(false);
    assert.ok(near(next.sound.sounds[0].currentConfig.volume, MUSIC_LEVEL * 0.4));
    assert.equal(next.sound.sounds.length, 1);
  });
});

describe('[mock] cleanup when scenes change', () => {
  test('shutting the game down stops and removes the music; coming back plays one fresh copy; a second shutdown is harmless', () => {
    const t = title({ locked: false });
    t.scene.create();
    t.finishDownloads();
    t.find('.intro-play').click();
    t.shutdownTitle();
    const first = t.enterGame();
    const [theme] = t.music();
    first.shutdown();
    assert.equal(audio.status.musicPlaying, null);
    assert.equal(t.playing().length, 0, 'nothing is left playing');
    assert.equal(theme.destroyed, true);
    assert.doesNotThrow(() => first.shutdown());

    const again = t.enterGame();
    assert.equal(t.music().length, 2, 'one fresh copy');
    assert.equal(t.playing().length, 1, 'exactly one sounding');
    again.shutdown();
    assert.equal(t.playing().length, 0);
  });

  test('a title screen that is shut down without Play leaves no loader listener and does not stop the music', () => {
    const t = title({ locked: false });
    t.scene.create();
    t.finishDownloads();
    t.shutdownTitle();
    for (const event of ['filecomplete', 'loaderror', 'complete']) assert.equal(t.load.listenerCount(event), 0, event);
    assert.equal(t.playing().length, 1);
  });
});

describe('[mock] the eight approved sound effects are not affected by the music', () => {
  const SFX_HASHES = {
    'sfx-coin-01': 'efd2028721f78c24da73fb5172e70eda6e6156e1c7844199318bec6b01520b2d',
    'sfx-coin-02': '8a79a55839dd9f8411436c97c520519b8633fe7d3776c4a8239f41c433edd76b',
    'sfx-coin-03': '7f09c020c0c74fa897d0a768840fa0a9768ace839a39d28d421d3d60a7a79d5c',
    'sfx-offer-open': '9aad591e58cf940fbb4cdea7bd87e320abc90d2c0cf154808fc0f68b0b56577d',
    'sfx-mission-accept': '0c045f18b3407554567a35c49797a44dd63c5e809f849e460870c5292bfb020e',
    'sfx-mission-pickup': 'b859f3d0d270e4031a082901e0f4162b444cd84dd7964a2a18c5ecedb2dc546b',
    'sfx-mission-complete': '068b50818ad5ad887b82d6c577b773bed7bf3a65b8a391c8a6def95d97dc7885',
    'sfx-ui-tap': 'c9c540e68624864a481d857f889d4c4a69a26a1689b9a820c12108bc97eb6bb9',
  };

  test('the effect files are byte-identical to the approved ones, and their approval and licence records are unchanged', () => {
    const register = readRegister(ROOT);
    for (const [key, hash] of Object.entries(SFX_HASHES)) {
      assert.equal(sha256(path.join(ROOT, 'public', 'assets', 'audio', 'sfx', `${key}.ogg`)), hash, key);
      const e = register.entries[key];
      assert.equal(e.status, 'approved');
      assert.equal(e.approvedBy, 'EmmyStack01');
      assert.equal(e.approvedOn, '2026-11-29');
      assert.match(e.licenceName, /CC0/);
      assert.ok(fs.existsSync(path.join(ROOT, e.licenceEvidence)), `${key} licence evidence`);
      assert.ok(fs.existsSync(path.join(EVIDENCE, '..', key)), `${key} evidence folder`);
    }
  });

  test('the effect cues are exactly as before (keys, levels, limits)', () => {
    const sfx = Object.fromEntries(Object.entries(CUES).filter(([, c]) => c.channel === 'sfx'));
    assert.deepEqual(sfx, {
      'coin-a': { channel: 'sfx', key: 'sfx-coin-01', volume: 0.6, maxConcurrent: 2, cooldownMs: 40 },
      'coin-b': { channel: 'sfx', key: 'sfx-coin-02', volume: 0.6, maxConcurrent: 2, cooldownMs: 40 },
      'coin-c': { channel: 'sfx', key: 'sfx-coin-03', volume: 0.6, maxConcurrent: 2, cooldownMs: 40 },
      'offer-open': { channel: 'sfx', key: 'sfx-offer-open', volume: 0.7 },
      'mission-accept': { channel: 'sfx', key: 'sfx-mission-accept', volume: 0.7 },
      'mission-pickup': { channel: 'sfx', key: 'sfx-mission-pickup', volume: 0.7 },
      'mission-complete': { channel: 'sfx', key: 'sfx-mission-complete', volume: 0.8 },
      'ui-tap': { channel: 'sfx', key: 'sfx-ui-tap', volume: 0.5, cooldownMs: 80 },
    });
  });

  test('with the music playing, every effect still plays as its own sound at its own level, and the music is never disturbed', () => {
    const t = title({ locked: false });
    t.scene.create();
    t.finishDownloads();
    const [theme] = t.music();
    const level = theme.currentConfig.volume;
    for (const cue of ['offer-open', 'mission-accept', 'mission-pickup', 'mission-complete', 'ui-tap', 'coin-a', 'coin-b', 'coin-c']) {
      clock += 500; // clear of every cooldown
      assert.equal(playSfx(cue).ok, true, cue);
      const played = t.sounds.sounds.at(-1);
      assert.equal(played.key, CUES[cue].key);
      assert.ok(near(played.currentConfig.volume, CUES[cue].volume * DEFAULT_SFX_VOLUME), `${cue} level`);
      assert.equal(played.currentConfig.loop, false);
      assert.equal(theme.playing, true);
      assert.equal(theme.currentConfig.volume, level, `${cue} did not change the music level`);
    }
    assert.equal(t.music().length, 1);
  });

  test('Sound off silences the effects too and the Effects slider moves only the effects', () => {
    const t = title({ locked: false });
    t.scene.create();
    t.finishDownloads();
    const [theme] = t.music();
    t.find('.settings-btn').click();
    t.drag('sfx', 50);
    clock += 500;
    assert.equal(playSfx('mission-complete').ok, true);
    assert.ok(near(t.sounds.sounds.at(-1).currentConfig.volume, CUES['mission-complete'].volume * 0.5));
    assert.ok(near(theme.currentConfig.volume, MUSIC_LEVEL * DEFAULT_MUSIC_VOLUME));
    t.find('.sound-toggle').click();
    clock += 500;
    assert.equal(playSfx('mission-complete').ok, false, 'effects are refused while Sound is off');
    assert.equal(theme.playing, true);
  });
});

describe('the music integration can be reversed', () => {
  test('the rollback procedure is written down and names every path and step it involves', () => {
    const doc = read('audio-register/MUSIC-ROLLBACK.md');
    for (const mention of [
      `public/assets/audio/music/${MUSIC_KEY}.ogg`,
      `audio-register/evidence/${MUSIC_KEY}`,
      'tests/musicIntegration.test.js',
      'audio-register/audio-register.json',
      'src/audio/cues.js',
      'src/audio/gameAudio.js',
      'src/scenes/IntroScene.js',
      'music-orisun-theme',
      'awaiting',
      'npm run audio:check',
    ]) assert.ok(doc.includes(mention), `the rollback procedure never mentions ${mention}`);
  });
});
