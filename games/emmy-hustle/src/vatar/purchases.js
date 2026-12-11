// The game's connection to the purchases backend (Stage 2): buying "emmy_starter_outfit" through Vatar,
// asking the backend to confirm it, and knowing which products the player owns.
//
// THE RULE THIS FILE EXISTS TO KEEP: the game never decides that something was paid for. Vatar's SDK says
// a payment happened, the game passes that on to OUR backend (POST /api/purchases/claim), the backend asks
// Vatar's server API, and only the backend's "ok" makes the game treat the product as owned. At every
// game start (and now and then after) the backend's own list of owned products (POST /api/purchases/owned)
// replaces whatever the game believed, so a refunded product disappears.
//
// Uses only the documented Vatar Games SDK v1 methods, and only through bridge.purchaseApi() in vatar.js, a
// narrow set of four functions that exists only after a successful init() in a known mode (live or test).
// This file never sees the raw SDK object and never reads the bridge's own session:
//   Vatar.session()         -> { session, exp }               a fresh 15-minute token; asked for before EVERY backend call
//   Vatar.purchase(id)      -> { purchaseId, productId }      opens Vatar's own pay sheet; the player pays there, never here
//   Vatar.onPurchase(fn)    -> unsubscribe()                  a purchase confirmed while no purchase() call was waiting
//   Vatar.purchases()       -> [{ purchaseId, productId }]    paid, not yet delivered: restores anything a crash or reload interrupted
// An SDK failure is an Error with a short `.code` (cancelled, payment_failed, rate_limited, ...).
//
// What it deliberately does NOT do:
//   - touch the save system, GameState, scenes, missions, controls, art or audio. It imports nothing.
//     Ownership is kept in memory only, and comes only from the backend (the save schema says purchases
//     never live in the save)
//   - hold any secret. The browser only ever holds the short-lived session Vatar hands it; that token is
//     sent to the backend and is never logged, stored or shown
//   - charge a player twice. purchase() is called only when the player asks, once per request. A failed
//     or slow confirmation is retried as a CONFIRMATION (a claim), never as a new payment
//   - get in the way outside Vatar: with no SDK, outside the Vatar frame or with an incomplete SDK it
//     settles on "unavailable", every method answers calmly, and the game plays as it always did
//
// Nothing here imports Phaser, so it can be tested in plain Node.

export const STARTER_OUTFIT = 'emmy_starter_outfit';

// The products this game knows about. Vatar owns the real price and name; neither is repeated here.
export const PRODUCTS = Object.freeze({
  [STARTER_OUTFIT]: Object.freeze({ id: STARTER_OUTFIT }),
});

// Same-origin paths on the Pages site that serves the game. Relative on purpose: there is no host to get wrong.
export const CLAIM_PATH = '/api/purchases/claim';
export const OWNED_PATH = '/api/purchases/owned';

export const STATUS = Object.freeze({
  IDLE: 'idle', // start() has not been called
  WAITING: 'waiting', // the Vatar bridge has not settled yet
  UNAVAILABLE: 'unavailable', // no Vatar here (plain browser tab, blocked, offline) or an incomplete SDK
  READY: 'ready', // inside Vatar with every method this module needs
});

const KNOWN_MODES = ['test', 'live']; // what Vatar's init() can report; anything else means purchases stay off

export const REQUEST_TIMEOUT_MS = 15000;
export const BACKOFF_MS = Object.freeze([2000, 5000, 15000]); // waits between claim retries when Vatar sent no Retry-After
export const MAX_RETRIES = 3;
export const RECHECK_MS = 10 * 60 * 1000; // ownership is re-read after coming back to the game, at most this often
const SESSION_RATE_LIMIT_WAIT_MS = 6000; // Vatar allows 10 session() calls a minute per player

const noop = () => {};
const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/* ------------------------------------------------------------------ what the backend can say */

