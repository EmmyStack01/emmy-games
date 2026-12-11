// The game's one connection to Vatar (the Vatar Games SDK v1).
//
// The SDK itself is the official script from https://lagoslife.app/sdk/vatar-games-v1.js. It is NOT
// bundled or copied here: index.html loads it with an optional, non-blocking <script> tag, and this
// module only talks to the global `Vatar` object that script creates.
//
// What this module does, and nothing more:
//   - waits (without ever blocking the game) for the SDK to appear, and gives up quietly if it does not
//   - calls Vatar.init() and keeps what comes back: player, session, mode, theme
//   - registers Vatar.onPause / onResume / onTheme exactly once
//   - on pause: freezes the game (Phaser's own game.pause(), but only if nothing else has already paused
//     it) and silences the audio layer by ducking its master volume to 0; on resume: undoes exactly what
//     it did, so a game that something else paused stays paused
//
// What it deliberately does NOT do:
//   - touch scenes, missions, saves, progress, controls or balance; it imports none of them
//   - start, stop or restart any music or effect (the AudioManager keeps its one track and its own
//     rules, so nothing can be duplicated); it only uses the AudioManager's existing master volume,
//     which exists for exactly this kind of ducking
//   - hold any secret. The three Vatar credentials belong on the server side only. The session value
//     Vatar hands the game is a short-lived token for the backend stage; it is kept out of the public
//     state snapshot and is never logged
//   - get in the way of normal play. Outside Vatar (a plain browser tab), with the SDK blocked or
//     offline, or when init fails, the game simply runs as it always did.
//
// Nothing here imports Phaser, so it can be tested in plain Node.

export const SDK_ELEMENT_ID = 'vatar-sdk'; // the <script> tag in index.html

export const STATUS = Object.freeze({
  IDLE: 'idle', // start() has not been called
  WAITING: 'waiting', // looking for the SDK / waiting for init() to answer
  UNAVAILABLE: 'unavailable', // the SDK never appeared (blocked, offline, or not on this page)
  NOT_FRAMED: 'not_framed', // the SDK is here but the game is not inside Vatar (a normal browser tab)
  ERROR: 'error', // init() failed for some other reason
  READY: 'ready', // init() succeeded: running inside Vatar
});

export const THEMES = Object.freeze(['dark', 'light']);
export const MODES = Object.freeze(['live', 'test']);

const SDK_METHODS = ['init', 'onPause', 'onResume', 'onTheme'];
// Needed only by purchaseApi(). Deliberately NOT part of SDK_METHODS: an SDK without them still gets pause,
// resume and theme handling exactly as before, it just cannot sell anything.
const PURCHASE_METHODS = ['session', 'purchase', 'purchases', 'onPurchase'];
const DEFAULT_WAIT_MS = 15000; // only a ceiling: waiting never blocks anything, and a failed download ends it at once
const POLL_MS = 100;

const noop = () => {};

/** True when `sdk` has every method this module uses (a half-loaded or different-version object is refused). */
export function isUsableSdk(sdk) {
  return Boolean(sdk) && SDK_METHODS.every((name) => typeof sdk[name] === 'function');
}

function defaultElement() {
  try {
    return globalThis.document?.getElementById?.(SDK_ELEMENT_ID) ?? null;
  } catch (_) {
    return null;
  }
}

/**
 * Resolves with the Vatar SDK object, or null if it does not turn up. Never rejects, never throws.
 *
 * The <script> in index.html is async, so it may already have run, may still be downloading, or may
 * fail. All three are handled: look now, then watch the tag's load / error events, with a slow poll
 * and a ceiling as the safety net. A download that fails ends the wait immediately.
 *
 * @param {object} [options]
 * @param {() => any} [options.getSdk]       reads the SDK global (default: globalThis.Vatar)
 * @param {object|null} [options.element]    the SDK <script> element (default: #vatar-sdk)
 * @param {number} [options.timeoutMs]
 * @param {number} [options.pollMs]
 * @param {Function} [options.setTimer]      timer functions, replaceable in tests
 * @param {Function} [options.clearTimer]
 */
