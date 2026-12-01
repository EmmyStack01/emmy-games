// OPTIONAL browser contract check. NOT part of the game, the build or `npm test`.
//
// It asks the REAL installed Phaser (whatever version `npm install` put in node_modules) the questions
// the AudioManager relies on, and prints one PASS / FAIL / INFO line per question. INFO lines report a
// value that is shown for the record but is not a pass/fail rule.
//
// Run it (Command Prompt, from games\emmy-hustle):   npm run dev
// then open (desktop Chrome):  http://localhost:5173/emmy-hustle/_browser-checks-optional/phaser-audio-contract/index.html
// (use the address Vite prints; for Android Chrome use `npm run dev -- --host` and the Network address.)

import Phaser from 'phaser';
import { AudioManager, REASON } from '../../src/audio/AudioManager.js';

const out = document.getElementById('out');
const results = [];
window.__contractResults = results;

const lines = [];
function report(status, name, detail = '') {
  results.push({ status, name, detail });
  lines.push(`<span class="${status}">${status}</span>  ${name}${detail ? '  -  ' + detail : ''}`);
  out.innerHTML = lines.join('\n');
  console.log(`[contract] ${status} ${name} ${detail}`);
}
const pass = (name, detail) => report('PASS', name, detail);
const fail = (name, detail) => report('FAIL', name, detail);
const info = (name, detail) => report('INFO', name, detail);
function check(name, ok, detail = '') { (ok ? pass : fail)(name, detail); return ok; }
async function step(name, fn) {
  try { await fn(); } catch (error) { fail(name, `threw: ${error && error.message ? error.message : error}`); }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(test, ms = 4000) {
  const end = performance.now() + ms;
  while (performance.now() < end) { if (test()) return true; await sleep(20); }
  return test();
}

// Errors thrown inside Phaser's own loop (for example during a game destroy) would only show up here.
const uncaught = [];
window.addEventListener('error', (event) => uncaught.push(event.message));

// Stand-in preferences: the AudioManager only needs three values and an event emitter. This keeps the
// check away from the player's real saved settings.
class Prefs extends Phaser.Events.EventEmitter {
  constructor() { super(); this.audioMuted = false; this.musicVolume = 0.7; this.sfxVolume = 0.8; }
  set(key, value) { this[key] = value; this.emit('audio-changed', { changed: key }); }
}

const CUES = {
  blip: { channel: 'sfx', key: 'contract-blip' }, // 0.15 s, ends by itself
  music: { channel: 'music', key: 'contract-music', volume: 0.5 }, // 4 s, looped
  music2: { channel: 'music', key: 'contract-music2' },
  ghost: { channel: 'sfx', key: 'contract-not-loaded' }, // never added to the cache
};

function makeGame(config = {}) {
  return new Phaser.Game({ type: Phaser.HEADLESS, width: 16, height: 16, banner: false, scene: {}, ...config });
}
function tone(context, seconds) {
  const rate = context.sampleRate;
  const buffer = context.createBuffer(1, Math.max(1, Math.floor(rate * seconds)), rate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.sin((2 * Math.PI * 440 * i) / rate) * 0.1;
  return buffer;
}
const eventsOf = (sound, names) => { const seen = []; names.forEach((n) => sound.on(n, () => seen.push(n))); return seen; };
const near = (a, b) => Math.abs(a - b) < 1e-6;

async function part1() {
  const game = makeGame();
  window.__game = game;
  await until(() => game.isBooted);
  const sm = game.sound;
  const isWeb = sm instanceof Phaser.Sound.WebAudioSoundManager;

  info('Phaser version', Phaser.VERSION);
  check('Phaser is 3.90.0', Phaser.VERSION === '3.90.0', Phaser.VERSION);
  check('the game got the Web Audio sound manager', isWeb, sm.constructor && sm.constructor.name);
  if (!isWeb) { fail('Part 1 stops here', 'the rest of the checks need Web Audio'); return null; }

  info('AudioContext state at start', sm.context.state);
  check('locked starts true exactly when the context starts suspended', sm.locked === (sm.context.state === 'suspended'), `locked=${sm.locked}`);

  const buffers = { 'contract-blip': tone(sm.context, 0.15), 'contract-music': tone(sm.context, 4), 'contract-music2': tone(sm.context, 4) };
  for (const [key, buffer] of Object.entries(buffers)) game.cache.audio.add(key, buffer);
  check('cache.audio.add / get round-trips a generated AudioBuffer', game.cache.audio.get('contract-blip') === buffers['contract-blip']);
  check('cache.audio.get returns a falsy value for a key that was never added', !game.cache.audio.get('contract-not-loaded'));

  await step('add() with a missing key', () => {
    const before = sm.sounds.length;
    let message = '';
    try { sm.add('contract-not-loaded'); } catch (error) { message = String(error.message); }
    check('add() throws for a key that is not in the cache', /not found in cache/.test(message), message);
    check('a failed add() leaves nothing in sound manager.sounds', sm.sounds.length === before);
  });

  await step('volume and config', () => {
    const sound = sm.add('contract-blip', { volume: 0.4 });
    check('add(key, {volume}) returns a WebAudioSound', sound instanceof Phaser.Sound.WebAudioSound);
    const ok = sound.play({ volume: 0.3, loop: true });
    check('play(config) returns true', ok === true);
    check('play(config) merges volume and loop into currentConfig', near(sound.currentConfig.volume, 0.3) && sound.currentConfig.loop === true,
      `volume=${sound.currentConfig.volume} loop=${sound.currentConfig.loop}`);
    sound.setVolume(0.25);
    check('setVolume() records the value in currentConfig.volume at once', near(sound.currentConfig.volume, 0.25), `${sound.currentConfig.volume}`);
    info('volume getter read straight after setVolume(0.25)', `${sound.volume} (it reads the gain node; the AudioManager never reads it)`);
    sound.destroy();
  });

  await step('stop and destroy event order', () => {
    const a = sm.add('contract-blip');
    a.play();
    const seenA = eventsOf(a, ['stop', 'complete', 'destroy']);
    a.stop();
    check('stop() of a playing sound emits only "stop"', JSON.stringify(seenA) === '["stop"]', JSON.stringify(seenA));
    a.destroy();

    const b = sm.add('contract-blip');
    b.play();
    const seenB = eventsOf(b, ['stop', 'complete', 'destroy']);
    b.destroy();
    check('destroy() of a playing sound emits "stop" then "destroy"', JSON.stringify(seenB) === '["stop","destroy"]', JSON.stringify(seenB));
    check('a destroyed sound has pendingRemove = true', b.pendingRemove === true);
    let threw = false;
    try { b.setVolume(0.5); } catch (_) { threw = true; }
    check('setVolume() on a destroyed sound throws (so the AudioManager never touches one)', threw);

    const c = sm.add('contract-blip');
    c.play();
    c.once('stop', () => c.destroy());
    let hazard = '';
    try { c.destroy(); } catch (error) { hazard = error.constructor.name; }
    check('destroy() started from inside the "stop" event throws (the reason the AudioManager defers it)', hazard !== '', hazard || 'did NOT throw: the deferral is then unnecessary but harmless');
  });

  await step('no-audio game', async () => {
    const quiet = makeGame({ audio: { noAudio: true } });
    await until(() => quiet.isBooted);
    check('audio.noAudio gives NoAudioSoundManager', quiet.sound instanceof Phaser.Sound.NoAudioSoundManager);
    check('NoAudioSoundManager.locked is false', quiet.sound.locked === false);
    const probe = new AudioManager({ settings: new Prefs(), cues: CUES });
    check('AudioManager refuses the no-audio game', probe.attach(quiet) === false && !probe.attached);
    check('...and added no listener to it', quiet.sound.listenerCount('unlocked') === 0);
    quiet.destroy(true);
  });

  const prefs = new Prefs();
  const audio = new AudioManager({ settings: prefs, cues: CUES });
  window.__audio = audio;
  await step('attach / detach listeners', () => {
    const base = game.events.listenerCount('destroy');
    check('attach() to the real game returns true', audio.attach(game) === true);
    audio.attach(game);
    check('attach twice adds one listener each', sm.listenerCount('unlocked') === 1 && prefs.listenerCount('audio-changed') === 1 && game.events.listenerCount('destroy') === base + 1);
    audio.detach();
    check('detach removes them all', sm.listenerCount('unlocked') === 0 && prefs.listenerCount('audio-changed') === 0 && game.events.listenerCount('destroy') === base);
    audio.attach(game);
  });

  await step('locked behaviour', () => {
    if (!sm.locked) { info('Locked checks skipped', 'the context was already running, so audio is not locked in this browser'); return; }
    const before = sm.sounds.length;
    check('playSfx while locked is refused', audio.playSfx('blip').reason === REASON.LOCKED);
    check('playMusic while locked is remembered', audio.playMusic('music').reason === REASON.PENDING_LOCKED);
    check('nothing was added to Phaser while locked', sm.sounds.length === before);
  });

  await step('missing asset through the AudioManager', () => {
    if (sm.locked) { info('Missing-asset check skipped', 'needs unlocked audio; it is repeated in Part 2'); return; }
    check('a cue whose file never loaded is refused as missing', audio.playSfx('ghost').reason === REASON.MISSING_ASSET);
  });

  return { game, sm, prefs, audio };
}

async function part2({ game, sm, prefs, audio }) {
  const unlockedEvents = [];
  let lockedAtEmit = null;
  sm.on('unlocked', () => { unlockedEvents.push(performance.now()); lockedAtEmit = sm.locked; });

  if (sm.locked) {
    check('audio unlocks after the tap (Phaser\'s own listeners)', await until(() => sm.locked === false, 6000), `context=${sm.context.state}`);
    await sleep(100);
    check('"unlocked" was emitted once, with locked already false', unlockedEvents.length === 1 && lockedAtEmit === false, `emitted ${unlockedEvents.length}x, locked at emit=${lockedAtEmit}`);
  } else {
    info('Unlock checks', 'the context was never locked in this browser, so "unlocked" is never emitted');
  }

  await step('waiting music starts on unlock', async () => {
    if (!audio.status.requestedMusic) audio.playMusic('music'); // audio was never locked in this browser: start it now
    await until(() => audio.status.musicPlaying === 'music', 3000);
    const status = audio.status;
    check('the remembered music started exactly once', status.musicPlaying === 'music' && sm.sounds.filter((s) => s.key === 'contract-music').length === 1, JSON.stringify(status));
  });

  await step('mute and volume', () => {
    const music = audio.music && audio.music.sound;
    if (!music) { fail('mute and volume', 'no music to test with'); return; }
    check('music loops with the cue volume 0.7 x 0.5', music.currentConfig.loop === true && near(music.currentConfig.volume, 0.35), `${music.currentConfig.volume}`);
    const globalMute = sm.mute;
    const globalVolume = sm.volume;
    prefs.set('audioMuted', true);
    check('mute sets the sound volume to 0 and keeps playing', near(music.currentConfig.volume, 0) && music.isPlaying === true);
    prefs.set('musicVolume', 0.4);
    check('a volume change while muted stays silent', near(music.currentConfig.volume, 0));
    prefs.set('audioMuted', false);
    check('unmute restores the new level (0.4 x 0.5)', near(music.currentConfig.volume, 0.2), `${music.currentConfig.volume}`);
    prefs.set('musicVolume', 0.7);
    check('Phaser\'s own manager mute and volume were not changed', sm.mute === globalMute && sm.volume === globalVolume);
  });

  await step('music replacement', async () => {
    const old = audio.music && audio.music.sound;
    audio.playMusic('music2');
    check('the old track is destroyed (pendingRemove) with no listeners left', old.pendingRemove === true && old.eventNames().length === 0);
    check('the new track is the only one playing', audio.status.musicPlaying === 'music2' && sm.sounds.filter((s) => s.isPlaying).length === 1);
    await sleep(150);
    check('Phaser drops the destroyed sound from manager.sounds on a later step', !sm.sounds.includes(old));
  });

  await step('effect completing by itself', async () => {
    check('playSfx plays once unlocked', audio.playSfx('blip').ok === true);
    const sound = [...audio.sfx][0].sound;
    const seen = eventsOf(sound, ['stop', 'complete']);
    check('the effect ends by itself', await until(() => audio.status.sfxPlaying === 0, 4000));
    check('completion emitted "complete" and no "stop"', seen.includes('complete') && !seen.includes('stop'), JSON.stringify(seen));
    check('it was destroyed and left no listener', sound.pendingRemove === true && sound.eventNames().length === 0);
  });

  await step('stopAll by someone else', async () => {
    audio.playSfx('blip');
    const sfx = [...audio.sfx][0].sound;
    const music = audio.music.sound;
    sm.stopAll();
    check('stopAll is noticed straight away', audio.status.sfxPlaying === 0 && audio.status.musicPlaying === null);
    await sleep(30);
    check('the stopped sounds are destroyed a moment later', sfx.pendingRemove === true && music.pendingRemove === true);
  });

  await step('external destroy and stale music', async () => {
    check('music can be started again', audio.playMusic('music').ok === true);
    const music = audio.music.sound;
    let threw = '';
    try { sm.removeByKey('contract-music'); } catch (error) { threw = error.message; }
    check('removeByKey (an external destroy) throws nothing', threw === '', threw);
    check('the destroyed music is forgotten', audio.status.musicPlaying === null && music.pendingRemove === true);
    check('asking for it again plays a fresh copy', audio.playMusic('music').reason === REASON.PLAYING);
    check('a cue whose file never loaded is refused as missing', audio.playSfx('ghost').reason === REASON.MISSING_ASSET);
  });

  await step('game destruction', async () => {
    const base = uncaught.length;
    const events = game.events;
    game.destroy(true);
    check('the game finished destroying', await until(() => game.pendingDestroy === false && audio.attached === false, 4000));
    await sleep(100);
    check('no error was thrown inside Phaser during the destroy', uncaught.length === base, uncaught.slice(base).join(' | '));
    check('the AudioManager let go of the game', audio.attached === false && audio.game === null);
    check('no settings listener is left', prefs.listenerCount('audio-changed') === 0);
    check('no AudioManager listener is left on the game events', events.listenerCount('destroy') === 0);
    check('playing after the destroy is refused, not thrown', audio.playSfx('blip').reason === REASON.DETACHED);
  });
}

function summary() {
  const count = (s) => results.filter((r) => r.status === s).length;
  const text = `CONTRACT SUMMARY: ${count('PASS')} PASS, ${count('FAIL')} FAIL, ${count('INFO')} INFO (Phaser ${Phaser.VERSION})`;
  lines.push('', `<b>${text}</b>`);
  out.innerHTML = lines.join('\n');
  console.log(`[contract] ${text}`);
  window.__contractDone = true;
}

(async () => {
  let context = null;
  await step('Part 1', async () => { context = await part1(); });
  if (!context) { summary(); return; }
  lines.push('', 'Part 1 done. Tap the button above to run Part 2.');
  out.innerHTML = lines.join('\n');
  document.getElementById('go').addEventListener('click', async () => {
    document.getElementById('go').disabled = true;
    await step('Part 2', () => part2(context));
    summary();
  });
})();