// Every error code the backend can return, what it means for the game and what the player may be told.
// retry: true  = temporary, the confirmation may be tried again later
//        false = final for this purchase, do not repeat it
export const BACKEND_ERRORS = Object.freeze({
  session_invalid: { retry: false, message: 'We could not verify your Vatar session. Please reopen the game from Vatar.' },
  session_expired: { retry: false, message: 'Your Vatar session ran out. Please try again.' },
  wrong_mode: { retry: false, message: 'This game and its store are in different Vatar modes (test and live). Please reopen the game from Vatar.' },
  purchase_not_verified: { retry: false, message: 'We could not confirm this purchase with Vatar.' },
  refunded: { retry: false, message: 'This purchase was refunded, so the outfit is not available.' },
  manual_review: { retry: false, message: 'This purchase needs a manual check. Please contact support; do not pay again.' },
  unavailable: { retry: true, message: 'The store is busy right now. If you already paid, your purchase is safe and will be confirmed shortly. Do not pay again.' },
  misconfigured: { retry: false, message: 'The store is not set up correctly yet. Please try again later.' },
  internal: { retry: true, message: 'Something went wrong on our side. If you already paid, your purchase is safe. Do not pay again.' },
  // Problems that mean this game and the backend disagree. Not temporary, not the player's fault.
  wrong_product: { retry: false, message: 'We could not confirm this purchase for this item.' },
  amount_mismatch: { retry: false, message: 'We could not confirm this purchase. Please contact support; do not pay again.' },
  bad_request: { retry: false, message: 'Something went wrong with the request. Please try again later.' },
  bad_origin: { retry: false, message: 'Something went wrong with the request. Please try again later.' },
  method_not_allowed: { retry: false, message: 'Something went wrong with the request. Please try again later.' },
  unsupported_media_type: { retry: false, message: 'Something went wrong with the request. Please try again later.' },
  too_large: { retry: false, message: 'Something went wrong with the request. Please try again later.' },
});

// What the Vatar SDK itself can say when a purchase does not go through (the documented error codes).
const SDK_PURCHASE_MESSAGES = Object.freeze({
  cancelled: 'Purchase cancelled. You were not charged.',
  payment_failed: 'The payment did not go through. You were not charged.',
  busy: 'A payment window is already open.',
  rate_limited: 'Please wait a few seconds and try again.',
  not_for_sale: 'This item is not for sale right now.',
  owned: 'You already own this item.',
  off: 'Purchases are switched off for this game right now.',
  not_framed: 'Purchases only work inside Vatar.',
  timeout: 'Vatar did not answer in time. Please try again.',
  signed_out: 'Please sign in to Vatar first.',
  error: 'Something went wrong. Please try again.',
});

// The backend could not be reached BEFORE a pay sheet was opened, so the player has certainly not paid.
const BEFORE_PAYMENT_MESSAGES = Object.freeze({
  unavailable: 'The store is not reachable right now. You have not been charged. Please try again in a moment.',
  internal: 'The store had a problem. You have not been charged. Please try again in a moment.',
});

const LOCAL_MESSAGES = Object.freeze({
  sdk_unavailable: 'Purchases are only available inside Vatar.',
  already_owned: 'You already own this item.',
  purchase_in_progress: 'A purchase is already in progress.',
  unknown_product: 'That item is not available.',
});

/** The text a screen may show for any code this module returns. Never contains a token or an id. */
export function messageFor(code) {
  return BACKEND_ERRORS[code]?.message ?? SDK_PURCHASE_MESSAGES[code] ?? LOCAL_MESSAGES[code] ?? SDK_PURCHASE_MESSAGES.error;
}

// Only a short lowercase code ever reaches a log or a result, never an error message that could hold anything else.
function safeCode(error) {
  const code = error?.code;
  return typeof code === 'string' && /^[a-z_]{1,32}$/.test(code) ? code : 'error';
}

/**
 * A Retry-After header as milliseconds, or null. Only whole seconds count, clamped to 1..60.
 * A missing or unreadable value is null (the caller then uses its own backoff).
 */
export function parseRetryAfterMs(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!/^\d+$/.test(text)) return null;
  return Math.min(60, Math.max(1, Number(text))) * 1000;
}

