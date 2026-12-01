import settings from '../state/Settings.js';
import { CHANNELS, CUES, normaliseCues } from './cues.js';

// The one place the game asks for sound. It is a small layer over Phaser's own sound manager
// (which the game hands over with attach), and it owns only these decisions:
//
//   - how loud things are: the player's mute and music / effects volumes, from Settings
//   - which music is current (one track at a time, never the same track twice)
//   - which effects may play (cue limits and cooldowns, nothing queued while locked)
//
// What it deliberately does NOT do, because Phaser already does it and two owners would fight:
//   - unlock audio on the first tap or key press  (Phaser's built-in gesture listeners, then it
//     announces 'unlocked')
//   - suspend or resume the AudioContext, or react to the tab being hidden or the window losing
//     focus  (Phaser's pauseOnBlur, left at its default)
// It adds no browser listeners of its own, and it does not import Phaser. It never writes to Phaser's
// own sound-manager mute or volume: mute and volume are applied to the individual sounds it starts.
//
// Stage 4 has no sounds: the cue table is empty and nothing calls play yet, so this layer is
// silent. Nothing here changes saves, missions, money or the player.

// Event names, as defined in the installed Phaser 3.90.0 (the files in src/sound/events, and DESTROY_EVENT in src/core/events).
const SOUND_UNLOCKED = 'unlocked'; // sound manager: audio is now allowed to play (emitted from BaseSoundManager.update)
const SOUND_COMPLETE = 'complete'; // a sound: finished by itself (WebAudioSound.update)
const SOUND_STOP = 'stop'; // a sound: stopped (WebAudioSound.stop; also emitted first by every destroy of a playing sound)
const SOUND_DESTROY = 'destroy'; // a sound: being destroyed (BaseSound.destroy, just before its listeners are removed)
const GAME_DESTROY = 'destroy'; // the game: being destroyed (Game.runDestroy, via game.events)

const DEFAULT_LIMITS = Object.freeze({
  maxTotalSfx: 8, // never more than this many effects sounding at once (protects low-end phones)
});

const clamp01 = (value) => (typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);

// Said so tests and the debug tools can tell what happened (nothing ever throws into the game).
export const REASON = Object.freeze({
  PLAYING: 'playing',
  PENDING_LOCKED: 'pending-until-unlocked',
  ALREADY_CURRENT: 'already-current',
  DETACHED: 'not-attached',
  UNKNOWN_CUE: 'unknown-cue',
  WRONG_CHANNEL: 'wrong-channel',
  LOCKED: 'locked',
  MUTED: 'muted',
  SILENT: 'silent',
  MISSING_ASSET: 'missing-asset',
  COOLDOWN: 'cooldown',
  LIMIT: 'cue-limit',
  BUSY: 'too-many-effects',
  PLAY_FAILED: 'play-failed',
  ERROR: 'error',
});

// Would Phaser have given this game the "no audio" sound manager? This repeats the test in
// SoundManagerCreator.create (Phaser 3.90.0) exactly: the audio option `noAudio` is on, OR the device
// supports neither Web Audio nor HTML5 audio data. It does not look at class names (a production build
// can rename them) and it does not look at the manager object, because NoAudioSoundManager carries no
// flag that says what it is. The separate mascot preview game is one such game (audio: { noAudio: true }).
function gameHasNoAudio(game) {
  const audioConfig = game?.config?.audio;
  const deviceAudio = game?.device?.audio;
  if (audioConfig && audioConfig.noAudio) return true;
  return Boolean(deviceAudio) && !deviceAudio.webAudio && !deviceAudio.audioData;
}

// BaseSoundManager.destroy sets `sounds` and `game` to null. A manager in that state cannot make sounds.
function soundManagerIsGone(soundManager) {
  return soundManager.sounds === null || soundManager.game === null;
}

// BaseSound.destroy sets pendingRemove, and nulls the config and (Web Audio) the gain nodes. Setting a
// volume on such a sound throws, so a destroyed sound is never touched again.
function soundIsGone(sound) {
  return !sound || sound.pendingRemove === true;
}

