// Stage 5 audition readiness: the eight imported sound effects are in place and wired to the right
// moments, ready to be listened to in the actual game.
//
// REAL: the cue table, the audio files on disk, the register, the shared AudioManager code, Settings,
// SettingsPanel and the game source files read as text.
// FAKED: Phaser's sound manager and the DOM (the usual stand-ins in tests/support).
// MOCK-BASED: this proves which file each moment asks for and that settings survive a reload. It does
// not prove how anything sounds, or that a real browser plays the files: that is the manual audition.
// Nothing here approves a sound: approval is a human decision made after listening in the game. These
// tests record the result of that decision (all eight effects approved by the owner; the music is checked in musicIntegration.test.js).

import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CUES } from '../src/audio/cues.js';
import { MUSIC_CUE, COIN_CUES, audioAssets, playCoin, resetCoinCycle } from '../src/audio/gameAudio.js';
import { AudioManager } from '../src/audio/AudioManager.js';
import defaultSettings, { Settings } from '../src/state/Settings.js';
import audio from '../src/audio/AudioManager.js';
import SettingsPanel from '../src/ui/SettingsPanel.js';
import { readRegister, isOggVorbis } from '../tools/audio-tool.mjs';
import { installFakeDom } from './support/fakeDom.js';
import { makeFakeGame } from './support/fakeSound.js';
import { MemoryStorage } from './support/memoryStorage.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');
const SETTINGS_KEY = 'emmys-hustle:settings:v1';
const near = (a, b) => Math.abs(a - b) < 1e-9;

// The agreed moments, each with the cue the game asks for and the file that cue plays.
const MOMENTS = [
  ['coin, first of three', 'coin-a', 'sfx-coin-01'],
  ['coin, second of three', 'coin-b', 'sfx-coin-02'],
  ['coin, third of three', 'coin-c', 'sfx-coin-03'],
  ['offer card opens', 'offer-open', 'sfx-offer-open'],
  ['mission accepted', 'mission-accept', 'sfx-mission-accept'],
  ['package picked up', 'mission-pickup', 'sfx-mission-pickup'],
  ['delivery complete (reward)', 'mission-complete', 'sfx-mission-complete'],
  ['button / settings / decline tap', 'ui-tap', 'sfx-ui-tap'],
];

describe('the eight imported effects are in place', () => {
  const register = readRegister(ROOT);

  for (const [moment, cueId, key] of MOMENTS) {
    test(`${moment}: cue "${cueId}" plays ${key}, a real OGG Vorbis file, approved in the register`, () => {
      assert.equal(CUES[cueId].key, key);
      assert.equal(CUES[cueId].channel, 'sfx');
      const asset = audioAssets().find((a) => a.key === key);
      const file = path.join(ROOT, 'public', asset.path);
      assert.ok(fs.existsSync(file), `${asset.path} is missing`);
      assert.ok(isOggVorbis(file), `${asset.path} is not OGG Vorbis`);
      const entry = register.entries[key];
      assert.equal(entry.status, 'approved', 'approved by the owner after listening in the game');
      assert.equal(entry.file, asset.path);
      assert.equal(entry.approvedBy, 'EmmyStack01');
      assert.match(entry.approvedOn, /^\d{4}-\d{2}-\d{2}$/);
      assert.match(entry.licenceName, /CC0/);
      assert.ok(fs.existsSync(path.join(ROOT, entry.licenceEvidence)), 'the licence evidence is kept');
    });
  }

  test('there is no stand-in sound: the audio folders hold the eight effects plus the one official music file, and the music entry matches it', () => {
    const dir = path.join(ROOT, 'public', 'assets', 'audio');
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
    const files = walk(dir).filter((f) => !f.endsWith('.gitkeep')).map((f) => path.relative(dir, f).split(path.sep).join('/')).sort();
    assert.deepEqual(files, [`music/${CUES[MUSIC_CUE].key}.ogg`, ...MOMENTS.map(([, , key]) => `sfx/${key}.ogg`)].sort());
    const music = register.entries[CUES[MUSIC_CUE].key];
    assert.equal(music.file, `assets/audio/music/${CUES[MUSIC_CUE].key}.ogg`);
    // A candidate until the owner approves it; the full music checks are in musicIntegration.test.js.
    assert.ok(['candidate', 'approved'].includes(music.status));
  });

  test('the reward reuses the accept sound on purpose: each has its own file and entry, from the same untouched original', () => {
    const original = (key) => path.join(ROOT, 'audio-register', 'evidence', key, `original-${register.entries[key].originalFile}`);
    assert.equal(register.entries['sfx-mission-accept'].originalFile, 'confirmation_001.ogg');
    assert.equal(register.entries['sfx-mission-complete'].originalFile, 'confirmation_001.ogg');
    assert.deepEqual(fs.readFileSync(original('sfx-mission-accept')), fs.readFileSync(original('sfx-mission-complete')));
    assert.notEqual(register.entries['sfx-mission-accept'].file, register.entries['sfx-mission-complete'].file);
  });
});