const failure = (code, extra = {}) => ({
  ok: false,
  code,
  retry: BACKEND_ERRORS[code]?.retry === true && extra.retry !== false,
  retryAfterMs: null,
  paid: false,
  message: messageFor(code),
  ...extra,
});

const isId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);

/* ------------------------------------------------------------------ the one network call */

// The browser's own request function, used only for the two same-origin backend paths above.
const defaultRequest = (url, init) => fetch(url, init);

/**
 * POSTs JSON to the backend and returns { ok: true, data } or a failure with a code from BACKEND_ERRORS.
 * Never throws. No cookies, no cache, no redirects, a time limit, and nothing but Content-Type is sent
 * besides the body, which is { session, purchaseId } or { session }.
 */
async function postJson({ request, setTimer, clearTimer, timeoutMs }, path, body) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimer(() => {
      try {
        controller?.abort();
      } catch (_) {
        /* the race below still ends the wait */
      }
      resolve('timeout');
    }, timeoutMs);
  });

  let response;
  try {
    const sent = Promise.resolve().then(() => request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      signal: controller?.signal,
    }));
    sent.catch(noop); // if the timeout wins, a late failure of this request must not surface
    response = await Promise.race([sent, timeout]);
  } catch (_) {
    clearTimer(timer);
    return failure('unavailable'); // offline, blocked or refused
  }
  clearTimer(timer);
  if (response === 'timeout') return failure('unavailable');

  let data = null;
  try {
    data = await response.json();
  } catch (_) {
    data = null;
  }
  if (response.ok && data && data.ok === true) return { ok: true, data };

  const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('Retry-After'));
  let code;
  if (data && typeof data.error === 'string') code = has(BACKEND_ERRORS, data.error) ? data.error : 'internal';
  else if (response.status === 404 || response.status === 405) code = 'misconfigured'; // the backend routes are not there
  else code = response.status === 429 || response.status >= 500 ? 'unavailable' : 'internal'; // busy or down: temporary
  return failure(code, { retryAfterMs: BACKEND_ERRORS[code].retry ? retryAfterMs : null });
}

/* ------------------------------------------------------------------ the service */

export class PurchaseService {
  /**
   * @param {object} [options]
   * @param {Function} [options.request]   (url, init) => Promise<Response>, default: the browser's fetch
   * @param {Function} [options.setTimer]  timer functions, replaceable in tests
   * @param {Function} [options.clearTimer]
   * @param {() => number} [options.now]
   * @param {object} [options.log]         { info, warn } (default: console)
   * @param {object|null} [options.target] where the test-mode console hook is placed (default: globalThis)
   * @param {number} [options.timeoutMs]
   */
  constructor({
    request = defaultRequest,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
    now = () => Date.now(),
    log = console,
    target = globalThis,
    timeoutMs = REQUEST_TIMEOUT_MS,
  } = {}) {
    this.net = { request, setTimer, clearTimer, timeoutMs };
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.now = now;
    this.log = log;
    this.target = target;
    this.listeners = new Set();
    this.resetState();
  }

  resetState() {
    this.status = STATUS.IDLE;
    this.reason = null; // why it is unavailable
    this.bridge = null;
    this.api = null; // bridge.purchaseApi(): the only way this file reaches Vatar
    this.mode = null;
    this.unsubscribers = [];
    this.owned = new Set(); // product ids, set ONLY from the backend
    this.ownershipLoaded = false;
    this.lastRefreshAttemptAt = 0;
    this.inflight = new Map(); // purchaseId -> promise of its claim (duplicate callbacks share it)
    this.settled = new Map(); // purchaseId -> final outcome (never asked again)
    this.pending = new Map(); // purchaseId -> { productId, attempts, timer, lastOutcome }: a confirmation waiting to be retried
    this.buying = null;
    this.refreshing = null;
    this.recovering = null;
    this.ownedRetry = { attempts: 0, timer: null };
    this.grantLog = []; // products granted by a confirmed claim while an ownership read is in flight
    this.registered = false;
    this.lastError = null;
  }

  /* ------------------------------------------------------------ reading */

  isReady() {
    return this.status === STATUS.READY;
  }

  owns(productId) {
    return this.owned.has(productId);
  }