function quiet(fn) {
  try {
    fn();
  } catch (_) {
    /* a sound that cannot be stopped or removed is not worth a crash */
  }
}

// Phaser calls our listeners from inside its own emit (unlock: the game step; sound events: the step or
// a destroy in progress; game destroy: the shutdown). An error escaping from one would break that
// Phaser code, so every listener we hand to Phaser goes through here.
function safely(label, fn) {
  return (...args) => {
    try {
      fn(...args);
    } catch (error) {
      console.warn(`[Audio] ${label} failed: ${error?.message ?? error}`);
    }
  };
}

export class AudioManager {
  /**
   * @param {object} [options]
   * @param {object} [options.settings]  the preferences (default: the game's Settings)
   * @param {object} [options.cues]      the cue table (default: the real, currently empty, table)
   * @param {() => number} [options.now] a clock in milliseconds (default: performance.now)
   * @param {{maxTotalSfx?: number}} [options.limits]
   */
  constructor({ settings: prefs = settings, cues = CUES, now, limits = {} } = {}) {
    this.prefs = prefs;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.now = typeof now === 'function' ? now : () => (globalThis.performance?.now ? globalThis.performance.now() : Date.now());
    const { cues: table, problems } = normaliseCues(cues);
    this.cues = table;
    this.cueProblems = problems;
    if (problems.length > 0) console.warn(`[Audio] Ignored ${problems.length} invalid cue(s): ${problems.join('; ')}`);

    this.masterVolume = 1; // not a player setting: for fades and ducking later (the device volume is the real master)

    // One fixed function per subscription, so detach removes exactly what attach added, whatever
    // the emitter does with a `this` argument.
    this.listeners = {
      unlocked: safely('unlock handler', () => this.onUnlocked()),
      settings: safely('settings handler', () => this.onSettingsChanged()),
      gameDestroy: safely('game shutdown handler', () => this.detach()),
    };
    this.resetState();
  }

  /* ------------------------------------------------------------ state */

  resetState() {
    this.game = null;
    this.soundManager = null;
    this.gameEvents = null; // game.events, where the game announces its own destruction
    this.sfx = new Set(); // sounds playing now: { cueId, cue, sound, ... }
    this.lastStart = new Map(); // cueId -> time of the last accepted start
    this.music = null; // the sound playing now (same shape)
    this.requestedMusic = null; // the music the game currently wants (a cue id), playing or waiting
    this.pendingMusic = false; // the wanted music could not start yet (audio still locked)
  }

  get attached() {
    return this.soundManager !== null;
  }

  // Audio is "locked" until Phaser says otherwise. Not attached counts as locked: nothing can play.
  // Phaser sets `locked` to false just before it emits 'unlocked' (BaseSoundManager.update), and a
  // context that was already running at start-up never was locked, so this is always read live.
  get locked() {
    return !this.attached || this.soundManager.locked === true;
  }

  // A snapshot for tests and debug tools.
  get status() {
    this.forgetGoneSounds();
    return {
      attached: this.attached,
      locked: this.locked,
      muted: this.prefs.audioMuted,
      musicVolume: this.prefs.musicVolume,
      sfxVolume: this.prefs.sfxVolume,
      masterVolume: this.masterVolume,
      requestedMusic: this.requestedMusic,
      pendingMusic: this.pendingMusic,
      musicPlaying: this.music?.cueId ?? null,
      sfxPlaying: this.sfx.size,
    };
  }

  /* ----------------------------------------------------- attach / detach */