describe('[mock] the three coin variations rotate, using the real cue table', () => {
  test('six coins, spaced out, play 1, 2, 3, 1, 2, 3 at the coin level times the effects slider', () => {
    const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
    const before = globalThis.window;
    globalThis.window = { localStorage: new MemoryStorage({}) };
    try {
      let clock = 1000;
      const game = makeFakeGame({ locked: false, cacheHas: audioAssets().map((a) => a.key) });
      const manager = new AudioManager({ settings: new Settings(), now: () => clock });
      assert.equal(manager.attach(game), true);
      resetCoinCycle();
      assert.deepEqual(COIN_CUES, ['coin-a', 'coin-b', 'coin-c']);
      for (let i = 0; i < 6; i += 1) {
        assert.equal(playCoin(manager).ok, true, `coin ${i + 1} played`);
        clock += 100; // longer than the 40 ms cooldown
      }
      assert.deepEqual(game.sound.sounds.map((s) => s.key), ['sfx-coin-01', 'sfx-coin-02', 'sfx-coin-03', 'sfx-coin-01', 'sfx-coin-02', 'sfx-coin-03']);
      for (const sound of game.sound.sounds) assert.ok(near(sound.volume, 0.6 * 0.8), `volume ${sound.volume}`);
      manager.detach();
    } finally {
      if (hadWindow) globalThis.window = before;
      else delete globalThis.window;
    }
  });
});

describe('[source] mission completion cannot trigger a coin sound', () => {
  test('MissionSystem asks only for mission cues and never for a coin cue, and only Coins.js calls playCoin', () => {
    const mission = read('src/missions/MissionSystem.js');
    assert.doesNotMatch(mission, /playCoin|coin-[abc]|sfx-coin|COIN_CUES/);
    assert.match(mission, /playSfx\('mission-complete'\)/);
    const callers = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(rel);
        else if (/\.js$/.test(entry.name) && /playCoin\(/.test(read(rel))) callers.push(rel);
      }
    };
    walk('src');
    assert.deepEqual(callers.sort(), ['src/audio/gameAudio.js', 'src/systems/Coins.js']);
  });
});

describe('[mock] Sound, Music and Effects persist across a reload, using the real panel and the real settings code', () => {
  let fake;
  let storage;
  let panel;

  beforeEach(() => {
    fake = installFakeDom();
    storage = new MemoryStorage({});
    fake.window.localStorage = storage;
    fake.document.addEventListener = () => {};
    fake.document.removeEventListener = () => {};
    defaultSettings.setAudioMuted(false);
    defaultSettings.setMusicVolume(0.7);
    defaultSettings.setSfxVolume(0.8);
    audio.detach();
    const buttonHost = fake.document.createElement('div');
    const panelHost = fake.document.createElement('div');
    fake.app.append(buttonHost, panelHost);
    panel = new SettingsPanel({ buttonHost, panelHost });
  });
  afterEach(() => {
    panel.destroy();
    audio.detach();
    defaultSettings.setAudioMuted(false);
    defaultSettings.setMusicVolume(0.7);
    defaultSettings.setSfxVolume(0.8);
    mock.restoreAll();
    fake.restore();
  });

  const drag = (kind, percent) => {
    const input = fake.document.getElementById(`setting-${kind}-volume`);
    input.value = String(percent);
    input.listeners.get('input')?.forEach((fn) => fn({ type: 'input', target: input }));
  };

  test('what the panel saves is what a brand-new session starts with, and the music and effects levels stay independent', () => {
    panel.muteButton.click(); // Sound off
    drag('music', 35);
    drag('sfx', 15);
    assert.deepEqual(JSON.parse(storage.data.get(SETTINGS_KEY)).audioMuted, true);

    // A reload: a fresh Settings reading the same storage, a fresh manager on a fresh game.
    const reloaded = new Settings();
    assert.equal(reloaded.audioMuted, true);
    assert.equal(reloaded.musicVolume, 0.35);
    assert.equal(reloaded.sfxVolume, 0.15);

    const game = makeFakeGame({ locked: false, cacheHas: audioAssets().map((a) => a.key) });
    const manager = new AudioManager({ settings: reloaded, now: () => 5000 });
    assert.equal(manager.attach(game), true);
    assert.equal(manager.playSfx('ui-tap').ok, false, 'muted stays muted after a reload');
    assert.equal(game.sound.sounds.length, 0);

    reloaded.setAudioMuted(false);
    assert.ok(near(manager.getEffectiveVolume('music', CUES[MUSIC_CUE].volume), 0.35 * CUES[MUSIC_CUE].volume), 'music uses its own slider');
    assert.ok(near(manager.getEffectiveVolume('sfx', CUES['ui-tap'].volume), 0.15 * 0.5), 'effects use their own slider');
    assert.equal(manager.playSfx('ui-tap').ok, true);
    assert.ok(near(game.sound.sounds[0].volume, 0.15 * 0.5));
    manager.detach();
  });

  test('turning Sound back on is saved too, and the second reload plays normally', () => {
    panel.muteButton.click();
    panel.muteButton.click();
    drag('sfx', 100);
    const reloaded = new Settings();
    assert.equal(reloaded.audioMuted, false);
    assert.equal(reloaded.sfxVolume, 1);
    assert.equal(reloaded.musicVolume, 0.7, 'the music level was never touched');
  });
});
