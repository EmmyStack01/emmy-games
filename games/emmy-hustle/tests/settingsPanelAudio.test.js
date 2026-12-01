// Stage 5: the audio controls in the settings panel (sound on/off, music volume, effects volume).
//
// Real: SettingsPanel, the shared Settings, the shared AudioManager and the real cue table.
// Faked: the DOM (tests/support/fakeDom.js), localStorage, and Phaser's sound manager.
// MOCK-BASED: it proves the controls drive the settings and the sounds, not how they look or feel
// on a phone (that is the manual check on a real device).

import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import settings from '../src/state/Settings.js';
import audio from '../src/audio/AudioManager.js';
import SettingsPanel from '../src/ui/SettingsPanel.js';
import { installFakeDom } from './support/fakeDom.js';
import { makeFakeGame } from './support/fakeSound.js';
import { MemoryStorage } from './support/memoryStorage.js';
import { audioAssets } from '../src/audio/gameAudio.js';
import { CUES } from '../src/audio/cues.js';

// The music cue's own starting level; the played volume is this times the Music slider.
const MUSIC_LEVEL = CUES['emmy-hustle-theme'].volume;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'emmys-hustle:settings:v1';

let fake;
let storage;
let panel;
let docListeners;
let clock;
let gameForAudio;

beforeEach(() => {
  fake = installFakeDom();
  docListeners = new Map();
  fake.document.addEventListener = (type, fn) => (docListeners.get(type) ?? docListeners.set(type, new Set()).get(type)).add(fn);
  fake.document.removeEventListener = (type, fn) => docListeners.get(type)?.delete(fn);
  storage = new MemoryStorage({});
  fake.window.localStorage = storage;
  settings.setAudioMuted(false);
  settings.setMusicVolume(0.7);
  settings.setSfxVolume(0.8);
  clock = 1000;
  mock.method(performance, 'now', () => clock);
  audio.detach();
  panel = makePanel();
});
afterEach(() => {
  panel.destroy();
  audio.detach();
  settings.setAudioMuted(false);
  settings.setMusicVolume(0.7);
  settings.setSfxVolume(0.8);
  mock.restoreAll();
  fake.restore();
});

function makePanel() {
  const buttonHost = fake.document.createElement('div');
  const panelHost = fake.document.createElement('div');
  fake.app.append(buttonHost, panelHost);
  return new SettingsPanel({ buttonHost, panelHost });
}
const byId = (id) => fake.document.getElementById(id);
const muteButton = () => panel.muteButton;
const slider = (kind) => byId(`setting-${kind}-volume`);
const fire = (el, type) => el.listeners.get(type)?.forEach((fn) => fn({ type, target: el }));
const drag = (kind, percent) => {
  const input = slider(kind);
  input.value = String(percent);
  fire(input, 'input');
};
const stored = () => JSON.parse(storage.data.get(KEY));
function attachAudio({ locked = false } = {}) {
  gameForAudio = makeFakeGame({ locked, cacheHas: audioAssets().map((a) => a.key) });
  assert.equal(audio.attach(gameForAudio), true);
  return gameForAudio.sound;
}

describe('[mock] the controls', () => {
  test('the panel has an on/off switch and two volume sliders, labelled and in range', () => {
    assert.equal(muteButton().tagName, 'BUTTON');
    assert.equal(muteButton().getAttribute('role'), 'switch');
    assert.equal(muteButton().getAttribute('aria-labelledby'), 'setting-sound-label');
    assert.equal(byId('setting-sound-label').textContent, 'Sound');
    for (const kind of ['music', 'sfx']) {
      const input = slider(kind);
      assert.equal(input.type, 'range');
      assert.deepEqual([input.min, input.max, input.step], ['0', '100', '5']);
    }
    const labels = [];
    const walk = (el) => { if (el.tagName === 'LABEL') labels.push([el.getAttribute('for'), el.textContent]); el.children.forEach(walk); };
    walk(fake.document.body);
    assert.deepEqual(labels, [['setting-music-volume', 'Music'], ['setting-sfx-volume', 'Effects']]);
  });

  test('they start at the saved settings', () => {
    assert.equal(muteButton().textContent, 'Sound on');
    assert.equal(muteButton().getAttribute('aria-checked'), 'true');
    assert.equal(slider('music').value, '70');
    assert.equal(slider('sfx').value, '80');
    assert.equal(panel.sliders.get('music').value.textContent, '70%');
    assert.equal(panel.sliders.get('sfx').value.textContent, '80%');
  });

  test('the switch turns sound off and on, and the setting is saved', () => {
    muteButton().click();
    assert.equal(settings.audioMuted, true);
    assert.equal(muteButton().textContent, 'Sound off');
    assert.equal(muteButton().getAttribute('aria-checked'), 'false');
    assert.equal(panel.panel.dataset.muted, 'true');
    assert.equal(stored().audioMuted, true);
    muteButton().click();
    assert.equal(settings.audioMuted, false);
    assert.equal(muteButton().textContent, 'Sound on');
    assert.equal(panel.panel.dataset.muted, 'false');
    assert.equal(stored().audioMuted, false);
  });

  test('the sliders set and save the two volumes independently', () => {
    drag('music', 35);
    assert.equal(settings.musicVolume, 0.35);
    assert.equal(settings.sfxVolume, 0.8, 'the other volume is untouched');
    assert.equal(panel.sliders.get('music').value.textContent, '35%');
    drag('sfx', 15);
    assert.equal(settings.sfxVolume, 0.15);
    assert.equal(settings.musicVolume, 0.35);
    assert.equal(stored().musicVolume, 0.35);
    assert.equal(stored().sfxVolume, 0.15);
    drag('music', 0);
    assert.equal(settings.musicVolume, 0);
    drag('music', 100);
    assert.equal(settings.musicVolume, 1);
  });

  test('a change made elsewhere updates the controls, and a drag in progress is not overwritten', () => {
    settings.setMusicVolume(0.2);
    settings.setAudioMuted(true);
    assert.equal(slider('music').value, '20');
    assert.equal(muteButton().textContent, 'Sound off');
    drag('sfx', 55);
    assert.equal(slider('sfx').value, '55');
  });

  test('the joystick control is unchanged', () => {
    const buttons = [];
    const walk = (el) => { if (el.dataset?.side) buttons.push(el.dataset.side); el.children.forEach(walk); };
    walk(fake.document.body);
    assert.deepEqual(buttons.sort(), ['left', 'right']);
  });
});