  /**
   * Hands the manager the real game's sound manager. Safe to call again with the same game.
   * Only attaches to a game that really has sound: a game whose sound manager is Phaser's "no audio"
   * one (audio switched off, or a device with no audio support) is refused.
   * @returns {boolean} true if the manager is attached to this game afterwards
   */
  attach(game) {
    if (this.attached && soundManagerIsGone(this.soundManager)) this.detach(); // the old game was destroyed under us
    if (this.game === game && this.attached) return true; // already attached to this one: nothing to do
    if (this.attached) {
      console.warn('[Audio] Already attached to a game; ignoring a second one.');
      return false;
    }
    if (!game || !game.sound || typeof game.sound.on !== 'function') return false; // no sound manager (yet)
    if (gameHasNoAudio(game)) return false; // e.g. the mascot preview game
    if (soundManagerIsGone(game.sound)) return false; // a destroyed sound manager

    const events = game.events && typeof game.events.once === 'function' ? game.events : null;
    this.game = game;
    this.soundManager = game.sound;
    this.gameEvents = events;
    try {
      this.soundManager.on(SOUND_UNLOCKED, this.listeners.unlocked);
      this.prefs.on('audio-changed', this.listeners.settings);
      if (events) events.once(GAME_DESTROY, this.listeners.gameDestroy);
    } catch (error) {
      console.warn(`[Audio] Could not attach: ${error?.message ?? error}`);
      this.detach();
      return false;
    }
    return true;
  }

  /** Lets go of everything: stops our sounds, removes every listener, forgets the game. Safe to repeat. */
  detach() {
    if (!this.attached) {
      this.resetState();
      return;
    }
    const { soundManager, gameEvents } = this;
    quiet(() => soundManager.off(SOUND_UNLOCKED, this.listeners.unlocked));
    quiet(() => this.prefs.off('audio-changed', this.listeners.settings));
    if (gameEvents) quiet(() => gameEvents.off(GAME_DESTROY, this.listeners.gameDestroy));
    for (const record of [...this.sfx]) this.release(record);
    if (this.music) this.release(this.music);
    this.resetState();
  }

  /* ------------------------------------------------------------- volume */

  /**
   * How loud something should be right now: 0 when muted, otherwise
   * master x the channel volume the player chose x the cue's own volume.
   */
  getEffectiveVolume(channel, cueVolume = 1) {
    if (this.prefs.audioMuted) return 0;
    const channelVolume = channel === CHANNELS.MUSIC ? this.prefs.musicVolume : channel === CHANNELS.SFX ? this.prefs.sfxVolume : 0;
    return clamp01(this.masterVolume) * clamp01(channelVolume) * clamp01(cueVolume);
  }

  setMasterVolume(volume) {
    if (typeof volume !== 'number' || !Number.isFinite(volume)) return;
    this.masterVolume = clamp01(volume);
    this.applyVolumes();
  }

  onSettingsChanged() {
    this.applyVolumes();
  }

  // Pushes the current volumes onto whatever is playing. Muting plays on at volume 0, so a track keeps
  // its place; it is not paused (that would fight Phaser's own pause on blur) and Phaser's own
  // sound-manager mute and volume are never written. The level is always worked out from the player's
  // settings, never read back from the sound, so unmuting restores exactly the right volume.
  applyVolumes() {
    if (!this.attached) return;
    this.forgetGoneSounds();
    const records = this.music ? [this.music, ...this.sfx] : [...this.sfx];
    for (const record of records) this.setSoundVolume(record.sound, this.getEffectiveVolume(record.cue.channel, record.cue.volume));
  }

  // WebAudioSound.setVolume sets the `volume` property: it records the value in the sound's config and
  // sets the gain. It throws on a destroyed sound, so those are skipped.
  setSoundVolume(sound, volume) {
    if (soundIsGone(sound)) return;
    quiet(() => {
      if (typeof sound.setVolume === 'function') sound.setVolume(volume);
      else sound.volume = volume;
    });
  }

  /* --------------------------------------------------------- effects */

