// MOCK-BASED test stand-ins for Phaser's sound manager and sounds. They are NOT real Phaser.
// They record everything done to them, so tests can prove what the audio layer did (and, just as
// important, what it did NOT do).
//
// Their lifecycle behaviour is modelled on the real Phaser 3.90.0 source excerpts in
// phaser-audiomanager-compat-findings.txt (taken from the installed package). Each rule below names
// the Phaser method it copies. The only proof against the real library is the browser contract
// check in _browser-checks-optional/phaser-audio-contract/.

import { EventEmitter } from 'node:events';

export class FakeSound extends EventEmitter {
  constructor(manager, key, config = {}) {
    super();
    this.manager = manager;
    this.key = key;
    this.config = config;
    this.currentConfig = { volume: config.volume ?? 1, loop: config.loop ?? false };
    this.volume = config.volume ?? 1;
    this.loop = config.loop ?? false;
    this.playing = false;
    this.stopped = false;
    this.destroyed = false;
    this.pendingRemove = false; // BaseSound.destroy sets it; BaseSoundManager.update then drops the sound
    this.nodesReleased = false;
    this.playCalls = 0;
    this.playConfigs = [];
    this.volumeHistory = [];
    this.failPlay = false;
  }

  // BaseSound.play: merges the config into currentConfig (Extend), returns true (false for a bad marker).
  play(config) {
    this.playCalls += 1;
    this.playConfigs.push(config);
    if (this.failPlay) return false;
    if (config && typeof config === 'object') {
      Object.assign(this.currentConfig, config);
      if (config.volume !== undefined) this.volume = config.volume;
      if (config.loop !== undefined) this.loop = config.loop;
    }
    this.playing = true;
    return true;
  }

  // WebAudioSound.stop: BaseSound.stop returns false when nothing is playing or paused (no event);
  // otherwise the sound stops and 'stop' is emitted.
  stop() {
    if (!this.playing) return false;
    this.playing = false;
    this.stopped = true;
    this.emit('stop', this);
    return true;
  }

  // WebAudioSound.destroy + BaseSound.destroy: returns early if pendingRemove; calls stop() (which
  // emits 'stop' if the sound was playing), then emits 'destroy', drops every listener, sets
  // pendingRemove. A destroy that starts inside the 'stop' emit of another destroy runs to the end
  // first, and the outer one then fails on the already-released nodes, exactly like
  // WebAudioSound.destroy does on `this.muteNode.disconnect()` (muteNode is null by then).
  destroy() {
    if (this.pendingRemove) return;
    this.stop();
    this.emit('destroy', this);
    this.removeAllListeners();
    this.pendingRemove = true;
    this.destroyed = true;
    this.playing = false;
    if (this.nodesReleased) throw new TypeError("Cannot read properties of null (reading 'disconnect')");
    this.nodesReleased = true;
  }

  // WebAudioSound.volume setter: writes currentConfig.volume, which is null once destroyed.
  setVolume(value) {
    if (this.destroyed) throw new TypeError("Cannot set properties of null (setting 'volume')");
    this.volume = value;
    this.currentConfig.volume = value;
    this.volumeHistory.push(value);
    return this;
  }

  // The sound reaches its end by itself. WebAudioSound.update: BaseSound.stop (silent), then 'complete'.
  finish() {
    this.playing = false;
    this.emit('complete', this);
  }

  get listenerTotal() {
    return this.eventNames().reduce((sum, name) => sum + this.listenerCount(name), 0);
  }
}

// Phaser's sound manager, as far as the audio layer uses it: a `locked` flag, an 'unlocked' event,
// and add() to make sounds. It never unlocks by itself; a test calls unlock() like the browser would.
export class FakeSoundManager extends EventEmitter {
  constructor({ locked = true } = {}) {
    super();
    this.locked = locked;
    this.sounds = [];
    this.game = null; // makeFakeGame sets it, like the real manager's `game`
    this.calls = []; // every method the audio layer used on the manager
    this.failAdd = false;
    this.failPlayFor = new Set(); // keys whose sounds refuse to play
    this.globalWrites = []; // any write to the manager's own mute or volume (the audio layer must make none)
    this.destroyedManager = false;
  }

