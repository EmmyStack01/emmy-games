import Phaser from 'phaser';

// Player preferences, persisted to localStorage.
// This is the single place that knows how settings are stored, so the storage
// mechanism can be swapped later without touching any UI or game code.
//
// These are preferences only. Saved progress (money, coins, missions) lives in the
// separate save system under its own keys; nothing here reads or writes it.

const STORAGE_KEY = 'emmys-hustle:settings:v1';

export const DEFAULT_MUSIC_VOLUME = 0.7;
export const DEFAULT_SFX_VOLUME = 0.8;

const DEFAULTS = {
  joystickSide: 'right',
  audioMuted: false,
  musicVolume: DEFAULT_MUSIC_VOLUME,
  sfxVolume: DEFAULT_SFX_VOLUME,
};

const VALID = {
  joystickSide: ['left', 'right'],
};

// Event names, so listeners do not depend on typed strings.
export const SETTINGS_EVENTS = Object.freeze({
  JOYSTICK_SIDE_CHANGED: 'joystick-side-changed',
  AUDIO_CHANGED: 'audio-changed',
});

// A volume is a real number from 0 to 1. Anything outside that range is clamped into it, and the
// value is rounded to two decimals so repeated nudges never drift (0.1 + 0.2 and the like).
// Anything that is not a finite number (text, null, NaN, Infinity...) is not a volume: returns null.
function cleanVolume(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const clamped = Math.min(1, Math.max(0, value));
  return Math.round(clamped * 100) / 100;
}

// Mute is a true boolean only (not "true", 1, 0 or null).
function cleanMuted(value) {
  return typeof value === 'boolean' ? value : null;
}

class Settings extends Phaser.Events.EventEmitter {
  constructor() {
    super();
    this.values = { ...DEFAULTS, ...this.load() };
  }

  get joystickSide() {
    return this.values.joystickSide;
  }

  get audioMuted() {
    return this.values.audioMuted;
  }

  get musicVolume() {
    return this.values.musicVolume;
  }

  get sfxVolume() {
    return this.values.sfxVolume;
  }

  // A copy of the audio preferences (changing it does not change the settings).
  get audio() {
    return {
      audioMuted: this.values.audioMuted,
      musicVolume: this.values.musicVolume,
      sfxVolume: this.values.sfxVolume,
    };
  }

  setJoystickSide(side) {
    if (!VALID.joystickSide.includes(side)) return;
    if (side === this.values.joystickSide) return;
    this.values.joystickSide = side;
    this.save();
    this.emit(SETTINGS_EVENTS.JOYSTICK_SIDE_CHANGED, side);
  }

  setAudioMuted(muted) {
    const clean = cleanMuted(muted);
    if (clean === null) return;
    if (clean === this.values.audioMuted) return;
    this.values.audioMuted = clean;
    this.save();
    this.emitAudioChanged('audioMuted');
  }

  setMusicVolume(volume) {
    this.setVolume('musicVolume', volume);
  }

  setSfxVolume(volume) {
    this.setVolume('sfxVolume', volume);
  }

  setVolume(key, volume) {
    const clean = cleanVolume(volume);
    if (clean === null) return;
    if (clean === this.values[key]) return;
    this.values[key] = clean;
    this.save();
    this.emitAudioChanged(key);
  }

  // Sent after the new value is stored and saved, so a listener can read it straight away.
  // `changed` names the one setting that just changed; the rest of the payload is the full picture.
  emitAudioChanged(changed) {
    this.emit(SETTINGS_EVENTS.AUDIO_CHANGED, { ...this.audio, changed });
  }

  // Reads saved values, keeping only known keys with valid values.
  // Old files (which only had joystickSide) simply get the defaults for everything newer.
  load() {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const clean = {};
      Object.keys(VALID).forEach((key) => {
        if (VALID[key].includes(parsed[key])) clean[key] = parsed[key];
      });
      const muted = cleanMuted(parsed.audioMuted);
      if (muted !== null) clean.audioMuted = muted;
      ['musicVolume', 'sfxVolume'].forEach((key) => {
        const volume = cleanVolume(parsed[key]);
        if (volume !== null) clean[key] = volume;
      });
      return clean;
    } catch (_) {
      return {}; // storage unavailable or corrupt: use defaults
    }
  }

  save() {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(this.values));
    } catch (_) {
      /* storage blocked or full: the setting still works for this session */
    }
  }
}

// The class is exported too, so tests can make independent copies. The game uses the one below.
export { Settings };

export default new Settings();