  /**
   * Plays a sound effect cue if the rules allow it. Never queues: an effect that cannot play now is
   * dropped (so a burst of taps never plays later, all at once, after audio unlocks). Phaser 3.90.0 has
   * no queue of its own for locked audio, so a sound started while locked would play on unlock.
   * @returns {{ok: boolean, reason: string}}
   */
  playSfx(cueId) {
    if (!this.attached) return this.refuse(REASON.DETACHED);
    if (this.releaseIfManagerGone()) return this.refuse(REASON.DETACHED);
    this.forgetGoneSounds();
    const cue = this.cues.get(cueId);
    if (!cue) return this.refuse(REASON.UNKNOWN_CUE);
    if (cue.channel !== CHANNELS.SFX) return this.refuse(REASON.WRONG_CHANNEL);
    if (this.locked) return this.refuse(REASON.LOCKED);
    if (this.prefs.audioMuted) return this.refuse(REASON.MUTED);
    const volume = this.getEffectiveVolume(CHANNELS.SFX, cue.volume);
    if (volume <= 0) return this.refuse(REASON.SILENT);
    if (this.assetIsMissing(cue.key)) return this.refuse(REASON.MISSING_ASSET);

    const now = this.now();
    const last = this.lastStart.get(cueId);
    if (cue.cooldownMs > 0 && last !== undefined && now - last < cue.cooldownMs) return this.refuse(REASON.COOLDOWN);
    if ([...this.sfx].filter((r) => r.cueId === cueId).length >= cue.maxConcurrent) return this.refuse(REASON.LIMIT);
    if (this.sfx.size >= this.limits.maxTotalSfx) return this.refuse(REASON.BUSY);

    const record = this.start(cueId, cue, volume, false);
    if (!record) return this.refuse(REASON.PLAY_FAILED);
    this.sfx.add(record);
    this.lastStart.set(cueId, now);
    return { ok: true, reason: REASON.PLAYING };
  }

  /* ----------------------------------------------------------- music */

  /**
   * Makes a music cue the current track. Asking again for the track that is already current does
   * nothing (no second copy, no restart). Asking for a different one replaces it. While audio is
   * still locked the request is remembered, and starts when Phaser announces 'unlocked', if it is
   * still the current request by then.
   * @returns {{ok: boolean, reason: string}}
   */
  playMusic(cueId) {
    if (!this.attached) return this.refuse(REASON.DETACHED);
    if (this.releaseIfManagerGone()) return this.refuse(REASON.DETACHED);
    this.forgetGoneSounds();
    const cue = this.cues.get(cueId);
    if (!cue) return this.refuse(REASON.UNKNOWN_CUE);
    if (cue.channel !== CHANNELS.MUSIC) return this.refuse(REASON.WRONG_CHANNEL);

    if (this.requestedMusic === cueId && (this.music || this.pendingMusic)) return { ok: true, reason: REASON.ALREADY_CURRENT };

    if (this.music) this.stopMusicSound(); // a different track: the old one goes first (one track at a time)
    this.requestedMusic = cueId;
    this.pendingMusic = false;

    if (this.locked) {
      this.pendingMusic = true;
      return { ok: true, reason: REASON.PENDING_LOCKED };
    }
    return this.startRequestedMusic();
  }

  /** The game no longer wants any music: stops it and forgets any waiting request. */
  stopMusic() {
    this.requestedMusic = null;
    this.pendingMusic = false;
    this.stopMusicSound();
  }

  stopMusicSound() {
    if (this.music) this.release(this.music);
    this.music = null;
  }

  startRequestedMusic() {
    const cueId = this.requestedMusic;
    const cue = cueId ? this.cues.get(cueId) : null;
    if (!cue || this.music) return { ok: false, reason: REASON.ERROR };
    if (this.assetIsMissing(cue.key)) return this.refuse(REASON.MISSING_ASSET);
    const record = this.start(cueId, cue, this.getEffectiveVolume(CHANNELS.MUSIC, cue.volume), cue.loop);
    if (!record) return this.refuse(REASON.PLAY_FAILED);
    this.music = record;
    return { ok: true, reason: REASON.PLAYING };
  }

  // Phaser says audio is now allowed (it has already set `locked` to false). Start the music the game
  // is still waiting for, once.
  onUnlocked() {
    if (!this.attached || this.releaseIfManagerGone()) return;
    this.forgetGoneSounds();
    if (!this.pendingMusic || this.music || !this.requestedMusic) return;
    this.pendingMusic = false;
    this.startRequestedMusic();
  }

  /* --------------------------------------------------------- internals */

  refuse(reason) {
    return { ok: false, reason };
  }