  set mute(value) {
    this.globalWrites.push(['mute', value]);
  }

  set volume(value) {
    this.globalWrites.push(['volume', value]);
  }

  on(event, fn, context) {
    this.calls.push(['on', event]);
    if (!context) return super.on(event, fn);
    // Phaser's emitter takes a context argument; Node's does not. Keep the bound wrapper findable for off().
    const bound = fn.bind(context);
    bound.orig = fn;
    bound.ctx = context;
    return super.on(event, bound);
  }

  off(event, fn, context) {
    this.calls.push(['off', event]);
    for (const l of this.listeners(event)) {
      if (l === fn || (l.orig === fn && (!context || l.ctx === context))) this.removeListener(event, l);
    }
    return this;
  }

  // WebAudioSoundManager.add: the sound is built first (its constructor throws when
  // game.cache.audio.get(key) is falsy) and only then pushed onto `sounds`.
  add(key, config) {
    this.calls.push(['add', key]);
    if (this.failAdd) throw new Error('cannot add sound');
    const cache = this.game?.cache?.audio;
    if (cache && !cache.get(key)) throw new Error(`Audio key "${key}" not found in cache`);
    const sound = new FakeSound(this, key, config);
    sound.failPlay = this.failPlayFor.has(key);
    this.sounds.push(sound);
    return sound;
  }

  // BaseSoundManager.update: sounds flagged pendingRemove are dropped from `sounds`.
  prune() {
    this.sounds = this.sounds.filter((s) => !s.pendingRemove);
  }

  // BaseSoundManager.update, the part that announces unlocking: `locked` is already false when
  // 'unlocked' is emitted.
  unlock() {
    this.locked = false;
    this.emit('unlocked', this);
  }

  // BaseSoundManager.stopAll: stop() on every active sound (each emits 'stop'); sounds are not destroyed.
  stopAll() {
    for (const sound of [...this.sounds]) sound.stop();
  }

  // BaseSoundManager.destroy (via WebAudioSoundManager.destroy): drops its own listeners, destroys
  // every sound, then nulls `sounds` and `game`.
  destroy() {
    if (this.destroyedManager) return;
    this.destroyedManager = true;
    this.removeAllListeners();
    for (const sound of this.sounds) sound.destroy();
    this.sounds.length = 0;
    this.sounds = null;
    this.game = null;
  }

  playing() {
    return (this.sounds ?? []).filter((s) => s.playing);
  }

  methodCalls(name) {
    return this.calls.filter(([n]) => n === name);
  }

  get listenerTotal() {
    return this.eventNames().reduce((sum, name) => sum + this.listenerCount(name), 0);
  }
}

// A game object, shaped like the parts of Phaser.Game the audio layer reads: game.sound, game.events,
// game.config.audio (Config.js), game.device.audio (read by SoundManagerCreator.create) and
// game.cache.audio.get(key) (read by the WebAudioSound constructor).
//
// Like the real Game, the sound manager subscribes to the game's 'destroy' event when it is created
// (BaseSoundManager constructor), so it is first in line; runDestroy() copies Game.runDestroy.
export function makeFakeGame({ locked = true, noAudio = false, cacheHas, deviceAudio = { webAudio: true, audioData: true } } = {}) {
  const sound = new FakeSoundManager({ locked });
  const events = new EventEmitter();
  const game = { sound, events, config: { audio: { noAudio } }, device: { audio: deviceAudio } };
  sound.game = game;
  if (cacheHas) game.cache = { audio: { get: (key) => (cacheHas.includes(key) ? { fakeBuffer: key } : undefined) } };
  events.once('destroy', () => sound.destroy());
  game.runDestroy = () => {
    events.emit('destroy');
    events.removeAllListeners();
  };
  return game;
}