export function waitForVatarSdk({
  getSdk = () => globalThis.Vatar,
  element = defaultElement(),
  timeoutMs = DEFAULT_WAIT_MS,
  pollMs = POLL_MS,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
} = {}) {
  return new Promise((resolve) => {
    let done = false;
    let pollTimer = null;
    let limitTimer = null;

    const read = () => {
      try {
        const sdk = getSdk();
        return isUsableSdk(sdk) ? sdk : null;
      } catch (_) {
        return null;
      }
    };
    const finish = (sdk) => {
      if (done) return;
      done = true;
      clearTimer(pollTimer);
      clearTimer(limitTimer);
      try {
        element?.removeEventListener?.('load', onLoad);
        element?.removeEventListener?.('error', onError);
      } catch (_) {
        /* nothing to undo */
      }
      resolve(sdk);
    };
    const onLoad = () => finish(read()); // the script has run: it either defined Vatar or it never will
    const onError = () => finish(null); // the download failed
    const poll = () => {
      if (done) return;
      const sdk = read();
      if (sdk) finish(sdk);
      else pollTimer = setTimer(poll, pollMs);
    };

    const now = read();
    if (now) {
      finish(now);
      return;
    }
    try {
      element?.addEventListener?.('load', onLoad);
      element?.addEventListener?.('error', onError);
    } catch (_) {
      /* the poll below still covers it */
    }
    limitTimer = setTimer(() => finish(read()), timeoutMs);
    pollTimer = setTimer(poll, pollMs);
  });
}

// Only a short lowercase code ever reaches the console, never a message that could hold anything else.
function safeCode(error) {
  const code = error?.code;
  return typeof code === 'string' && /^[a-z_]{1,32}$/.test(code) ? code : 'error';
}

const cleanText = (value) => (typeof value === 'string' ? value : '');

// What init() should have returned: { player: { id, name, avatar }, session, mode, theme }.
// Returns the parts the game keeps, or null if the reply is not usable (no player id or no session).
function readInitReply(reply) {
  const player = reply?.player;
  const id = typeof player?.id === 'string' || Number.isFinite(player?.id) ? String(player.id) : '';
  const session = typeof reply?.session === 'string' ? reply.session : '';
  if (!id || !session) return null;
  return {
    player: Object.freeze({ id, name: cleanText(player.name), avatar: typeof player.avatar === 'string' && player.avatar ? player.avatar : null }),
    session,
    mode: MODES.includes(reply.mode) ? reply.mode : null,
    theme: THEMES.includes(reply.theme) ? reply.theme : null,
  };
}

export class VatarBridge {
  /**
   * @param {object} [options]
   * @param {() => any} [options.getSdk]  reads the SDK global (default: globalThis.Vatar)
   * @param {Function} [options.wait]     finds the SDK (default: waitForVatarSdk); replaceable in tests
   * @param {object} [options.log]        { info, warn } (default: console)
   */
  constructor({ getSdk = () => globalThis.Vatar, wait = waitForVatarSdk, log = console } = {}) {
    this.getSdk = getSdk;
    this.wait = wait;
    this.log = log;
    this.listeners = new Set();

    // One fixed function per callback, so the SDK is only ever given the same three functions.
    this.handlePause = () => this.pause();
    this.handleResume = () => this.resume();
    this.handleTheme = (theme) => this.setTheme(theme);

    this.resetState();
  }

  resetState() {
    this.status = STATUS.IDLE;
    this.sdk = null;
    this.context = { game: null, audio: null };
    this.startPromise = null;
    this.unsubscribers = [];
    this.stopped = false;
    this.playerInfo = null;
    this.sessionToken = null; // kept apart from the state snapshot on purpose
    this.modeValue = null;
    this.themeValue = null;
    this.errorCode = null;
    this.paused = false;
    this.savedMaster = null; // the audio master volume to put back on resume
    this.gamePausedByUs = false;
  }

  /* ------------------------------------------------------------ reading */

  get player() {
    return this.playerInfo;
  }

  get mode() {
    return this.modeValue;
  }

  get theme() {
    return this.themeValue;
  }

  get inVatar() {
    return this.status === STATUS.READY;
  }

  /** The session token Vatar gave this game, for the later server stage. Not part of getState(); never log it. */
  getSession() {
    return this.sessionToken;
  }

  /** A plain snapshot for the game and for tests. It never contains the session token. */
  getState() {
    return {
      status: this.status,
      available: this.sdk !== null,
      inVatar: this.inVatar,
      player: this.playerInfo ? { ...this.playerInfo } : null,
      hasSession: this.sessionToken !== null,
      mode: this.modeValue,
      theme: this.themeValue,
      paused: this.paused,
      ownsGamePause: this.gamePausedByUs, // true only while Vatar itself is holding the game paused
      errorCode: this.errorCode,
    };
  }

