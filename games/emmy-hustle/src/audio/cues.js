// The cue table: the logical sounds the game can ask for, each with the rules for playing it.
// A "cue" is a name the game uses ("coin", "title-theme"), mapped to the Phaser audio key of the
// file that will be loaded for it, plus how loud it is and how often it may play.
//
// Stage 5: the real cues. Each cue's file is public/assets/audio/<music|sfx>/<key>.ogg (see
// gameAudio.js). A cue whose file has not been supplied yet is simply silent: the audio layer
// refuses it as 'missing-asset' and the game carries on.
//
// The volumes below are STARTING LEVELS, chosen before any file was heard. Tune them by ear on a
// phone speaker once the real files are in (they are multiplied by the player's music or effects
// volume).
//
// This file is plain data and checks, with no Phaser, browser or game imports.

export const CHANNELS = Object.freeze({ MUSIC: 'music', SFX: 'sfx' });

// What a cue gets for any rule it does not set.
export const CUE_DEFAULTS = Object.freeze({
  volume: 1, // 0..1, multiplied with the channel volume the player chose
  maxConcurrent: 1, // how many copies of this cue may sound at once (more are dropped, not queued)
  cooldownMs: 0, // minimum time between two starts of this cue
});

/**
 * One cue, written out in full:
 *   { channel: 'sfx' | 'music', key: 'phaser-audio-key',
 *     volume?: 0..1, loop?: boolean (music defaults to true, effects to false),
 *     maxConcurrent?: whole number >= 1 (effects only), cooldownMs?: number >= 0 }
 */
export const CUES = Object.freeze({
  // Background music: one looping track, the Emmy's Hustle theme. It plays on the title screen and
  // carries on through the game. It starts low (0.4 x the Music slider's default 0.7 = 0.28) so the
  // sound effects stay clear over it; the player can still raise or lower it with the Music slider.
  'emmy-hustle-theme': { channel: 'music', key: 'music-emmy-hustle-theme', volume: 0.4 },

  // Coin collection: three variations of one sound, played in turn (see playCoin in gameAudio.js).
  'coin-a': { channel: 'sfx', key: 'sfx-coin-01', volume: 0.6, maxConcurrent: 2, cooldownMs: 40 },
  'coin-b': { channel: 'sfx', key: 'sfx-coin-02', volume: 0.6, maxConcurrent: 2, cooldownMs: 40 },
  'coin-c': { channel: 'sfx', key: 'sfx-coin-03', volume: 0.6, maxConcurrent: 2, cooldownMs: 40 },

  // Mission moments. The reward sound plays on its own: no coin sound is layered on it.
  'offer-open': { channel: 'sfx', key: 'sfx-offer-open', volume: 0.7 },
  'mission-accept': { channel: 'sfx', key: 'sfx-mission-accept', volume: 0.7 },
  'mission-pickup': { channel: 'sfx', key: 'sfx-mission-pickup', volume: 0.7 },
  'mission-complete': { channel: 'sfx', key: 'sfx-mission-complete', volume: 0.8 },

  // Settings, buttons, options and declining an offer.
  'ui-tap': { channel: 'sfx', key: 'sfx-ui-tap', volume: 0.5, cooldownMs: 80 },
});

const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);

// Returns a list of plain-English problems with a cue definition (empty list = fine).
export function validateCue(id, cue) {
  const problems = [];
  const name = `cue "${id}"`;
  if (typeof id !== 'string' || id.trim() === '') problems.push('a cue needs a non-empty name');
  if (cue === null || typeof cue !== 'object' || Array.isArray(cue)) return [...problems, `${name} must be an object`];
  if (cue.channel !== CHANNELS.MUSIC && cue.channel !== CHANNELS.SFX) problems.push(`${name}: channel must be "music" or "sfx"`);
  if (typeof cue.key !== 'string' || cue.key.trim() === '') problems.push(`${name}: key must be a non-empty string`);
  if (cue.volume !== undefined && !(isFiniteNumber(cue.volume) && cue.volume >= 0 && cue.volume <= 1)) problems.push(`${name}: volume must be 0 to 1`);
  if (cue.loop !== undefined && typeof cue.loop !== 'boolean') problems.push(`${name}: loop must be true or false`);
  if (cue.maxConcurrent !== undefined && !(Number.isInteger(cue.maxConcurrent) && cue.maxConcurrent >= 1)) problems.push(`${name}: maxConcurrent must be a whole number, 1 or more`);
  if (cue.cooldownMs !== undefined && !(isFiniteNumber(cue.cooldownMs) && cue.cooldownMs >= 0)) problems.push(`${name}: cooldownMs must be 0 or more`);
  return problems;
}

// Fills in defaults. Only call this on a cue that passed validateCue.
export function completeCue(cue) {
  return Object.freeze({
    channel: cue.channel,
    key: cue.key,
    volume: cue.volume ?? CUE_DEFAULTS.volume,
    loop: cue.loop ?? cue.channel === CHANNELS.MUSIC,
    maxConcurrent: cue.maxConcurrent ?? CUE_DEFAULTS.maxConcurrent,
    cooldownMs: cue.cooldownMs ?? CUE_DEFAULTS.cooldownMs,
  });
}

// Turns a table into { cues, problems }. A bad cue is left out (and reported), never thrown, so one
// typo in a future cue cannot stop the game from starting.
export function normaliseCues(table) {
  const cues = new Map();
  const problems = [];
  const entries = table && typeof table === 'object' ? Object.entries(table) : [];
  for (const [id, cue] of entries) {
    const found = validateCue(id, cue);
    if (found.length > 0) problems.push(...found);
    else cues.set(id, completeCue(cue));
  }
  return { cues, problems };
}

// Every audio file the game may load, worked out from the cue table (one entry per Phaser key).
// The path is relative to the site base: public/assets/audio/<music|sfx>/<key>.ogg. Kept here, with
// no Phaser import, so the command-line audio tool can use the same list as the game.
export function audioAssets(cues = CUES) {
  const seen = new Map();
  for (const cue of Object.values(cues)) {
    if (seen.has(cue.key)) continue;
    const folder = cue.channel === CHANNELS.MUSIC ? 'music' : 'sfx';
    seen.set(cue.key, { key: cue.key, channel: cue.channel, path: `assets/audio/${folder}/${cue.key}.ogg` });
  }
  return [...seen.values()];
}