  getOwned() {
    return [...this.owned];
  }

  /** A plain snapshot for the game and for tests. It never contains a session token or a purchase id. */
  getState() {
    return {
      status: this.status,
      available: this.isReady(),
      reason: this.reason,
      mode: this.mode,
      purchasable: this.isReady() && this.ownershipLoaded, // the backend has proven it can verify this player in this mode
      owned: this.getOwned(),
      ownershipLoaded: this.ownershipLoaded,
      busy: this.buying !== null,
      pendingConfirmations: this.pending.size,
      lastError: this.lastError ? { ...this.lastError } : null,
    };
  }

  /** Calls fn(kind, detail) for 'status', 'ownership', 'purchase' and 'error'. Returns an unsubscribe function. */
  onChange(fn) {
    if (typeof fn !== 'function') return noop;
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  notify(kind, detail = {}) {
    for (const fn of [...this.listeners]) {
      try {
        fn(kind, { ...detail, state: this.getState() });
      } catch (_) {
        /* a listener's mistake must never reach the game or the SDK */
      }
    }
  }

  noteError(code) {
    this.lastError = { code, at: this.now() };
    this.notify('error', { code });
  }

  /* ------------------------------------------------------------ starting */

  /**
   * Follows the Vatar bridge. Safe to call more than once. Never throws, never waits, and does nothing at
   * all until the bridge reports that the game is running inside Vatar.
   * @param {object} options
   * @param {object} options.vatar  the shared bridge from vatar.js
   */
  start({ vatar } = {}) {
    if (this.bridge) return;
    if (!vatar || typeof vatar.onChange !== 'function' || typeof vatar.getState !== 'function') {
      this.setUnavailable('no_bridge');
      return;
    }
    if (typeof vatar.purchaseApi !== 'function') {
      this.log.warn('[Purchases] The Vatar bridge in this game has no purchaseApi(). Purchases are off.');
      this.setUnavailable('bridge_incompatible');
      return;
    }
    this.bridge = vatar;
    this.status = STATUS.WAITING;
    this.unsubscribers.push(vatar.onChange((kind) => this.handleBridge(kind)));
    const current = typeof vatar.getState === 'function' ? vatar.getState().status : null;
    if (current === 'ready') this.becomeReady();
    else if (current === 'unavailable' || current === 'not_framed' || current === 'error') this.setUnavailable(current);
  }

  handleBridge(kind) {
    if (kind === 'ready') this.becomeReady();
    else if (kind === 'unavailable' || kind === 'not_framed' || kind === 'error') this.setUnavailable(kind);
    else if (kind === 'resume') this.recheckAfterReturn();
  }

  setUnavailable(reason) {
    if (this.isReady()) return;
    this.status = STATUS.UNAVAILABLE;
    this.reason = reason;
    this.notify('status');
  }

  becomeReady() {
    if (this.isReady()) return;
    const api = this.bridge.purchaseApi();
    if (!api) {
      // The bridge refuses to offer purchases: an unknown mode, or an SDK without the purchase methods.
      const knownMode = KNOWN_MODES.includes(this.bridge.mode);
      this.log.warn(knownMode ? '[Purchases] The Vatar SDK here has no purchase support. Purchases are off.' : '[Purchases] Vatar did not report a known mode. Purchases are off.');
      this.setUnavailable(knownMode ? 'sdk_incomplete' : 'unknown_mode');
      return;
    }
    this.api = api;
    this.mode = this.bridge.mode;
    this.status = STATUS.READY;
    this.reason = null;
    this.registerOnPurchase();
    this.exposeTestHook();
    this.notify('status');
    this.restore(); // not waited for: the game never holds up for the store
  }

  // Registered once for the life of this object, so a repeated 'ready' can never stack up callbacks.
  registerOnPurchase() {
    if (this.registered) return;
    this.registered = true;
    try {
      const off = this.api.onPurchase((info) => this.handleConfirmed(info));
      this.unsubscribers.push(typeof off === 'function' ? off : noop);
    } catch (_) {
      this.log.warn('[Purchases] Could not register onPurchase. Interrupted purchases are still restored at start-up.');
    }
  }

  /**
   * The only object ever put on window: a few functions and nothing else. It does not hold the service, the bridge,
   * the Vatar API or any token, so reaching for them through it is impossible.
   */
  consoleApi() {
    if (!this.facade) {
      this.facade = Object.freeze({
        buy: (productId) => this.buy(productId),
        getState: () => this.getState(),
        owns: (productId) => this.owns(productId),
        getOwned: () => this.getOwned(),
        refreshOwnership: () => this.refreshOwnership(),
        recover: () => this.recover(),
        onChange: (fn) => this.onChange(fn),
      });
    }
    return this.facade;
  }

  // In the Vatar sandbox (test mode, no real money) the facade is reachable from the browser console as
  // window.__emmyPurchases, so a purchase can be tried before the game has a button for it. Never in live mode.
  exposeTestHook() {
    if (this.mode !== 'test' || !this.target) return;
    try {
      this.target.__emmyPurchases = this.consoleApi();
    } catch (_) {
      /* a console convenience only */
    }
  }

  async restore() {
    try {
      await this.refreshOwnership();
      await this.recover();
    } catch (_) {
      /* each step already reports its own failure */
    }
  }

  /** Ends everything this module started: callbacks, timers and the console hook. Safe to repeat. */
  stop() {
    for (const off of this.unsubscribers) {
      try {
        off();
      } catch (_) {
        /* nothing to undo */
      }
    }
    for (const entry of this.pending.values()) this.clearTimer(entry.timer);
    this.clearTimer(this.ownedRetry.timer);
    try {
      if (this.facade && this.target?.__emmyPurchases === this.facade) delete this.target.__emmyPurchases;
    } catch (_) {
      /* nothing to undo */
    }
    this.resetState();
  }

  /* ------------------------------------------------------------ talking to the backend */

  // Vatar.session() is asked for before EVERY backend call. The token from init() is never reused:
  // it is only valid for 15 minutes and may be long gone.
  async freshSession() {
    let reply;
    try {
      reply = await this.api.session();
    } catch (error) {
      const code = safeCode(error);
      if (code === 'rate_limited') return failure('unavailable', { retryAfterMs: SESSION_RATE_LIMIT_WAIT_MS });
      if (code === 'signed_out' || code === 'not_framed') return failure('session_invalid');
      if (code === 'off') return failure('unavailable', { retry: false });
      return failure('unavailable'); // timeout, error and anything unexpected
    }
    const session = typeof reply?.session === 'string' ? reply.session : '';
    return session ? { ok: true, session } : failure('session_invalid');
  }

  // One backend call with a fresh session. If the backend says that session ran out (a clock far off, a
  // very slow phone), ONE more call is made with a brand-new session. Nothing else is repeated here.
  async callBackend(path, extra = {}) {
    const first = await this.freshSession();
    if (!first.ok) return first;
    let reply = await postJson(this.net, path, { session: first.session, ...extra });
    if (!reply.ok && reply.code === 'session_expired') {
      const second = await this.freshSession();
      if (!second.ok) return second;
      reply = await postJson(this.net, path, { session: second.session, ...extra });
    }
    return reply;
  }

  /* ------------------------------------------------------------ confirming a purchase */

  // Every way the game can hear about a payment (purchase() resolving, onPurchase, purchases()) ends here.
  handleConfirmed(info) {
    const purchaseId = info?.purchaseId;
    const productId = info?.productId;
    if (!isId(purchaseId) || !has(PRODUCTS, productId)) {
      this.log.warn('[Purchases] Ignored a purchase notice this game does not recognise.');
      return;
    }
    this.claim(purchaseId, productId).catch(noop);
  }

  /**
   * Asks the backend to confirm one purchase, and grants the product ONLY if it says ok. Safe to call any
   * number of times for the same purchase: a finished one is never asked again, a running one is shared,
   * and one waiting for a retry is left to its timer.
   * @returns {Promise<object>} { ok: true, productId, alreadyClaimed } or a failure { ok: false, code, retry, ... }
   */
  claim(purchaseId, productId) {
    if (!this.isReady()) return Promise.resolve(failure('sdk_unavailable', { retry: false }));
    if (!isId(purchaseId) || !has(PRODUCTS, productId)) return Promise.resolve(failure('unknown_product', { paid: true }));

    const done = this.settled.get(purchaseId);
    if (done) return Promise.resolve({ ...done, alreadyClaimed: done.ok ? true : done.alreadyClaimed });
    const running = this.inflight.get(purchaseId);
    if (running) return running;
    const waiting = this.pending.get(purchaseId);
    if (waiting) return Promise.resolve(waiting.lastOutcome);
    return this.startClaim(purchaseId, productId);
  }

  startClaim(purchaseId, productId) {
    const run = this.runClaim(purchaseId, productId);
    this.inflight.set(purchaseId, run);
    const clear = () => this.inflight.delete(purchaseId);
    run.then(clear, clear);
    return run;
  }

  async runClaim(purchaseId, productId) {
    let outcome;
    try {
      outcome = await this.attemptClaim(purchaseId, productId);
    } catch (_) {
      outcome = failure('internal', { paid: true });
    }
    if (!this.isReady()) return outcome; // stopped while waiting: do not touch state

    if (outcome.ok) {
      this.dropPending(purchaseId);
      this.settled.set(purchaseId, outcome);
      this.grant(outcome.productId);
      this.notify('purchase', { outcome: this.publicOutcome(outcome) });
      return outcome;
    }

    this.noteError(outcome.code);
    this.log.warn(`[Purchases] Could not confirm a purchase (${outcome.code}).`);
    if (outcome.retry) return this.scheduleClaimRetry(purchaseId, productId, outcome);

    this.dropPending(purchaseId);
    this.settled.set(purchaseId, outcome);
    this.notify('purchase', { outcome: this.publicOutcome(outcome) });
    if (outcome.code === 'refunded') await this.refreshOwnership(); // the backend says it is gone: line the game up with it
    return outcome;
  }

  async attemptClaim(purchaseId, productId) {
    const reply = await this.callBackend(CLAIM_PATH, { purchaseId });
    if (!reply.ok) return { ...reply, paid: true };
    const d = reply.data;
    // The product is granted only for a complete, matching "ok". Anything else is not a confirmation.
    if (d.owned !== true || d.productId !== productId || !has(PRODUCTS, d.productId)) return failure('internal', { paid: true, retry: false });
    return { ok: true, productId: d.productId, alreadyClaimed: d.alreadyClaimed === true, delivered: d.delivered === true, paid: true };
  }

  // The payment went through (or may have) but the confirmation did not. It is retried as a confirmation only, a few
  // times, waiting what Vatar's Retry-After says or a short backoff. The player is never charged again.
  scheduleClaimRetry(purchaseId, productId, outcome) {
    const entry = this.pending.get(purchaseId) ?? { productId, attempts: 0, timer: null, lastOutcome: null };
    if (entry.attempts >= MAX_RETRIES) {
      this.dropPending(purchaseId);
      const gaveUp = { ...outcome, retry: false, gaveUp: true };
      this.notify('purchase', { outcome: this.publicOutcome(gaveUp) });
      return gaveUp; // not "settled": the next start-up lists it again through purchases() and tries afresh
    }
    const delay = outcome.retryAfterMs ?? BACKOFF_MS[Math.min(entry.attempts, BACKOFF_MS.length - 1)];
    entry.attempts += 1;
    entry.lastOutcome = { ...outcome, retry: true, retryAfterMs: delay };
    this.clearTimer(entry.timer);
    entry.timer = this.setTimer(() => this.retryClaim(purchaseId), delay);
    this.pending.set(purchaseId, entry);
    this.notify('purchase', { outcome: this.publicOutcome(entry.lastOutcome) });
    return entry.lastOutcome;
  }

  retryClaim(purchaseId) {
    const entry = this.pending.get(purchaseId);
    if (!entry || !this.isReady()) return;
    entry.timer = null;
    if (this.inflight.has(purchaseId)) return;
    this.startClaim(purchaseId, entry.productId).catch(noop);
  }

  dropPending(purchaseId) {
    const entry = this.pending.get(purchaseId);
    if (!entry) return;
    this.clearTimer(entry.timer);
    this.pending.delete(purchaseId);
  }

  // What listeners and the console get: never the purchase id, never a token.
  publicOutcome(outcome) {
    return outcome.ok
      ? { ok: true, productId: outcome.productId }
      : { ok: false, code: outcome.code, retry: outcome.retry === true, retryAfterMs: outcome.retryAfterMs ?? null, paid: outcome.paid === true, message: outcome.message };
  }

  /* ------------------------------------------------------------ ownership */

  grant(productId) {
    if (!has(PRODUCTS, productId) || this.owned.has(productId)) return;
    this.owned.add(productId);
    this.grantLog.push(productId);
    this.notify('ownership', { gained: [productId], lost: [] });
  }

  // The backend's list REPLACES what the game believed. A product missing from it (a refund) stops being owned.
  applyOwned(list) {
    const next = new Set(list);
    const gained = [...next].filter((id) => !this.owned.has(id));
    const lost = [...this.owned].filter((id) => !next.has(id));
    this.owned = next;
    this.ownershipLoaded = true;
    if (gained.length || lost.length) {
      if (lost.length) this.log.info('[Purchases] A product is no longer owned according to the store.');
      this.notify('ownership', { gained, lost });
    }
  }

  /**
   * Asks the backend which products this player owns and makes the game agree. Concurrent calls share one
   * request. If the request fails the game keeps what it knew (only the backend ever removes a product).
   * @returns {Promise<object>} { ok: true, owned: [...] } or a failure
   */
  refreshOwnership() {
    if (!this.isReady()) return Promise.resolve(failure('sdk_unavailable', { retry: false }));
    if (this.refreshing) return this.refreshing;
    this.lastRefreshAttemptAt = this.now();
    this.grantLog = [];
    const run = (async () => {
      let reply;
      try {
        reply = await this.callBackend(OWNED_PATH);
      } catch (_) {
        reply = failure('internal');
      }
      if (!this.isReady()) return failure('sdk_unavailable', { retry: false });
      if (reply.ok && Array.isArray(reply.data.owned)) {
        this.ownedRetry.attempts = 0;
        this.clearTimer(this.ownedRetry.timer);
        this.ownedRetry.timer = null;
        // A claim confirmed while this read was in flight is newer than the backend's answer: keep what it granted.
        const fromBackend = reply.data.owned.filter((id) => typeof id === 'string' && has(PRODUCTS, id));
        this.applyOwned([...fromBackend, ...this.grantLog]);
        return { ok: true, owned: this.getOwned() };
      }
      const outcome = reply.ok ? failure('internal', { retry: false }) : reply; // an "ok" with no list is not a list
      this.noteError(outcome.code);
      this.log.warn(`[Purchases] Could not read what the player owns (${outcome.code}).`);
      if (outcome.retry) this.scheduleOwnedRetry(outcome);
      return outcome;
    })();
    this.refreshing = run;
    const clear = () => {
      this.refreshing = null;
    };
    run.then(clear, clear);
    return run;
  }

  scheduleOwnedRetry(outcome) {
    if (this.ownedRetry.timer || this.ownedRetry.attempts >= MAX_RETRIES) return;
    const delay = outcome.retryAfterMs ?? BACKOFF_MS[Math.min(this.ownedRetry.attempts, BACKOFF_MS.length - 1)];
    this.ownedRetry.attempts += 1;
    this.ownedRetry.timer = this.setTimer(() => {
      this.ownedRetry.timer = null;
      if (this.isReady()) this.refreshOwnership().catch(noop);
    }, delay);
  }

  // Back in the game after the pay sheet or the background: re-read ownership, but not more than every RECHECK_MS.
  recheckAfterReturn() {
    if (!this.isReady() || this.refreshing || this.ownedRetry.timer) return;
    if (this.now() - this.lastRefreshAttemptAt < RECHECK_MS) return;
    this.refreshOwnership().catch(noop);
  }

  /**
   * Restores purchases a crash, a reload or a trip to the payment page interrupted: asks Vatar's purchases()
   * for paid-but-undelivered ones and confirms each with the backend (each only once).
   */
  recover() {
    if (!this.isReady()) return Promise.resolve({ ok: false, code: 'sdk_unavailable', results: [] });
    if (this.recovering) return this.recovering;
    const run = (async () => {
      let list;
      try {
        list = await this.api.purchases();
      } catch (error) {
        const code = safeCode(error);
        this.log.warn(`[Purchases] Could not list interrupted purchases (${code}).`);
        return { ok: false, code, results: [] };
      }
      const seen = new Set();
      const results = [];
      for (const item of Array.isArray(list) ? list : []) {
        const purchaseId = item?.purchaseId;
        const productId = item?.productId;
        if (!isId(purchaseId) || !has(PRODUCTS, productId) || seen.has(purchaseId)) continue;
        seen.add(purchaseId);
        results.push(await this.claim(purchaseId, productId));
      }
      return { ok: true, results };
    })();
    this.recovering = run;
    const clear = () => {
      this.recovering = null;
    };
    run.then(clear, clear);
    return run;
  }

  /* ------------------------------------------------------------ buying */

  /**
   * The player asks to buy a product. Opens Vatar's own pay sheet through Vatar.purchase(); when Vatar says it
   * is paid, the backend is asked to confirm it, and only then is the product owned. One purchase at a time.
   * Resolves (never rejects) with { ok: true, productId } or { ok: false, code, paid, retry, message }.
   * "paid: true" with ok: false means the money moved but the confirmation is pending: tell the player NOT to pay again.
   */
  buy(productId = STARTER_OUTFIT) {
    if (!has(PRODUCTS, productId)) return Promise.resolve(failure('unknown_product'));
    if (!this.isReady()) return Promise.resolve(failure('sdk_unavailable', { retry: false }));
    if (this.owned.has(productId)) return Promise.resolve(failure('already_owned'));
    if (this.buying) return Promise.resolve(failure('purchase_in_progress'));
    const run = this.runBuy(productId);
    this.buying = run;
    const clear = () => {
      this.buying = null;
    };
    run.then(clear, clear);
    return run;
  }

  async runBuy(productId) {
    // Before ANY pay sheet opens, the backend must have shown it can verify this player in this mode (an ownership
    // read that succeeded). Otherwise a player could pay and the backend refuse to confirm it (for example a
    // live player on a test-mode deployment gets "wrong_mode"). If it cannot, nothing is opened and nobody is charged.
    if (!this.ownershipLoaded) {
      const check = await this.refreshOwnership();
      if (!check.ok) {
        return { ...check, ok: false, retry: false, paid: false, preflight: true, message: BEFORE_PAYMENT_MESSAGES[check.code] ?? check.message };
      }
      if (this.owned.has(productId)) return failure('already_owned');
    }
    let paid;
    try {
      paid = await this.api.purchase(productId); // Vatar's pay sheet: the only place a payment can start
    } catch (error) {
      return this.afterSdkRefusal(safeCode(error));
    }
    const purchaseId = paid?.purchaseId;
    if (!isId(purchaseId) || paid?.productId !== productId) {
      // Vatar answered, but not in the documented shape. Money may have moved, so look for it, but do not guess.
      this.recover().catch(noop);
      return failure('internal', { paid: true, retry: false });
    }
    return this.claim(purchaseId, productId);
  }

  async afterSdkRefusal(code) {
    const known = has(SDK_PURCHASE_MESSAGES, code) ? code : 'error';
    if (known === 'owned') {
      // Vatar says this player already owns it, but this game may not know yet (a confirmation that never finished).
      await this.recover().catch(noop);
      await this.refreshOwnership().catch(noop);
    }
    return { ok: false, code: known, retry: false, retryAfterMs: null, paid: false, message: SDK_PURCHASE_MESSAGES[known], owned: this.owns(STARTER_OUTFIT) };
  }
}

// The game's one shared service. Importing this does nothing until main.js calls start().
export const purchases = new PurchaseService();
export default purchases;
