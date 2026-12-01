// The game's side of the audio layer: the list of files to load, the one-line helpers the game
// calls to make a sound, and the loader that fetches the audio after Play.
//
// It sits on top of the shared AudioManager and changes nothing about it. Everything here is
// safe to call whatever the state of audio: with no sound on the device, audio still locked, a
// missing file or a muted player, the call simply does nothing and never throws into the game.

import audio, { REASON } from './AudioManager.js';
import { CUES, audioAssets } from './cues.js';

export const MUSIC_CUE = 'emmy-hustle-theme';
export const COIN_CUES = Object.freeze(['coin-a', 'coin-b', 'coin-c']);

export { audioAssets };

// Keys of files that failed to load during this page session (a file that is not there yet, for
// example). Plain memory, no file discovery: it only stops a restarted scene asking again.
const failedThisSession = new Set();
export function resetFailedAudio() {
  failedThisSession.clear();
  settleMusicLoad();
}

// The music file's download while it is on its way, started by a scene that may since have been shut
// down: { loader, events, orphanError, onFailed }, or null when nothing is on its way.
// Phaser removes a scene loader's listeners when the scene shuts down but lets the download carry on
// and put the file in the shared cache. Without this record the game scene would download the theme a
// second time after Play and start it only when that second copy arrived. If the download then FAILS,
// the loader still announces it to anyone listening, so the scene that skipped the duplicate listens on
// that loader (orphanError), clears this record and asks again once on its own loader (onFailed), so
// nothing waits for a file that will never come. Only the music is tracked: effects that had not
// started downloading when a scene shut down are dropped by Phaser, so they are asked for again.
let musicLoad = null;

function settleMusicLoad() {
  if (!musicLoad) return;
  const { loader, events, orphanError } = musicLoad;
  musicLoad = null;
  if (orphanError) {
    try {
      loader.off(events.FILE_LOAD_ERROR, orphanError);
    } catch (_) {
      /* nothing to undo */
    }
  }
}

/** Plays a sound effect cue if the rules allow it. Never throws. */
export function playSfx(cueId, manager = audio) {
  try {
    return manager.playSfx(cueId);
  } catch (_) {
    return { ok: false, reason: REASON.ERROR };
  }
}

// Coins rotate through their three variations. A variation whose file is not there is skipped,
// so a partly supplied set still plays; any other refusal (locked, muted, cooling down) stops.
let coinIndex = 0;
export function resetCoinCycle() {
  coinIndex = 0;
}

export function playCoin(manager = audio) {
  let result = { ok: false, reason: REASON.MISSING_ASSET };
  for (let step = 0; step < COIN_CUES.length; step += 1) {
    const slot = (coinIndex + step) % COIN_CUES.length;
    result = playSfx(COIN_CUES[slot], manager);
    if (result.ok) {
      coinIndex = (slot + 1) % COIN_CUES.length;
      return result;
    }
    if (result.reason !== REASON.MISSING_ASSET) return result;
  }
  return result;
}

/**
 * Downloads the game's audio in the background. The title screen calls it first, so the theme can
 * play there, and the game scene calls it again after Play (everything is then already cached, so it
 * costs nothing). It never delays start-up: the boot step is untouched and this only starts once the
 * scene exists. Files that are
 * not there (or fail) are skipped, with one note in the console; the rest still load. A file that
 * failed is remembered for the rest of the page session, so starting the scene again neither asks
 * for it again nor repeats the note.
 *
 * The returned dispose() stops listening and, by default, stops the music, including when every file
 * was already cached and nothing needed downloading. A scene that hands over to another scene which
 * keeps the music playing (the title screen going into the game) passes stopMusicOnDispose: false.
 * The AudioManager keeps one track at a time and ignores a repeat request for the one already
 * playing, so the scenes never layer or restart the theme.
 *
 * The music is requested only once its file has loaded, and the AudioManager then starts it right
 * away or, if the browser has not unlocked audio yet, the moment Phaser announces the unlock. The
 * file's arrival is watched on the shared audio cache, not only on this scene's loader, so a download
 * the title screen started still starts the music after Play has shut that scene's loader down, and
 * the game scene does not download the same file again. If that download fails after the title screen
 * has gone, the game scene hears about it from the original loader and asks once for the music itself;
 * if that second try fails too, it is remembered and reported like any other missing file.
 *
 * @param {object} scene   the Phaser scene whose loader and cache are used
 * @param {object} options
 * @param {object} options.events   Phaser.Loader.Events (FILE_COMPLETE, FILE_LOAD_ERROR, COMPLETE)
 * @param {string} [options.baseUrl] the site base, for example import.meta.env.BASE_URL
 * @param {boolean} [options.stopMusicOnDispose] false: dispose() leaves the music playing (default true)
 * @returns {{queued: string[], dispose: () => void}}
 */