  /** Calls fn(kind, state) for 'ready', 'unavailable', 'not_framed', 'error', 'pause', 'resume' and 'theme'. Returns an unsubscribe function. */
  onChange(fn) {
    if (typeof fn !== 'function') return noop;
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  notify(kind) {
    for (const fn of [...this.listeners]) {
      try {
        fn(kind, this.getState());
      } catch (_) {
        /* a listener's mistake must never reach the game or the SDK */
      }
    }
  }

  /* ------------------------------------------------------------ purchases */

  /**
   * The Vatar calls the purchase service needs, and nothing else, or null when purchases must not be used.
   * It is null unless init() succeeded, the mode Vatar reported is a known one ("live" or "test"), and this
   * SDK has all four purchase methods. The raw SDK object is never handed out: each function below reaches it
   * through this bridge when it is CALLED, so after stop() they refuse. session() gives a fresh short-lived
   * token to its caller and to nobody else: the bridge does not keep it, log it, or put it in getState().
   *
   *   session()          Vatar.session()     -> { session, exp }
   *   purchase(id)       Vatar.purchase(id)  -> { purchaseId, productId }
   *   purchases()        Vatar.purchases()   -> [{ purchaseId, productId }]
   *   onPurchase(fn)     Vatar.onPurchase(fn) -> unsubscribe
   */
  purchaseApi() {
    if (this.status !== STATUS.READY || !MODES.includes(this.modeValue)) return null;
    const sdk = this.sdk;
    if (!sdk || !PURCHASE_METHODS.every((name) => typeof sdk[name] === 'function')) return null;
    const call = (method, ...args) => {
      const live = this.sdk;
      if (this.status !== STATUS.READY || !live || typeof live[method] !== 'function') {
        return Promise.reject(Object.assign(new Error('Vatar is not available'), { code: 'not_framed' }));
      }
      return live[method](...args);
    };
    return Object.freeze({
      session: () => call('session'),
      purchase: (productId) => call('purchase', productId),
      purchases: () => call('purchases'),
      onPurchase: (fn) => {
        const live = this.sdk;
        if (this.status !== STATUS.READY || !live || typeof fn !== 'function') return noop;
        try {
          return live.onPurchase(fn);
        } catch (_) {
          return noop;
        }
      },
    });
  }

  /* ----------------------------------------------------------- starting */

  /**
   * Finds the SDK, registers the callbacks once, and calls init(). Safe to call more than once: the
   * second call returns the first one's result. The promise it returns never rejects and the call never
   * throws, so the game does not need to wait for it or guard it.
   * @param {object} [context]
   * @param {object} [context.game]   the Phaser game (paused and resumed with game.pause / game.resume)
   * @param {object} [context.audio]  the shared AudioManager (its master volume is ducked while paused)
   * @returns {Promise<object>} the state snapshot once start-up has settled
   */
  start({ game = null, audio = null } = {}) {
    if (this.startPromise) return this.startPromise;
    this.stopped = false;
    this.context = { game, audio };
    this.startPromise = this.run().catch((error) => {
      // Belt and braces: run() already handles its own failures.
      this.status = STATUS.ERROR;
      this.errorCode = safeCode(error);
      return this.getState();
    });
    return this.startPromise;
  }

  async run() {
    this.status = STATUS.WAITING;

    let sdk = null;
    try {
      sdk = await this.wait({ getSdk: this.getSdk });
    } catch (_) {
      sdk = null;
    }
    if (this.stopped) return this.getState();
    if (!isUsableSdk(sdk)) {
      this.status = STATUS.UNAVAILABLE;
      this.log.info('[Vatar] The Vatar SDK is not available here. Playing normally.');
      this.notify(STATUS.UNAVAILABLE);
      return this.getState();
    }
    this.sdk = sdk;

    // Registered before init(), so a pause that arrives while init is still answering is not missed.
    this.registerCallbacks(sdk);

    let reply;
    try {
      reply = await sdk.init();
    } catch (error) {
      return this.failInit(error);
    }
    if (this.stopped) return this.getState();

    const info = readInitReply(reply);
    if (!info) return this.failInit({ code: 'bad_reply' });

    this.playerInfo = info.player;
    this.sessionToken = info.session;
    this.modeValue = info.mode;
    if (info.theme) this.themeValue = info.theme;
    this.errorCode = null;
    this.status = STATUS.READY;
    this.log.info(`[Vatar] Running inside Vatar (${info.mode ?? 'unknown'} mode).`);
    this.notify(STATUS.READY);
    return this.getState();
  }

  failInit(error) {
    const code = safeCode(error);
    this.errorCode = code;
    if (code === 'not_framed') {
      // The normal case for the game opened directly in a browser. Not an error.
      this.status = STATUS.NOT_FRAMED;
      this.log.info('[Vatar] Not running inside Vatar. Playing normally.');
      this.notify(STATUS.NOT_FRAMED);
    } else {
      this.status = STATUS.ERROR;
      this.log.warn(`[Vatar] Could not start the Vatar connection (${code}). Playing normally.`);
      this.notify(STATUS.ERROR);
    }
    return this.getState();
  }

  // The three documented callbacks, registered once for the life of this object. start() runs once, and
  // this refuses to register again even if it were reached twice, so a scene restarting (which never
  // calls this anyway) or a repeated start() can never stack up duplicate callbacks.
  registerCallbacks(sdk) {
    if (this.unsubscribers.length > 0) return;
    const register = (method, handler) => {
      try {
        const off = sdk[method](handler);
        this.unsubscribers.push(typeof off === 'function' ? off : noop);
      } catch (_) {
        this.unsubscribers.push(noop); // counted, so a failed one is not retried and cannot double up
        this.log.warn(`[Vatar] Could not register ${method}.`);
      }
    };
    register('onPause', this.handlePause);
    register('onResume', this.handleResume);
    register('onTheme', this.handleTheme);
  }

  /** Lets go of the callbacks and puts the game and audio back if they are paused. Safe to repeat. */
  stop() {
    this.stopped = true;
    for (const off of this.unsubscribers) {
      try {
        off();
      } catch (_) {
        /* nothing to undo */
      }
    }
    this.unsubscribers = [];
    this.resume();
    this.startPromise = null;
    this.sdk = null;
  }

  /* ---------------------------------------------------- pause / resume */

  /**
   * Vatar asked the game to pause (for example while its pay sheet is open or the game is hidden).
   * Idempotent: a repeated pause changes nothing, so the volume to restore is remembered only once.
   */
  pause() {
    if (this.paused) return;
    this.paused = true;

    // Audio: duck the master volume to 0. Music keeps its place and its single track, new effects are
    // refused as silent, and nothing is stopped, started or re-requested.
    const { audio, game } = this.context;
    try {
      if (audio && typeof audio.setMasterVolume === 'function') {
        this.savedMaster = typeof audio.masterVolume === 'number' ? audio.masterVolume : 1;
        audio.setMasterVolume(0);
      }
    } catch (_) {
      /* silence is best effort */
    }

    // Gameplay: Phaser's own pause. The game loop skips its step, so nothing moves, no mission timer or
    // animation advances, and nothing is rendered.
    //
    // Ownership: Phaser 3.90's game.pause() / game.resume() just set and clear one flag, game.isPaused,
    // and cannot tell who asked. So if something else has already paused the game, Vatar's pause must
    // leave it alone and Vatar's resume must never clear it. This only pauses a game that is running, and
    // remembers that it did (gamePausedByUs). The tab being hidden or the window losing focus is a
    // different switch (the game loop's own state, not isPaused), so it neither counts as "already
    // paused" here nor is touched by resume().
    try {
      if (game && typeof game.pause === 'function' && game.isPaused !== true) {
        game.pause();
        this.gamePausedByUs = true;
      }
    } catch (_) {
      /* pausing is best effort */
    }
    this.notify('pause');
  }

  /** Vatar says carry on. Undoes exactly what pause() did, once. A resume with no pause does nothing. */
  resume() {
    if (!this.paused) return;
    this.paused = false;

    // Resume the game only if this integration is the one that paused it, and only if it is still
    // paused (if something else already resumed it, there is nothing left for us to undo).
    const { audio, game } = this.context;
    try {
      if (this.gamePausedByUs && game && typeof game.resume === 'function' && game.isPaused !== false) game.resume();
    } catch (_) {
      /* resuming is best effort */
    }
    this.gamePausedByUs = false;

    try {
      if (this.savedMaster !== null && audio && typeof audio.setMasterVolume === 'function') audio.setMasterVolume(this.savedMaster);
    } catch (_) {
      /* the volume is re-applied from the player's settings next time it changes */
    }
    this.savedMaster = null;
    this.notify('resume');
  }

  /* -------------------------------------------------------------- theme */

  /** Vatar changed the look ("dark" or "light"). Anything else is ignored. The game reads it with `theme`. */
  setTheme(theme) {
    if (!THEMES.includes(theme)) return;
    this.themeValue = theme;
    this.notify('theme');
  }
}

// The game's one shared bridge. Importing this does nothing until main.js calls start().
export const vatar = new VatarBridge();
export default vatar;
