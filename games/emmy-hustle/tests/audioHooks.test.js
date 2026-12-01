// Stage 5: the sounds are connected to the real gameplay code.
//
// Real: Coins.js, MissionSystem.js (with MissionFlow, the save system, GameState, the mission data),
// the shared AudioManager and the real cue table. Faked: the Phaser scene, player and mission UI
// (the usual stand-ins in tests/support) and the Phaser sound manager (tests/support/fakeSound.js).
// MOCK-BASED: this proves which sound the game asks for at each moment, not how it sounds.

import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import audio from '../src/audio/AudioManager.js';
import settings from '../src/state/Settings.js';
import gameState from '../src/state/GameState.js';
import Coins from '../src/systems/Coins.js';
import { COINS } from '../src/data/neighbourhood.js';
import { ECONOMY } from '../src/config.js';
import { FIRST_DELIVERY } from '../src/missions/missionData.js';
import { audioAssets, resetCoinCycle } from '../src/audio/gameAudio.js';
import { MemoryStorage } from './support/memoryStorage.js';
import { makeFakeGame } from './support/fakeSound.js';
import { makeFakeScene } from './support/fakeScene.js';
import { FAR, door, rec, storageWith, launch, playRun } from './support/missionGame.js';

const ALL_KEYS = audioAssets().map((a) => a.key);
let fake;
let savedWindow;
let hadWindow;

function attach({ locked = false, cacheHas = ALL_KEYS } = {}) {
  audio.detach();
  fake = makeFakeGame({ locked, cacheHas });
  assert.equal(audio.attach(fake), true);
  return fake.sound;
}
const played = () => fake.sound.sounds.map((s) => s.key);

beforeEach(() => {
  mock.method(console, 'warn', () => {});
  mock.method(console, 'error', () => {});
  hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  savedWindow = globalThis.window;
  globalThis.window = { localStorage: new MemoryStorage({}) };
  settings.setAudioMuted(false);
  resetCoinCycle();
  gameState.removeAllListeners();
  gameState.hydrate({ money: ECONOMY.startMoney, collectedCoins: {} });
});
afterEach(() => {
  audio.detach();
  settings.setAudioMuted(false);
  mock.restoreAll();
  if (hadWindow) globalThis.window = savedWindow;
  else delete globalThis.window;
});

describe('[mock] mission sounds', () => {
  test('a full delivery plays offer, accept, pickup and reward, in that order, with no coin sound on the reward', () => {
    attach();
    const game = launch(storageWith());
    playRun(game, FIRST_DELIVERY);
    assert.deepEqual(played(), ['sfx-offer-open', 'sfx-mission-accept', 'sfx-mission-pickup', 'sfx-mission-complete']);
    assert.ok(!played().some((key) => key.startsWith('sfx-coin')), 'the reward sound is not layered with a coin sound');
    game.close();
  });

  test('declining an offer plays the soft tap', () => {
    attach();
    const game = launch(storageWith());
    game.at(FAR);
    game.at(door(FIRST_DELIVERY));
    assert.equal(game.state(FIRST_DELIVERY.id), 'offer');
    game.ui.decline();
    assert.deepEqual(played(), ['sfx-offer-open', 'sfx-ui-tap']);
    game.close();
  });

  test('declining with no offer open plays nothing', () => {
    attach();
    const game = launch(storageWith());
    game.system.declineOffer();
    assert.deepEqual(played(), []);
    game.close();
  });

  test('loading a saved game plays no sound, whatever state the mission was saved in', () => {
    for (const state of ['pickup', 'deliver']) {
      attach();
      const game = launch(storageWith({ firstDelivery: rec(state, 1) }));
      assert.deepEqual(played(), [], `restoring a mission saved in the ${state} state is silent`);
      game.close();
    }
  });

  test('while audio is locked nothing is played, and nothing plays later on unlock', () => {
    const sm = attach({ locked: true });
    const game = launch(storageWith());
    playRun(game, FIRST_DELIVERY);
    assert.deepEqual(played(), []);
    sm.unlock();
    assert.deepEqual(played(), [], 'dropped, not queued');
    game.close();
  });

  test('a muted player hears nothing, and the mission is unaffected', () => {
    attach();
    settings.setAudioMuted(true);
    const game = launch(storageWith());
    playRun(game, FIRST_DELIVERY);
    assert.deepEqual(played(), []);
    game.close();
  });

  test('missing audio files make the game silent, never broken', () => {
    attach({ cacheHas: [] });
    const game = launch(storageWith());
    assert.doesNotThrow(() => playRun(game, FIRST_DELIVERY), 'the mission plays through to the end');
    assert.deepEqual(played(), []);
    game.close();
  });

  test('with no audio layer attached at all the mission still plays through', () => {
    audio.detach();
    const game = launch(storageWith());
    assert.doesNotThrow(() => playRun(game, FIRST_DELIVERY));
    game.close();
  });
});

describe('[mock] coin sounds', () => {
  test('each coin collected plays one of the three variations in turn, and a burst does not stack', () => {
    attach();
    const scene = makeFakeScene();
    new Coins(scene, {}, COINS);
    for (let i = 0; i < 4; i += 1) scene.touch(scene.sprites[i]);
    assert.deepEqual(played(), ['sfx-coin-01', 'sfx-coin-02', 'sfx-coin-03'], 'the fourth, back on variation one, is inside its cooldown');
    assert.equal(gameState.money, ECONOMY.startMoney + 4 * ECONOMY.coinValue, 'every coin was still paid');
    assert.equal(scene.popups.length, 4);
  });

  test('a coin that was already collected makes no sound', () => {
    attach();
    const scene = makeFakeScene();
    new Coins(scene, {}, COINS);
    const coin = scene.sprites[0];
    scene.touch(coin);
    scene.touch(coin);
    assert.equal(played().length, 1);
  });

  test('coins are silent when audio is locked, muted or missing, and still pay', () => {
    for (const setup of [() => attach({ locked: true }), () => { attach(); settings.setAudioMuted(true); }, () => attach({ cacheHas: [] })]) {
      gameState.hydrate({ money: ECONOMY.startMoney, collectedCoins: {} });
      resetCoinCycle();
      setup();
      const scene = makeFakeScene();
      new Coins(scene, {}, COINS);
      scene.touch(scene.sprites[0]);
      assert.deepEqual(played(), []);
      assert.equal(gameState.money, ECONOMY.startMoney + ECONOMY.coinValue);
      settings.setAudioMuted(false);
    }
  });
});