export function loadGameAudio(scene, { events, baseUrl = '/', manager = audio, cues = CUES, assets = audioAssets(cues), log = console, stopMusicOnDispose = true } = {}) {
  const nothing = { queued: [], dispose() {} };
  // No sound on this device, or the audio layer is not attached: download nothing.
  if (!manager.attached || !scene?.load || !events) return nothing;

  const musicKey = cues[MUSIC_CUE]?.key;
  const loader = scene.load;
  const cache = scene.cache?.audio;
  const failed = [];
  const queued = [];
  let ended = false; // dispose() has run: this scene asks for nothing more
  const isCached = (key) => typeof cache?.get === 'function' && Boolean(cache.get(key));
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  const urlOf = (asset) => `${base}${asset.path}`;
  const musicAsset = assets.find((asset) => asset.key === musicKey);

  const requestMusic = () => {
    try {
      manager.playMusic(MUSIC_CUE);
    } catch (_) {
      /* the audio layer never throws, but a failed request must not reach the loader */
    }
  };
  const onFile = (key) => {
    if (key === musicKey) {
      settleMusicLoad();
      requestMusic();
    }
  };
  const onError = (file) => {
    const key = file?.key ?? 'unknown';
    failed.push(key);
    failedThisSession.add(key);
    if (key === musicKey) settleMusicLoad();
  };

  // The music's arrival in the shared cache (Phaser.Cache.Events.ADD, 'add'). It outlives this scene's
  // loader, which Phaser empties when the scene shuts down. Removed by dispose(), so a scene that has
  // ended never starts music afterwards; the next scene watches for itself.
  const cacheEvents = cache?.events;
  let unwatchCache = () => {};
  if (musicKey && typeof cacheEvents?.on === 'function' && !isCached(musicKey) && !failedThisSession.has(musicKey)) {
    const onCacheAdd = (_cache, key) => {
      if (key !== musicKey) return;
      unwatchCache();
      settleMusicLoad();
      requestMusic();
    };
    cacheEvents.on('add', onCacheAdd);
    unwatchCache = () => {
      try {
        cacheEvents.off('add', onCacheAdd);
      } catch (_) {
        /* nothing to undo */
      }
    };
  }
  const onDone = () => {
    if (failed.length > 0) log.info(`[Audio] Not loaded (file missing or unreadable): ${failed.join(', ')}. The game carries on without them.`);
    failed.length = 0; // a later load on this loader (the music retry) reports only its own failures
  };

  let listening = false;
  const listen = () => {
    if (listening) return;
    listening = true;
    loader.on(events.FILE_COMPLETE, onFile);
    loader.on(events.FILE_LOAD_ERROR, onError);
    loader.on(events.COMPLETE, onDone);
  };

  const stopMusic = () => {
    unwatchCache();
    if (!stopMusicOnDispose) return; // handed over: the next scene keeps the music playing
    try {
      manager.stopMusic();
    } catch (_) {
      /* shutting the scene down must never fail because of audio */
    }
  };

  // The download an earlier scene started has failed: ask for the music once on this scene's own
  // loader. Never while the scene is over, once the file is in the cache, or after a failure this
  // loader already reported. A failure of this second try is handled by onError like any other file.
  const retryMusic = () => {
    if (ended || !musicAsset || isCached(musicKey) || failedThisSession.has(musicKey)) return;
    musicLoad = { loader, events, orphanError: null, onFailed: null };
    listen();
    loader.audio(musicKey, urlOf(musicAsset));
    queued.push(musicKey);
    loader.start(); // starts a new load, or adds the file to one still running
  };

  // The music is already on its way from an earlier scene. If that was this very loader, our own
  // listeners hear any failure; otherwise listen on the earlier loader, which still reports it.
  const watchEarlierDownload = () => {
    const pending = musicLoad;
    if (pending.loader === loader) {
      listen();
      return;
    }
    pending.onFailed = retryMusic; // the newest scene that needs the music is the one that asks again
    if (pending.orphanError) return;
    pending.orphanError = (file) => {
      if (file?.key !== musicKey || musicLoad !== pending) return;
      const askAgain = pending.onFailed;
      settleMusicLoad(); // nothing is on its way any more, so nothing can be left waiting
      if (askAgain) askAgain();
    };
    pending.loader.on(pending.events.FILE_LOAD_ERROR, pending.orphanError);
  };

  for (const asset of assets) {
    if (isCached(asset.key)) {
      if (asset.key === musicKey) requestMusic(); // already loaded (for example the scene started again)
      continue;
    }
    if (failedThisSession.has(asset.key)) continue; // failed earlier this session: do not ask or log again
    if (asset.key === musicKey && musicLoad) {
      watchEarlierDownload(); // an earlier scene's download is still arriving; the cache watch above starts it
      continue;
    }
    if (asset.key === musicKey) musicLoad = { loader, events, orphanError: null, onFailed: null };
    loader.audio(asset.key, urlOf(asset));
    queued.push(asset.key);
  }

  // The disposer always stops music when asked to (even if everything was cached and nothing needed
  // downloading), and stops listening to the loader.
  const dispose = () => {
    ended = true;
    if (musicLoad && musicLoad.onFailed === retryMusic) musicLoad.onFailed = null; // a failure after this point is only cleared, never retried
    if (listening) {
      loader.off(events.FILE_COMPLETE, onFile);
      loader.off(events.FILE_LOAD_ERROR, onError);
      loader.off(events.COMPLETE, onDone);
    }
    stopMusic(); // also stops watching the cache
  };

  // Nothing to download (all cached, all known to be missing, or the music is coming from earlier).
  if (queued.length === 0) return { queued, dispose };

  listen();
  loader.start();
  return { queued, dispose };
}