  // If Phaser destroyed its sound manager without the game's destroy event reaching us (BaseSoundManager
  // .destroy nulls `sounds` and `game`), let go of it. Returns true if it did.
  releaseIfManagerGone() {
    if (!this.attached || !soundManagerIsGone(this.soundManager)) return false;
    this.detach();
    return true;
  }

  // The WebAudioSound constructor looks the file up with game.cache.audio.get(key) and throws if the
  // answer is empty, so that is the same question asked here. If the cache cannot be asked, play and
  // let start() handle the throw.
  assetIsMissing(key) {
    const cache = this.game?.cache?.audio;
    return typeof cache?.get === 'function' && !cache.get(key);
  }

  // Creates, tracks and starts one sound. Returns its record, or null if it could not play.
  // The volume and loop go in with play(): BaseSound.play merges that config into the sound's current
  // config before the sound starts.
  start(cueId, cue, volume, loop) {
    let sound = null;
    try {
      // Throws (leaving nothing behind: the sound is added to the manager only after its constructor
      // succeeded) when the audio key is not in the cache.
      sound = this.soundManager.add(cue.key, { volume, loop });
      if (!sound) return null;
      const record = { cueId, cue, sound, onComplete: null, onStop: null, onDestroy: null };
      record.onComplete = safely('sound complete handler', () => this.onSoundCompleted(record));
      record.onStop = safely('sound stop handler', () => this.onSoundStopped(record));
      record.onDestroy = safely('sound destroy handler', () => this.forget(record));
      sound.once(SOUND_COMPLETE, record.onComplete);
      sound.once(SOUND_STOP, record.onStop);
      sound.once(SOUND_DESTROY, record.onDestroy);
      if (sound.play({ volume, loop }) === false) {
        this.release(record);
        return null;
      }
      return record;
    } catch (_) {
      if (sound) this.release({ sound, onComplete: null, onStop: null, onDestroy: null });
      return null;
    }
  }

  // Drops our reference to a sound and our listeners on it. Does not touch the sound itself.
  forget(record) {
    this.sfx.delete(record);
    if (this.music === record) this.music = null;
    const { sound } = record;
    if (record.onComplete) quiet(() => sound.off(SOUND_COMPLETE, record.onComplete));
    if (record.onStop) quiet(() => sound.off(SOUND_STOP, record.onStop));
    if (record.onDestroy) quiet(() => sound.off(SOUND_DESTROY, record.onDestroy));
  }

  // Sounds destroyed behind our back (BaseSound.destroy sets pendingRemove): forget them.
  forgetGoneSounds() {
    for (const record of [...this.sfx]) if (soundIsGone(record.sound)) this.forget(record);
    if (this.music && soundIsGone(this.music.sound)) this.forget(this.music);
  }

  // The sound finished by itself. WebAudioSound.update stops it silently and emits 'complete'; destroying
  // it here is what Phaser's own one-shot play() does (BaseSoundManager.play).
  onSoundCompleted(record) {
    this.release(record);
  }

  // Someone else stopped the sound. It must NOT be destroyed right here: 'stop' is also emitted first
  // by every destroy of a playing sound (BaseSound.destroy calls stop() before it sets pendingRemove),
  // and a second destroy started from inside that emit makes the first one fail on the gain nodes the
  // second one already released (WebAudioSound.destroy). So forget it now and destroy it a moment later
  // if Phaser has not already (a destroyed sound has pendingRemove set).
  onSoundStopped(record) {
    this.forget(record);
    const { sound } = record;
    Promise.resolve().then(() => {
      if (!soundIsGone(sound)) quiet(() => sound.destroy());
    });
  }

  // Our own end of a sound: stop it, destroy it, forget it. Our listeners come off first, so the
  // 'stop' this causes is not answered.
  release(record) {
    this.forget(record);
    const { sound } = record;
    if (soundIsGone(sound)) return;
    quiet(() => sound.stop());
    quiet(() => sound.destroy());
  }
}

// The game's one shared manager. Importing this does nothing until the game attaches it.
export default new AudioManager();