describe('[mock] the controls drive the real audio', () => {
  test('moving the music slider changes the volume of the music that is playing', () => {
    const sm = attachAudio();
    audio.playMusic('emmy-hustle-theme');
    const music = sm.sounds[0];
    assert.equal(music.currentConfig.volume, MUSIC_LEVEL * 0.7);
    drag('music', 40);
    assert.equal(music.currentConfig.volume, MUSIC_LEVEL * 0.4);
    drag('sfx', 10);
    assert.equal(music.currentConfig.volume, MUSIC_LEVEL * 0.4, 'the effects slider does not touch the music');
  });

  test('the switch silences the music without stopping it, and sound on restores the exact level', () => {
    const sm = attachAudio();
    audio.playMusic('emmy-hustle-theme');
    drag('music', 60);
    const music = sm.sounds[0];
    muteButton().click();
    assert.equal(music.currentConfig.volume, 0);
    assert.equal(music.playing, true);
    drag('music', 30);
    assert.equal(music.currentConfig.volume, 0, 'still silent while muted');
    muteButton().click();
    assert.equal(music.currentConfig.volume, MUSIC_LEVEL * 0.3);
  });

  test('letting go of the effects slider plays a sample tap; the music slider does not', () => {
    const sm = attachAudio();
    fire(slider('music'), 'change');
    assert.deepEqual(sm.sounds.map((s) => s.key), []);
    fire(slider('sfx'), 'change');
    assert.deepEqual(sm.sounds.map((s) => s.key), ['sfx-ui-tap']);
  });

  test('turning sound on plays a tap; turning it off does not', () => {
    const sm = attachAudio();
    muteButton().click(); // off: refused, the player has muted
    assert.deepEqual(sm.sounds.map((s) => s.key), []);
    clock += 200;
    muteButton().click(); // on
    assert.deepEqual(sm.sounds.map((s) => s.key), ['sfx-ui-tap']);
  });

  test('opening and closing the panel each play one tap', () => {
    const sm = attachAudio();
    panel.button.click();
    assert.equal(panel.isOpen, true);
    assert.deepEqual(sm.sounds.map((s) => s.key), ['sfx-ui-tap']);
    sm.sounds[0].finish(); // a tap lasts well under a tenth of a second
    clock += 200;
    panel.button.click();
    assert.equal(panel.isOpen, false);
    assert.equal(sm.sounds.length, 2);
    sm.sounds[1].finish();
    clock += 200;
    panel.close();
    assert.equal(sm.sounds.length, 2, 'closing an already closed panel is silent');
  });

  test('the controls work, and nothing throws, with no audio attached or while it is locked', () => {
    assert.doesNotThrow(() => { muteButton().click(); drag('music', 25); drag('sfx', 25); fire(slider('sfx'), 'change'); panel.button.click(); });
    assert.equal(settings.musicVolume, 0.25);
    const sm = attachAudio({ locked: true });
    clock += 500;
    panel.button.click();
    fire(slider('sfx'), 'change');
    assert.deepEqual(sm.sounds.map((s) => s.key), [], 'taps while locked are dropped');
  });
});

describe('[mock] cleanup', () => {
  test('destroying the panel removes its settings and document listeners and its controls stop reacting', () => {
    const before = settings.listenerCount('audio-changed');
    const input = slider('music');
    const button = muteButton();
    panel.destroy();
    assert.equal(settings.listenerCount('audio-changed'), before - 1);
    assert.equal([...(docListeners.get('pointerdown') ?? [])].length, 0);
    assert.equal(fake.window.listenerCount('keydown'), 0);
    assert.equal(button.listeners.get('click').size, 0);
    assert.equal(input.listeners.get('input').size, 0);
    settings.setMusicVolume(0.1);
    assert.notEqual(input.value, '10', 'a destroyed panel no longer follows the settings');
    panel = makePanel(); // so afterEach has something to destroy
  });
});

describe('[source] the stylesheet', () => {
  test('has the sound-control rules and keeps the panel scrollable on short screens', () => {
    const css = fs.readFileSync(path.join(ROOT, 'src/style.css'), 'utf8').replace(/\r\n/g, '\n');
    for (const selector of ['.sound-toggle', '.slider-row', '.slider-name', '.slider ', '.slider-value']) assert.ok(css.includes(selector), selector);
    assert.match(css, /\.settings-panel \{\s*max-height:[^;]+;\s*overflow-y: auto;/);
    assert.match(css, /\.settings-panel\[data-muted="true"\] \.slider-row/);
  });
});
