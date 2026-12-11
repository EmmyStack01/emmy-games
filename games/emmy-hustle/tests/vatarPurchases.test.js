// Vatar purchases (Stage 2): the game's connection to the purchases backend.
//
// Real: src/vatar/vatar.js (the bridge), src/vatar/purchases.js (the service under test), main.js as text.
// Faked: the Vatar SDK (documented methods only: init, session, purchase, purchases, onPurchase, onPause,
// onResume, onTheme, with the documented error codes), the purchases BACKEND (it answers with the replies the
// real backend documents in docs/PURCHASES.md), the clock and the timers.
//
// MOCK-BASED: this proves what the game does at each SDK event and each backend reply. It does NOT prove
// how the real Vatar pay sheet, the real SDK or the deployed Cloudflare backend behave. Those are only
// exercised in the Vatar sandbox against the Preview deployment.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VatarBridge } from '../src/vatar/vatar.js';
import { SAVE_KEYS } from '../src/state/saveSchema.js';
import {
  BACKEND_ERRORS,
  BACKOFF_MS,
  CLAIM_PATH,
  MAX_RETRIES,
  OWNED_PATH,
  PRODUCTS,
  PurchaseService,
  RECHECK_MS,
  REQUEST_TIMEOUT_MS,
  STARTER_OUTFIT,
  STATUS,
  messageFor,
  parseRetryAfterMs,
} from '../src/vatar/purchases.js';

const GAME_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => fs.readFileSync(path.join(GAME_DIR, ...parts), 'utf8');

const INIT_TOKEN = 'init-token-DO-NOT-LOG';
const SESSION_MARK = 'DO-NOT-LOG'; // every session this fake SDK issues contains it, so any leak is easy to find

/* ------------------------------------------------------------ stand-ins */

const settle = async (rounds = 8) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

function makeClock() {
  const c = { t: 1_800_000_000_000, timers: [], seq: 0 };
  c.now = () => c.t;
  c.setTimer = (fn, ms) => {
    c.seq += 1;
    c.timers.push({ id: c.seq, at: c.t + ms, fn });
    return c.seq;
  };
  c.clearTimer = (id) => {
    c.timers = c.timers.filter((x) => x.id !== id);
  };
  c.waits = () => c.timers.map((x) => x.at - c.t).sort((a, b) => a - b);
  c.advance = async (ms) => {
    const target = c.t + ms;
    for (;;) {
      const due = c.timers.filter((x) => x.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      c.timers = c.timers.filter((x) => x !== due);
      c.t = Math.max(c.t, due.at);
      due.fn();
      await settle();
    }
    c.t = target;
    await settle();
  };
  return c;
}

const sdkError = (code) => Object.assign(new Error(`Vatar: ${code}`), { code });

// A Vatar SDK with the documented v1 methods. Every session() call returns a different token containing SESSION_MARK.
function makeSdk({ omit = [] } = {}) {
  const handlers = { purchase: [], pause: [], resume: [], theme: [] };
  const listen = (kind) => (cb) => {
    if (typeof cb === 'function') handlers[kind].push(cb);
    return () => {
      handlers[kind] = handlers[kind].filter((x) => x !== cb);
    };
  };
  let issued = 0;
  const sdk = {
    calls: { session: 0, purchase: [], purchases: 0 },
    issued: [],
    pendingList: [],
    sessionImpl: null,
    purchaseImpl: null,
    mode: 'test',
    init: async () => ({ player: { id: 't_p1', name: 'Ada', avatar: null }, session: INIT_TOKEN, mode: sdk.mode, theme: 'dark' }),
    session: async () => {
      sdk.calls.session += 1;
      if (sdk.sessionImpl) return sdk.sessionImpl();
      issued += 1;
      const token = `vtr1.session-${issued}-${SESSION_MARK}`;
      sdk.issued.push(token);
      return { session: token, exp: 1_800_000_900_000 };
    },
    purchase: async (id) => {
      sdk.calls.purchase.push(id);
      if (sdk.purchaseImpl) return sdk.purchaseImpl(id);
      return { purchaseId: 'pur_1', productId: id };
    },
    purchases: async () => {
      sdk.calls.purchases += 1;
      return sdk.pendingList;
    },
    onPurchase: listen('purchase'),
    onPause: listen('pause'),
    onResume: listen('resume'),
    onTheme: listen('theme'),
    count: (kind) => handlers[kind].length,
    fire: (kind, data) => handlers[kind].forEach((fn) => fn(data)),
  };
  for (const name of omit) delete sdk[name];
  return sdk;
}

const json = (status, body, headers = {}) => ({ status, body, headers });
const claimOk = (over = {}) => json(200, { ok: true, productId: STARTER_OUTFIT, owned: true, delivered: true, alreadyClaimed: false, ...over });
const fail = (status, error, headers = {}) => json(status, { ok: false, error }, headers);

// A purchases backend that answers like the real one. Each path has a script of replies; the last one repeats.
function makeBackend() {
  const b = { calls: [], owned: [], scripts: new Map() };
  const defaults = {
    [CLAIM_PATH]: () => claimOk(),
    [OWNED_PATH]: () => json(200, { ok: true, owned: [...b.owned] }),
  };
  b.script = (url, ...replies) => b.scripts.set(url, { replies, i: 0 });
  b.request = async (url, init) => {
    const call = { url, init, body: JSON.parse(init.body) };
    b.calls.push(call);
    const script = b.scripts.get(url);
    let reply = defaults[url](call);
    if (script) {
      reply = script.replies[Math.min(script.i, script.replies.length - 1)];
      script.i += 1;
    }
    if (typeof reply === 'function') reply = await reply(call);
    // Like the real backend: a claim it confirms is then in its owned list (one database, read-your-writes).
    if (url === CLAIM_PATH && reply.body?.ok === true && reply.body.owned === true && !b.owned.includes(reply.body.productId)) b.owned.push(reply.body.productId);
    if (reply.hang) return new Promise(() => {});
    if (reply.reject) throw new TypeError('Failed to fetch');
    const headers = { 'Content-Type': reply.raw !== undefined ? 'text/html' : 'application/json', ...reply.headers };
    return new Response(reply.raw !== undefined ? reply.raw : JSON.stringify(reply.body), { status: reply.status, headers });
  };
  b.to = (url) => b.calls.filter((c) => c.url === url);
  return b;
}

function makeLog() {
  const lines = [];
  return { lines, info: (m) => lines.push(`info ${m}`), warn: (m) => lines.push(`warn ${m}`) };
}

function defer() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** A running game: real bridge + real service, started and settled, with everything recorded. */
async function world({ sdkOptions, mode = 'test', start = true } = {}) {
  const clock = makeClock();
  const sdk = makeSdk(sdkOptions);
  sdk.mode = mode;
  const backend = makeBackend();
  const log = makeLog();
  const target = {};
  const bridge = new VatarBridge({ getSdk: () => sdk, wait: async () => sdk, log });
  const service = new PurchaseService({ request: backend.request, setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, log, target });
  const events = [];
  service.onChange((kind, detail) => events.push({ kind, ...detail, state: undefined }));
  const w = { clock, sdk, backend, log, target, bridge, service, events, settle };
  w.begin = async () => {
    service.start({ vatar: bridge });
    await bridge.start({});
    await settle();
  };
  if (start) await w.begin();
  return w;
}

const everything = (w, ...extra) => JSON.stringify({ log: w.log.lines, events: w.events, state: w.service.getState(), extra });

/* ================================================================= start-up and availability */

describe('start-up and availability (outside Vatar nothing changes)', () => {
  test('no SDK at all: purchases are unavailable, every call answers calmly, nothing is sent anywhere', async () => {
    const w = await world({ start: false });
    const bridge = new VatarBridge({ getSdk: () => undefined, wait: async () => null, log: w.log });
    w.service.start({ vatar: bridge });
    await bridge.start({});
    await settle();
    assert.equal(w.service.getState().status, STATUS.UNAVAILABLE);
    assert.equal(w.service.getState().reason, 'unavailable');
    assert.equal(w.service.getState().available, false);
    const bought = await w.service.buy();
    assert.deepEqual([bought.ok, bought.code, bought.paid, bought.retry], [false, 'sdk_unavailable', false, false]);
    assert.equal(bought.message, 'Purchases are only available inside Vatar.');
    assert.equal((await w.service.refreshOwnership()).code, 'sdk_unavailable');
    assert.equal((await w.service.recover()).code, 'sdk_unavailable');
    assert.equal((await w.service.claim('pur_1', STARTER_OUTFIT)).code, 'sdk_unavailable');
    assert.equal(w.service.owns(STARTER_OUTFIT), false);
    assert.equal(w.backend.calls.length, 0, 'nothing was sent to the backend');
    assert.equal(w.sdk.calls.session + w.sdk.calls.purchase.length + w.sdk.calls.purchases, 0, 'the SDK was never asked');
    assert.equal(w.target.__emmyPurchases, undefined);
  });

  test('a plain browser tab (the SDK is there but the game is not inside Vatar): unavailable, no requests', async () => {
    const w = await world({ start: false });
    w.sdk.init = async () => {
      throw sdkError('not_framed');
    };
    await w.begin();
    assert.equal(w.bridge.getState().status, 'not_framed');
    assert.equal(w.service.getState().status, STATUS.UNAVAILABLE);
    assert.equal(w.service.getState().reason, 'not_framed');
    assert.equal((await w.service.buy()).code, 'sdk_unavailable');
    assert.equal(w.backend.calls.length, 0);
    assert.equal(w.sdk.calls.session, 0);
  });

  test('init() failing for another reason also leaves purchases off and the game untouched', async () => {
    const w = await world({ start: false });
    w.sdk.init = async () => {
      throw sdkError('timeout');
    };
    await w.begin();
    assert.equal(w.service.getState().status, STATUS.UNAVAILABLE);
    assert.equal(w.service.getState().reason, 'error');
    assert.equal(w.backend.calls.length, 0);
  });

  test('an SDK without purchase support (an older one) turns purchases off but the bridge keeps working', async () => {
    for (const missing of ['session', 'purchase', 'purchases', 'onPurchase']) {
      const w = await world({ sdkOptions: { omit: [missing] } });
      assert.equal(w.bridge.inVatar, true, `${missing}: the bridge itself is fine`);
      assert.equal(w.service.getState().status, STATUS.UNAVAILABLE, missing);
      assert.equal(w.service.getState().reason, 'sdk_incomplete', missing);
      assert.equal((await w.service.buy()).code, 'sdk_unavailable', missing);
      assert.equal(w.backend.calls.length, 0, missing);
      assert.ok(w.log.lines.some((l) => /no purchase support/.test(l)), missing);
      w.sdk.fire('pause');
      assert.equal(w.bridge.getState().paused, true, `${missing}: pause still works`);
    }
  });

  test('start() with no bridge, or twice, or after the bridge is already ready, never throws and never doubles up', async () => {
    const lonely = new PurchaseService({ log: makeLog() });
    assert.doesNotThrow(() => lonely.start());
    assert.equal(lonely.getState().reason, 'no_bridge');

    const w = await world();
    assert.equal(w.service.isReady(), true);
    w.service.start({ vatar: w.bridge });
    w.service.start({ vatar: w.bridge });
    w.bridge.notify('ready');
    w.bridge.notify('ready');
    await settle();
    assert.equal(w.sdk.count('purchase'), 1, 'onPurchase is registered exactly once');
    assert.equal(w.backend.to(OWNED_PATH).length, 1, 'ownership was read once');

    const late = await world({ start: false });
    await late.bridge.start({});
    await settle();
    late.service.start({ vatar: late.bridge }); // the bridge was ready before the service started
    await settle();
    assert.equal(late.service.isReady(), true);
    assert.equal(late.backend.to(OWNED_PATH).length, 1);
  });

  test('stop() lets go of everything: callbacks, timers and the console hook', async () => {
    const w = await world();
    w.backend.script(CLAIM_PATH, fail(503, 'unavailable'));
    await w.service.buy();
    assert.ok(w.clock.timers.length >= 1, 'a retry was waiting');
    assert.equal(w.target.__emmyPurchases, w.service.consoleApi());
    w.service.stop();
    assert.equal(w.sdk.count('purchase'), 0);
    assert.equal(w.clock.timers.length, 0);
    assert.equal(w.target.__emmyPurchases, undefined);
    assert.equal(w.service.getState().status, STATUS.IDLE);
  });
});

/* ================================================================= ownership at start */

describe('ownership at start-up (restoring what the player owns)', () => {
  test('on start the backend is asked with a FRESH session from Vatar.session(), never the init() token', async () => {
    const w = await world();
    const reads = w.backend.to(OWNED_PATH);
    assert.equal(reads.length, 1);
    assert.equal(w.sdk.calls.session, 1);
    assert.deepEqual(reads[0].body, { session: w.sdk.issued[0] });
    assert.notEqual(reads[0].body.session, INIT_TOKEN);
    assert.equal(w.backend.calls.some((c) => JSON.stringify(c.body).includes(INIT_TOKEN)), false, 'the init token is never sent');
  });

  test('the owned list from the backend becomes the game\'s ownership, and listeners hear about it', async () => {
    const w = await world({ start: false });
    w.backend.owned = [STARTER_OUTFIT];
    await w.begin();
    assert.equal(w.service.owns(STARTER_OUTFIT), true);
    assert.deepEqual(w.service.getOwned(), [STARTER_OUTFIT]);
    assert.equal(w.service.getState().ownershipLoaded, true);
    assert.deepEqual(w.events.filter((e) => e.kind === 'ownership').map((e) => [e.gained, e.lost]), [[[STARTER_OUTFIT], []]]);
  });

  test('nothing owned means nothing is owned; a game that never heard from the backend owns nothing', async () => {
    const w = await world();
    assert.equal(w.service.owns(STARTER_OUTFIT), false);
    assert.equal(w.service.getState().ownershipLoaded, true);
    const down = await world({ start: false });
    down.backend.script(OWNED_PATH, fail(503, 'unavailable'));
    await down.begin();
    assert.equal(down.service.owns(STARTER_OUTFIT), false);
    assert.equal(down.service.getState().ownershipLoaded, false);
  });

  test('product ids this game does not know are ignored; a reply with no list is not a list', async () => {
    const w = await world({ start: false });
    w.backend.owned = ['some_other_product', STARTER_OUTFIT, 42, null];
    await w.begin();
    assert.deepEqual(w.service.getOwned(), [STARTER_OUTFIT]);

    const odd = await world({ start: false });
    odd.backend.script(OWNED_PATH, json(200, { ok: true }));
    await odd.begin();
    assert.equal(odd.service.getState().ownershipLoaded, false);
    assert.equal(odd.service.getState().lastError.code, 'internal');
  });

  test('interrupted purchases are restored: purchases() lists one, the backend confirms it, the outfit is owned', async () => {
    const w = await world({ start: false });
    w.sdk.pendingList = [{ purchaseId: 'pur_old', productId: STARTER_OUTFIT }];
    await w.begin();
    assert.equal(w.sdk.calls.purchases, 1);
    const claims = w.backend.to(CLAIM_PATH);
    assert.equal(claims.length, 1);
    assert.deepEqual(Object.keys(claims[0].body), ['session', 'purchaseId']);
    assert.equal(claims[0].body.purchaseId, 'pur_old');
    assert.equal(w.service.owns(STARTER_OUTFIT), true);
    assert.deepEqual(w.sdk.calls.purchase, [], 'a restore never opens a pay sheet or charges anyone');
  });

  test('ownership is read before interrupted purchases are confirmed, and purchases() lists the same id only once', async () => {
    const w = await world({ start: false });
    w.sdk.pendingList = [
      { purchaseId: 'pur_a', productId: STARTER_OUTFIT },
      { purchaseId: 'pur_a', productId: STARTER_OUTFIT },
      { purchaseId: 'pur_x', productId: 'not_ours' },
      { purchaseId: 'bad id!', productId: STARTER_OUTFIT },
      null,
    ];
    await w.begin();
    assert.deepEqual(w.backend.calls.map((c) => c.url), [OWNED_PATH, CLAIM_PATH]);
    assert.equal(w.backend.to(CLAIM_PATH).length, 1);
  });

  test('purchases() failing at start-up does not break anything', async () => {
    const w = await world({ start: false });
    w.sdk.purchases = async () => {
      throw sdkError('rate_limited');
    };
    await w.begin();
    assert.equal(w.service.isReady(), true);
    assert.ok(w.log.lines.some((l) => /interrupted purchases \(rate_limited\)/.test(l)));
  });

  test('coming back to the game re-reads ownership, but not more often than every ten minutes', async () => {
    const w = await world();
    const reads = () => w.backend.to(OWNED_PATH).length;
    assert.equal(reads(), 1);
    w.sdk.fire('pause');
    w.sdk.fire('resume');
    await settle();
    assert.equal(reads(), 1, 'too soon after the start-up read');
    await w.clock.advance(RECHECK_MS - 1);
    w.sdk.fire('pause');
    w.sdk.fire('resume');
    await settle();
    assert.equal(reads(), 1, 'still one millisecond early');
    await w.clock.advance(1);
    w.sdk.fire('pause');
    w.sdk.fire('resume');
    await settle();
    assert.equal(reads(), 2);
  });
});

/* ================================================================= buying and claiming */

describe('successful purchase and claim', () => {
  test('buy(): Vatar.purchase() opens the pay sheet, then the backend confirms with { session, purchaseId }, then the outfit is owned', async () => {
    const w = await world();
    w.sdk.purchaseImpl = async () => ({ purchaseId: 'pur_42', productId: STARTER_OUTFIT });
    const result = await w.service.buy();
    assert.deepEqual(w.sdk.calls.purchase, [STARTER_OUTFIT], 'the official purchase method, once, with the product id');
    const claims = w.backend.to(CLAIM_PATH);
    assert.equal(claims.length, 1);
    assert.deepEqual(claims[0].body, { session: w.sdk.issued.at(-1), purchaseId: 'pur_42' });
    assert.deepEqual(Object.keys(claims[0].body), ['session', 'purchaseId']);
    assert.equal(result.ok, true);
    assert.equal(result.productId, STARTER_OUTFIT);
    assert.equal(w.service.owns(STARTER_OUTFIT), true);
    assert.ok(w.events.some((e) => e.kind === 'purchase' && e.outcome.ok === true));
    assert.equal(w.service.getState().busy, false);
  });

  test('the outfit is NOT owned while the backend has not answered, and is owned the moment it says ok', async () => {
    const w = await world();
    const gate = defer();
    w.backend.script(CLAIM_PATH, async () => {
      await gate.promise;
      return claimOk();
    });
    const pending = w.service.buy();
    await settle();
    assert.equal(w.sdk.calls.purchase.length, 1, 'the payment callback has already happened');
    assert.equal(w.service.owns(STARTER_OUTFIT), false, 'a payment callback alone grants nothing');
    assert.equal(w.service.getState().busy, true);
    gate.resolve();
    assert.equal((await pending).ok, true);
    assert.equal(w.service.owns(STARTER_OUTFIT), true);
  });

  test('every request is a same-origin POST with only Content-Type, no cookies, no secret, no extra fields', async () => {
    const w = await world();
    await w.service.buy();
    assert.ok(w.backend.calls.length >= 2);
    for (const call of w.backend.calls) {
      assert.ok([CLAIM_PATH, OWNED_PATH].includes(call.url), 'only the two backend paths, relative to the site');
      assert.equal(call.init.method, 'POST');
      assert.deepEqual(call.init.headers, { 'Content-Type': 'application/json' }, 'no Authorization header, no key');
      assert.equal(call.init.credentials, 'omit');
      assert.equal(call.init.cache, 'no-store');
      assert.equal(call.init.redirect, 'error');
      // Left at fetch()'s default ("cors"). The backend only accepts requests whose Origin is its own site, and a
      // "same-origin" request under a no-referrer policy can be sent with "Origin: null" and refused.
      assert.equal('mode' in call.init, false, 'no request mode is set');
    }
    assert.deepEqual(Object.keys(w.backend.to(OWNED_PATH)[0].body), ['session']);
    assert.deepEqual(Object.keys(w.backend.to(CLAIM_PATH)[0].body), ['session', 'purchaseId']);
  });

  test('every backend call uses its own fresh session', async () => {
    const w = await world();
    await w.service.buy();
    const sent = w.backend.calls.map((c) => c.body.session);
    assert.equal(new Set(sent).size, sent.length, 'no token is ever reused');
    assert.equal(w.sdk.calls.session, sent.length);
  });

  test('only the product this game sells can be bought, and nothing opens for anything else', async () => {
    const w = await world();
    const r = await w.service.buy('something_else');
    assert.deepEqual([r.ok, r.code], [false, 'unknown_product']);
    assert.deepEqual(w.sdk.calls.purchase, []);
    assert.deepEqual(Object.keys(PRODUCTS), [STARTER_OUTFIT]);
    assert.equal(STARTER_OUTFIT, 'emmy_starter_outfit');
    assert.doesNotMatch(JSON.stringify(PRODUCTS), /price|amount|naira|₦|100/i, 'the price lives with Vatar, not in the game');
  });

  test('a player who already owns the outfit is not sent to the pay sheet again', async () => {
    const w = await world({ start: false });
    w.backend.owned = [STARTER_OUTFIT];
    await w.begin();
    const r = await w.service.buy();
    assert.deepEqual([r.ok, r.code, r.paid], [false, 'already_owned', false]);
    assert.deepEqual(w.sdk.calls.purchase, []);
  });

  test('only one purchase at a time: a second request while one is open is refused without a second pay sheet', async () => {
    const w = await world();
    const gate = defer();
    w.sdk.purchaseImpl = async () => {
      await gate.promise;
      return { purchaseId: 'pur_1', productId: STARTER_OUTFIT };
    };
    const first = w.service.buy();
    const second = await w.service.buy();
    assert.equal(second.code, 'purchase_in_progress');
    gate.resolve();
    assert.equal((await first).ok, true);
    assert.equal(w.sdk.calls.purchase.length, 1);
  });

  test('a backend "ok" is only believed when complete: owned true and the same product', async () => {
    for (const reply of [json(200, { ok: true, productId: STARTER_OUTFIT, owned: false }), json(200, { ok: true, productId: 'other', owned: true }), json(200, { ok: true, owned: true }), json(200, { ok: true })]) {
      const w = await world();
      w.backend.script(CLAIM_PATH, reply);
      const r = await w.service.buy();
      assert.equal(r.ok, false);
      assert.equal(r.code, 'internal');
      assert.equal(r.paid, true);
      assert.equal(w.service.owns(STARTER_OUTFIT), false, JSON.stringify(reply.body));
    }
  });

  test('if Vatar answers purchase() in an unexpected shape, nothing is granted and interrupted purchases are looked for', async () => {
    const w = await world();
    w.sdk.purchaseImpl = async () => ({ productId: STARTER_OUTFIT });
    const before = w.sdk.calls.purchases;
    const r = await w.service.buy();
    await settle();
    assert.deepEqual([r.ok, r.code, r.paid], [false, 'internal', true]);
    assert.equal(w.service.owns(STARTER_OUTFIT), false);
    assert.equal(w.sdk.calls.purchases, before + 1, 'purchases() was asked, in case money moved');
    assert.equal(w.backend.to(CLAIM_PATH).length, 0);
  });
});

describe('failed or cancelled purchase', () => {
  const SDK_CODES = ['cancelled', 'payment_failed', 'busy', 'rate_limited', 'not_for_sale', 'off', 'not_framed', 'timeout', 'signed_out', 'error'];

  for (const code of SDK_CODES) {
    test(`Vatar says "${code}": nothing is granted, nothing is sent to the backend, and the player is not charged again`, async () => {
      const w = await world();
      w.sdk.purchaseImpl = async () => {
        throw sdkError(code);
      };
      const sessionsBefore = w.sdk.calls.session;
      const claimsBefore = w.backend.to(CLAIM_PATH).length;
      const r = await w.service.buy();
      await settle();
      assert.deepEqual([r.ok, r.code, r.paid, r.retry], [false, code, false, false]);
      assert.equal(r.message, messageFor(code));
      assert.equal(w.service.owns(STARTER_OUTFIT), false);
      assert.equal(w.backend.to(CLAIM_PATH).length, claimsBefore, 'no claim for a payment that did not happen');
      assert.equal(w.sdk.calls.session, sessionsBefore, 'not even a session was asked for');
      assert.equal(w.sdk.calls.purchase.length, 1, 'the pay sheet was opened once and never automatically again');
      assert.equal(w.service.getState().busy, false);
      assert.equal(w.clock.timers.length, 0, 'no retry is waiting');
    });
  }

  test('an unknown SDK code, or a thrown non-error, is reported as a plain "error"', async () => {
    for (const thrown of [sdkError('something_new'), 'a string', null, new Error('x')]) {
      const w = await world();
      w.sdk.purchaseImpl = async () => {
        throw thrown;
      };
      assert.equal((await w.service.buy()).code, 'error');
    }
  });

  test('after a cancelled purchase the player can try again', async () => {
    const w = await world();
    let first = true;
    w.sdk.purchaseImpl = async () => {
      if (first) {
        first = false;
        throw sdkError('cancelled');
      }
      return { purchaseId: 'pur_2', productId: STARTER_OUTFIT };
    };
    assert.equal((await w.service.buy()).code, 'cancelled');
    assert.equal((await w.service.buy()).ok, true);
    assert.equal(w.sdk.calls.purchase.length, 2, 'two requests by the player, two pay sheets');
    assert.equal(w.service.owns(STARTER_OUTFIT), true);
  });

  test('"owned" from Vatar (it says the player already has it): the game looks for the unconfirmed purchase and re-reads ownership', async () => {
    const w = await world();
    w.sdk.purchaseImpl = async () => {
      throw sdkError('owned');
    };
    w.sdk.pendingList = [{ purchaseId: 'pur_lost', productId: STARTER_OUTFIT }];
    const r = await w.service.buy();
    assert.deepEqual([r.ok, r.code, r.paid], [false, 'owned', false]);
    assert.equal(r.owned, true, 'the interrupted purchase was confirmed, so the game now agrees');
    assert.equal(w.service.owns(STARTER_OUTFIT), true);
    assert.equal(w.sdk.calls.purchase.length, 1);
  });
});

/* ================================================================= no pay sheet unless the backend can confirm */

describe('no pay sheet opens unless the backend has shown it can verify this player in this mode', () => {
  test('a backend that says "wrong_mode" (a live player on a test deployment, or the reverse): nothing opens and nobody can be charged', async () => {
    const w = await world({ start: false });
    w.backend.script(OWNED_PATH, fail(403, 'wrong_mode'));
    await w.begin();
    assert.equal(w.service.getState().purchasable, false);
    const r = await w.service.buy();
    assert.deepEqual([r.ok, r.code, r.paid, r.retry, r.preflight], [false, 'wrong_mode', false, false, true]);
    assert.equal(r.message, BACKEND_ERRORS.wrong_mode.message);
    assert.deepEqual(w.sdk.calls.purchase, [], 'Vatar.purchase() was never called');
    assert.equal(w.backend.to(CLAIM_PATH).length, 0);
    assert.equal(w.service.owns(STARTER_OUTFIT), false);
  });

  test('"misconfigured" and "session_invalid" before payment stop it the same way', async () => {
    for (const [status, code] of [[503, 'misconfigured'], [401, 'session_invalid']]) {
      const w = await world({ start: false });
      w.backend.script(OWNED_PATH, fail(status, code));
      await w.begin();
      const r = await w.service.buy();
      assert.deepEqual([r.ok, r.code, r.paid], [false, code, false], code);
      assert.deepEqual(w.sdk.calls.purchase, [], code);
    }
  });

  test('a backend that is unreachable at start is asked once more when the player tries to buy; still down means no pay sheet and the player is told they were NOT charged', async () => {
    const w = await world({ start: false });
    w.backend.script(OWNED_PATH, { reject: true });
    await w.begin();
    assert.equal(w.service.getState().ownershipLoaded, false);
    const before = w.backend.to(OWNED_PATH).length;
    const r = await w.service.buy();
    assert.deepEqual([r.ok, r.code, r.paid, r.retry, r.preflight], [false, 'unavailable', false, false, true]);
    assert.match(r.message, /You have not been charged/);
    assert.doesNotMatch(r.message, /already paid|Do not pay again/, 'it must not talk about a payment that never happened');
    assert.equal(w.backend.to(OWNED_PATH).length, before + 1, 'one fresh read, not a loop');
    assert.deepEqual(w.sdk.calls.purchase, []);
  });

  test('a backend that was down at start but is back when the player tries to buy: the check passes and the purchase goes ahead', async () => {
    const w = await world({ start: false });
    w.backend.script(OWNED_PATH, fail(503, 'unavailable'), json(200, { ok: true, owned: [] }));
    await w.begin();
    assert.equal(w.service.getState().ownershipLoaded, false);
    const r = await w.service.buy();
    assert.equal(r.ok, true);
    assert.deepEqual(w.sdk.calls.purchase, [STARTER_OUTFIT]);
    assert.equal(w.service.owns(STARTER_OUTFIT), true);
  });

  test('if that check shows the player already owns it, no pay sheet opens', async () => {
    const w = await world({ start: false });
    w.backend.script(OWNED_PATH, fail(503, 'unavailable'), json(200, { ok: true, owned: [STARTER_OUTFIT] }));
    await w.begin();
    const r = await w.service.buy();
    assert.deepEqual([r.ok, r.code, r.paid], [false, 'already_owned', false]);
    assert.deepEqual(w.sdk.calls.purchase, []);
  });

  test('once ownership has been read successfully, buying does not read it again first', async () => {
    const w = await world();
    assert.equal(w.service.getState().purchasable, true);
    const reads = w.backend.to(OWNED_PATH).length;
    await w.service.buy();
    assert.equal(w.backend.to(OWNED_PATH).length, reads);
  });

  test('purchasable is false until the backend has answered, and true after', async () => {
    const w = await world({ start: false });
    assert.equal(w.service.getState().purchasable, false);
    await w.begin();
    assert.equal(w.service.getState().purchasable, true);
  });
});

/* ================================================================= duplicate callbacks */

describe('duplicate callbacks (purchase(), onPurchase and purchases() reporting the same payment)', () => {
  test('all three reporting one purchase give exactly one backend claim and one grant', async () => {
    const w = await world();
    w.sdk.pendingList = [{ purchaseId: 'pur_1', productId: STARTER_OUTFIT }];
    const bought = w.service.buy(); // purchase() resolves with pur_1
    w.sdk.fire('purchase', { purchaseId: 'pur_1', productId: STARTER_OUTFIT }); // onPurchase, same payment
    const recovered = w.service.recover(); // purchases() lists it too
    await Promise.all([bought, recovered]);
    await settle();
    assert.equal(w.backend.to(CLAIM_PATH).length, 1);
    assert.equal(w.service.owns(STARTER_OUTFIT), true);
    assert.equal(w.events.filter((e) => e.kind === 'ownership' && e.gained.length).length, 1, 'gained once');
    assert.equal(w.events.filter((e) => e.kind === 'purchase').length, 1, 'one outcome announced');
  });

  test('simultaneous claims of the same purchase share one request', async () => {
    const w = await world();
    const gate = defer();
    w.backend.script(CLAIM_PATH, async () => {
      await gate.promise;
      return claimOk();
    });
    const all = Array.from({ length: 6 }, () => w.service.claim('pur_1', STARTER_OUTFIT));
    await settle();
    gate.resolve();
    const results = await Promise.all(all);
    assert.ok(results.every((r) => r.ok));
    assert.equal(w.backend.to(CLAIM_PATH).length, 1);
  });

  test('once a purchase is confirmed, later duplicates cost nothing and say alreadyClaimed', async () => {
    const w = await world();
    await w.service.claim('pur_1', STARTER_OUTFIT);
    const sessions = w.sdk.calls.session;
    for (let i = 0; i < 5; i += 1) {
      const r = await w.service.claim('pur_1', STARTER_OUTFIT);
      assert.deepEqual([r.ok, r.alreadyClaimed], [true, true]);
    }
    w.sdk.fire('purchase', { purchaseId: 'pur_1', productId: STARTER_OUTFIT });
    await settle();
    assert.equal(w.backend.to(CLAIM_PATH).length, 1);
    assert.equal(w.sdk.calls.session, sessions, 'no session was even requested');
  });

  test('a refused purchase is not asked about again (manual_review, refunded, purchase_not_verified)', async () => {
    for (const code of ['manual_review', 'refunded', 'purchase_not_verified']) {
      const w = await world();
      w.backend.script(CLAIM_PATH, fail(code === 'purchase_not_verified' ? 403 : 409, code));
      const first = await w.service.claim('pur_1', STARTER_OUTFIT);
      const second = await w.service.claim('pur_1', STARTER_OUTFIT);
      w.sdk.fire('purchase', { purchaseId: 'pur_1', productId: STARTER_OUTFIT });
      await settle();
      assert.equal(first.code, code);
      assert.equal(second.code, code);
      assert.equal(w.backend.to(CLAIM_PATH).length, 1, code);
      assert.equal(w.service.owns(STARTER_OUTFIT), false, code);
    }
  });

  test('different purchases are independent of each other', async () => {
    const w = await world();
    await w.service.claim('pur_a', STARTER_OUTFIT);
    await w.service.claim('pur_b', STARTER_OUTFIT);
    assert.equal(w.backend.to(CLAIM_PATH).length, 2);
  });

  test('a duplicate that arrives while a retry is waiting does not hurry it or add a request', async () => {
    const w = await world();
    w.backend.script(CLAIM_PATH, fail(503, 'unavailable', { 'Retry-After': '9' }), claimOk());
    await w.service.claim('pur_1', STARTER_OUTFIT);
    assert.equal(w.backend.to(CLAIM_PATH).length, 1);
    const dup = await w.service.claim('pur_1', STARTER_OUTFIT);
    w.sdk.fire('purchase', { purchaseId: 'pur_1', productId: STARTER_OUTFIT });
    await settle();
    assert.equal(dup.retry, true);
    assert.equal(w.backend.to(CLAIM_PATH).length, 1, 'still just the one request');
    await w.clock.advance(9000);
    assert.equal(w.backend.to(CLAIM_PATH).length, 2);
    assert.equal(w.service.owns(STARTER_OUTFIT), true);
  });

  test('two recover() calls at once ask Vatar.purchases() once', async () => {
    const w = await world();
    const before = w.sdk.calls.purchases;
    await Promise.all([w.service.recover(), w.service.recover(), w.service.recover()]);
    assert.equal(w.sdk.calls.purchases, before + 1);
  });

  test('onPurchase notices that are not a recognisable purchase of this game are ignored', async () => {
    const w = await world();
    const before = w.backend.calls.length;
    for (const junk of [undefined, null, {}, 'x', { purchaseId: 'pur_1' }, { productId: STARTER_OUTFIT }, { purchaseId: 'bad id!', productId: STARTER_OUTFIT }, { purchaseId: 'pur_1', productId: 'someone_elses' }, { purchaseId: '../x', productId: STARTER_OUTFIT }]) {
      w.sdk.fire('purchase', junk);
    }
    await settle();
    assert.equal(w.backend.calls.length, before);
    assert.equal(w.service.owns(STARTER_OUTFIT), false);
  });

  test('onPurchase alone (a payment confirmed while the game was away) is confirmed by the backend before it counts', async () => {
    const w = await world();
    w.sdk.fire('purchase', { purchaseId: 'pur_away', productId: STARTER_OUTFIT });
    await settle();
    assert.equal(w.backend.to(CLAIM_PATH).length, 1);
    assert.equal(w.backend.to(CLAIM_PATH)[0].body.purchaseId, 'pur_away');
    assert.equal(w.service.owns(STARTER_OUTFIT), true);

    const no = await world();
    no.backend.script(CLAIM_PATH, fail(403, 'purchase_not_verified'));
    no.sdk.fire('purchase', { purchaseId: 'pur_fake', productId: STARTER_OUTFIT });
    await settle();
    assert.equal(no.service.owns(STARTER_OUTFIT), false, 'the callback alone never grants');
  });
});

/* ================================================================= refunds */

describe('refunded ownership is removed', () => {
  test('an outfit the backend no longer lists stops being owned when ownership is read again', async () => {
    const w = await world({ start: false });
    w.backend.owned = [STARTER_OUTFIT];
    await w.begin();
    assert.equal(w.service.owns(STARTER_OUTFIT), true);
    w.backend.owned = []; // the backend saw a refund and revoked it
    await w.clock.advance(RECHECK_MS);
    w.sdk.fire('pause');
    w.sdk.fire('resume');
    await settle();
    assert.equal(w.service.owns(STARTER_OUTFIT), false);
    assert.deepEqual(w.events.filter((e) => e.kind === 'ownership').map((e) => [e.gained, e.lost]), [[[STARTER_OUTFIT], []], [[], [STARTER_OUTFIT]]]);
  });

  test('a new start of the game after a refund simply does not see the outfit', async () => {
    const w = await world({ start: false });
    w.backend.owned = [];
    await w.begin();
    assert.equal(w.service.owns(STARTER_OUTFIT), false);
  });

  test('a claim the backend answers with "refunded" grants nothing and the game then lines up with the backend', async () => {
    const w = await world({ start: false });
    w.backend.owned = [STARTER_OUTFIT];
    await w.begin();
    w.backend.owned = [];
    w.backend.script(CLAIM_PATH, fail(409, 'refunded'));
    const r = await w.service.claim('pur_refunded', STARTER_OUTFIT);
    await settle();
    assert.deepEqual([r.ok, r.code, r.retry], [false, 'refunded', false]);
    assert.equal(r.message, BACKEND_ERRORS.refunded.message);
    assert.equal(w.backend.to(OWNED_PATH).length, 2, 'ownership was re-read');
    assert.equal(w.service.owns(STARTER_OUTFIT), false);
  });

  test('a backend that cannot be reached never takes the outfit away (only the backend removes products)', async () => {
    const w = await world({ start: false });
    w.backend.owned = [STARTER_OUTFIT];
    await w.begin();
    for (const outage of [fail(503, 'unavailable'), { reject: true }, fail(500, 'internal'), { raw: '<html>Bad gateway</html>', status: 502 }, fail(401, 'misconfigured')]) {
      w.backend.script(OWNED_PATH, outage);
      await w.clock.advance(RECHECK_MS);
      w.sdk.fire('pause');
      w.sdk.fire('resume');
      await settle();
      assert.equal(w.service.owns(STARTER_OUTFIT), true, JSON.stringify(outage));
    }
  });

  test('a slow ownership reply that started BEFORE a confirmed claim cannot take away what the claim just granted', async () => {
    const w = await world();
    const gate = defer();
    w.backend.script(OWNED_PATH, async () => {
      await gate.promise;
      return json(200, { ok: true, owned: [] }); // answered before the backend knew about the purchase
    });
    const reading = w.service.refreshOwnership();
    await settle();
    await w.service.claim('pur_1', STARTER_OUTFIT);
    assert.equal(w.service.owns(STARTER_OUTFIT), true);
    gate.resolve();
    await reading;
    assert.equal(w.service.owns(STARTER_OUTFIT), true, 'the older answer did not undo the newer grant');
    await w.service.refreshOwnership(); // a later, honest answer is still the truth
  });

  test('two ownership reads at once share one request', async () => {
    const w = await world();
    const before = w.backend.to(OWNED_PATH).length;
    await Promise.all([w.service.refreshOwnership(), w.service.refreshOwnership(), w.service.refreshOwnership()]);
    assert.equal(w.backend.to(OWNED_PATH).length, before + 1);
  });
});

/* ================================================================= backend errors */

describe('backend errors', () => {
  const REPLIES = {
    session_invalid: 401,
    session_expired: 401,
    wrong_mode: 403,
    purchase_not_verified: 403,
    refunded: 409,
    manual_review: 409,
    unavailable: 503,
    misconfigured: 503,
    internal: 500,
  };

  for (const [code, status] of Object.entries(REPLIES)) {
    test(`"${code}": the player gets the right message, nothing is granted, and the player is not charged again`, async () => {
      const w = await world();
      w.backend.script(CLAIM_PATH, fail(status, code));
      const r = await w.service.buy();
      assert.equal(r.ok, false);
      assert.equal(r.code, code);
      assert.equal(r.message, BACKEND_ERRORS[code].message);
      assert.equal(r.paid, true, 'the pay sheet had already succeeded');
      assert.equal(r.retry, ['unavailable', 'internal'].includes(code), 'only temporary problems are retried');
      assert.equal(w.service.owns(STARTER_OUTFIT), false);
      assert.equal(w.sdk.calls.purchase.length, 1, 'never a second pay sheet');
      assert.ok(!r.message.includes(SESSION_MARK));
      if (r.retry) assert.match(r.message, /Do not pay again/);
    });
  }

  test('every code this module returns has a plain-language message, and nothing in them mentions a token or an id', () => {
    for (const code of [...Object.keys(BACKEND_ERRORS), 'cancelled', 'payment_failed', 'busy', 'rate_limited', 'not_for_sale', 'owned', 'off', 'not_framed', 'timeout', 'signed_out', 'error', 'sdk_unavailable', 'already_owned', 'purchase_in_progress', 'unknown_product']) {
      const text = messageFor(code);
      assert.ok(typeof text === 'string' && text.length > 10, code);
      assert.doesNotMatch(text, /token|session id|purchase id|secret|vtr_/i, code);
    }
    assert.equal(messageFor('never_heard_of_it'), messageFor('error'));
  });

  test('"unavailable" with Retry-After waits exactly that long, then confirms the SAME purchase (never a new payment)', async () => {
    const w = await world();
    w.backend.script(CLAIM_PATH, fail(503, 'unavailable', { 'Retry-After': '7' }), claimOk());
    const r = await w.service.buy();
    assert.deepEqual([r.ok, r.code, r.retry, r.retryAfterMs, r.paid], [false, 'unavailable', true, 7000, true]);
    assert.deepEqual(w.clock.waits(), [7000]);
    assert.equal(w.service.getState().pendingConfirmations, 1);
    await w.clock.advance(6999);
    assert.equal(w.backend.to(CLAIM_PATH).length, 1, 'not a millisecond early');
    await w.clock.advance(1);
    assert.equal(w.backend.to(CLAIM_PATH).length, 2);
    assert.deepEqual(w.backend.to(CLAIM_PATH).map((c) => c.body.purchaseId), ['pur_1', 'pur_1']);
    assert.equal(w.service.owns(STARTER_OUTFIT), true);
    assert.equal(w.service.getState().pendingConfirmations, 0);
    assert.equal(w.sdk.calls.purchase.length, 1, 'the player was charged once');
    assert.ok(w.events.some((e) => e.kind === 'purchase' && e.outcome.ok === true), 'listeners hear the final success');
  });

  test('Retry-After is clamped to 1..60 seconds, and a missing or unreadable one falls back to the backoff', async () => {
    const cases = [['0', 1000], ['1', 1000], ['60', 60_000], ['999', 60_000], [undefined, BACKOFF_MS[0]], ['abc', BACKOFF_MS[0]], ['2.5', BACKOFF_MS[0]], ['Wed, 21 Oct 2026 07:28:00 GMT', BACKOFF_MS[0]], ['-4', BACKOFF_MS[0]]];
    for (const [header, wait] of cases) {
      const w = await world();
      w.backend.script(CLAIM_PATH, fail(503, 'unavailable', header === undefined ? {} : { 'Retry-After': header }));
      const r = await w.service.buy();
      assert.equal(r.retryAfterMs, wait, `Retry-After ${JSON.stringify(header)}`);
      assert.deepEqual(w.clock.waits(), [wait]);
    }
    assert.equal(parseRetryAfterMs(' 12 '), 12_000);
    assert.equal(parseRetryAfterMs(null), null);
    assert.equal(parseRetryAfterMs(7), null);
  });

  test('with no Retry-After the retries back off 2 s, 5 s, 15 s and then stop: four requests in all, never a new payment', async () => {
    const w = await world();
    w.backend.script(CLAIM_PATH, fail(503, 'unavailable'));
    await w.service.buy();
    assert.equal(w.backend.to(CLAIM_PATH).length, 1);
    for (let n = 0; n < MAX_RETRIES; n += 1) {
      await w.clock.advance(BACKOFF_MS[n] - 1);
      assert.equal(w.backend.to(CLAIM_PATH).length, 1 + n, `waiting for retry ${n + 1}`);
      await w.clock.advance(1);
      assert.equal(w.backend.to(CLAIM_PATH).length, 2 + n);
    }
    assert.equal(w.clock.timers.length, 0, 'it has stopped trying');
    assert.equal(w.service.getState().pendingConfirmations, 0);
    await w.clock.advance(10 * 60 * 1000);
    assert.equal(w.backend.to(CLAIM_PATH).length, 1 + MAX_RETRIES, 'and stays stopped');
    assert.equal(w.service.owns(STARTER_OUTFIT), false);
    assert.equal(w.sdk.calls.purchase.length, 1);
    const last = w.events.filter((e) => e.kind === 'purchase').at(-1);
    assert.deepEqual([last.outcome.ok, last.outcome.code, last.outcome.retry], [false, 'unavailable', false]);
  });

  test('after the retries run out, the next start-up lists the purchase again and tries afresh (the money is not lost)', async () => {
    const w = await world();
    w.backend.script(CLAIM_PATH, fail(503, 'unavailable'));
    await w.service.buy();
    for (let n = 0; n < MAX_RETRIES; n += 1) await w.clock.advance(BACKOFF_MS[n]);
    assert.equal(w.service.owns(STARTER_OUTFIT), false);

    const next = await world({ start: false }); // a new launch of the game
    next.sdk.pendingList = [{ purchaseId: 'pur_1', productId: STARTER_OUTFIT }];
    await next.begin();
    assert.equal(next.service.owns(STARTER_OUTFIT), true);
    assert.deepEqual(next.sdk.calls.purchase, []);
  });

  test('"misconfigured" is never retried', async () => {
    const w = await world();
    w.backend.script(CLAIM_PATH, fail(503, 'misconfigured'));
    await w.service.buy();
    await w.clock.advance(5 * 60 * 1000);
    assert.equal(w.backend.to(CLAIM_PATH).length, 1);
    assert.equal(w.clock.timers.length, 0);
  });

  test('"internal" is retried with the backoff', async () => {
    const w = await world();
    w.backend.script(CLAIM_PATH, fail(500, 'internal'), claimOk());
    const r = await w.service.buy();
    assert.deepEqual([r.code, r.retry, r.retryAfterMs], ['internal', true, BACKOFF_MS[0]]);
    await w.clock.advance(BACKOFF_MS[0]);
    assert.equal(w.service.owns(STARTER_OUTFIT), true);
  });

  test('an expired session is replaced with a brand-new one ONCE; it never loops', async () => {
    const w = await world();
    w.backend.script(CLAIM_PATH, fail(401, 'session_expired'), claimOk());
    const sessions = w.sdk.calls.session;
    assert.equal((await w.service.buy()).ok, true);
    const claims = w.backend.to(CLAIM_PATH);
    assert.equal(claims.length, 2);
    assert.notEqual(claims[0].body.session, claims[1].body.session);
    assert.equal(w.sdk.calls.session, sessions + 2);

    const stuck = await world();
    stuck.backend.script(CLAIM_PATH, fail(401, 'session_expired'));
    const r = await stuck.service.buy();
    assert.equal(r.code, 'session_expired');
    assert.equal(stuck.backend.to(CLAIM_PATH).length, 2, 'one retry, then it stops');
    assert.equal(stuck.clock.timers.length, 0);
  });

  test('the network failing, or a backend that never answers, is "unavailable" and retried as a confirmation', async () => {
    const down = await world();
    down.backend.script(CLAIM_PATH, { reject: true }, claimOk());
    const r = await down.service.buy();
    assert.deepEqual([r.code, r.retry], ['unavailable', true]);
    await down.clock.advance(BACKOFF_MS[0]);
    assert.equal(down.service.owns(STARTER_OUTFIT), true);

    const slow = await world();
    slow.backend.script(CLAIM_PATH, { hang: true }, claimOk());
    const pending = slow.service.buy();
    await settle();
    await slow.clock.advance(REQUEST_TIMEOUT_MS);
    const timedOut = await pending;
    assert.deepEqual([timedOut.code, timedOut.retry], ['unavailable', true]);
    assert.equal(slow.service.owns(STARTER_OUTFIT), false);
    await slow.clock.advance(BACKOFF_MS[0]);
    assert.equal(slow.service.owns(STARTER_OUTFIT), true);
  });

  test('replies that are not the backend\'s JSON are understood: 404/405 = not set up, 429/5xx = busy, anything else = internal', async () => {
    const cases = [
      [{ raw: '<html>Not Found</html>', status: 404 }, 'misconfigured', false],
      [{ raw: '<html>Method</html>', status: 405 }, 'misconfigured', false],
      [{ raw: 'Too many', status: 429, headers: { 'Retry-After': '3' } }, 'unavailable', true],
      [{ raw: '<html>Bad gateway</html>', status: 502 }, 'unavailable', true],
      [{ raw: '<html>Oops</html>', status: 200 }, 'internal', true],
      [fail(500, 'a_code_nobody_knows'), 'internal', true],
    ];
    for (const [reply, code, retry] of cases) {
      const w = await world();
      w.backend.script(CLAIM_PATH, reply);
      const r = await w.service.buy();
      assert.deepEqual([r.code, r.retry], [code, retry], JSON.stringify(reply));
      assert.equal(w.service.owns(STARTER_OUTFIT), false);
    }
    const throttled = await world();
    throttled.backend.script(CLAIM_PATH, { raw: 'Too many', status: 429, headers: { 'Retry-After': '3' } });
    assert.equal((await throttled.service.buy()).retryAfterMs, 3000);
  });

  test('Vatar.session() failing is reported without a backend call: rate_limited waits 6 s, signed_out is a session problem', async () => {
    const w = await world();
    const issued = w.sdk.sessionImpl;
    w.sdk.sessionImpl = () => {
      throw sdkError('rate_limited');
    };
    const before = w.backend.calls.length;
    const r = await w.service.buy();
    assert.deepEqual([r.code, r.retry, r.retryAfterMs, r.paid], ['unavailable', true, 6000, true]);
    assert.equal(w.backend.calls.length, before, 'no request without a session');
    assert.equal(issued, null);

    const out = await world();
    out.sdk.sessionImpl = () => {
      throw sdkError('signed_out');
    };
    const o = await out.service.buy();
    assert.deepEqual([o.code, o.retry], ['session_invalid', false]);

    const empty = await world();
    empty.sdk.sessionImpl = () => ({ session: '' });
    assert.equal((await empty.service.buy()).code, 'session_invalid');
  });

  test('a failing ownership read is retried on the same rules and recovers', async () => {
    const w = await world({ start: false });
    w.backend.owned = [STARTER_OUTFIT];
    w.backend.script(OWNED_PATH, fail(503, 'unavailable', { 'Retry-After': '4' }), fail(503, 'unavailable'), json(200, { ok: true, owned: [STARTER_OUTFIT] }));
    await w.begin();
    assert.equal(w.service.owns(STARTER_OUTFIT), false);
    assert.deepEqual(w.clock.waits(), [4000]);
    await w.clock.advance(4000);
    assert.equal(w.service.owns(STARTER_OUTFIT), false);
    await w.clock.advance(BACKOFF_MS[1]);
    assert.equal(w.service.owns(STARTER_OUTFIT), true);
    assert.equal(w.backend.to(OWNED_PATH).length, 3);
  });
});

/* ================================================================= privacy */

describe('no secrets, tokens or ids in logs, results, events or messages', () => {
  test('a full run of successes and failures never lets a session token or an id out', async () => {
    const w = await world();
    const results = [];
    w.sdk.pendingList = [{ purchaseId: 'pur_secret_id_1', productId: STARTER_OUTFIT }];
    results.push(await w.service.recover());
    w.backend.script(CLAIM_PATH, fail(503, 'unavailable'), fail(403, 'purchase_not_verified'));
    w.sdk.purchaseImpl = async () => ({ purchaseId: 'pur_secret_id_2', productId: STARTER_OUTFIT });
    w.service.owned.clear();
    results.push(await w.service.buy());
    await w.clock.advance(BACKOFF_MS[0]);
    w.sdk.purchaseImpl = async () => {
      throw sdkError('cancelled');
    };
    results.push(await w.service.buy());
    w.sdk.fire('purchase', { purchaseId: 'pur_secret_id_3', productId: STARTER_OUTFIT });
    w.sdk.fire('purchase', { purchaseId: 'pur_secret_id_4', productId: 'someone_elses' }); // ignored, but it carries an id
    results.push(await w.service.claim('pur_secret_id_5', 'someone_elses'));
    await settle();
    const text = everything(w, results);
    for (const secret of [SESSION_MARK, INIT_TOKEN, 'pur_secret_id', 'vtr_', 'Bearer']) assert.ok(!text.includes(secret), `leaked ${secret}`);
    assert.ok(w.log.lines.length > 0, 'it does log what happened, by code');
    assert.ok(w.log.lines.every((l) => /^(info|warn) \[Purchases\]|^info \[Vatar\]/.test(l)), w.log.lines.join('\n'));
  });
});

/* ================================================================= the console hook */

describe('the test-mode console hook', () => {
  test('in the Vatar sandbox (test mode) a small facade is reachable as window.__emmyPurchases, so a purchase can be tried', async () => {
    const w = await world({ mode: 'test' });
    const hook = w.target.__emmyPurchases;
    assert.equal(hook, w.service.consoleApi());
    assert.notEqual(hook, w.service, 'the service itself is never put on window');
    assert.equal(Object.isFrozen(hook), true);
    assert.deepEqual(Object.keys(hook).sort(), ['buy', 'getOwned', 'getState', 'onChange', 'owns', 'recover', 'refreshOwnership']);
    assert.ok(Object.values(hook).every((v) => typeof v === 'function'), 'only functions: no bridge, no Vatar API, no token reachable');
    const result = await hook.buy();
    assert.equal(result.ok, true);
    assert.equal(hook.owns(STARTER_OUTFIT), true);
    assert.ok(!JSON.stringify(hook.getState()).includes(SESSION_MARK));
  });

  test('in live mode there is no hook at all', async () => {
    const w = await world({ mode: 'live' });
    assert.equal(w.service.getState().mode, 'live');
    assert.equal(w.service.isReady(), true);
    assert.equal(w.target.__emmyPurchases, undefined);
  });
});

/* ================================================================= the rest of the game is untouched */

describe('the game, the save system and the Vatar bridge are untouched', () => {
  const code = read('src', 'vatar', 'purchases.js');
  const strip = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  test('purchases.js imports nothing, so it cannot reach scenes, the save, GameState, Phaser or the audio layer', () => {
    assert.doesNotMatch(code, /^\s*import\s/m);
    assert.doesNotMatch(strip(code), /localStorage|sessionStorage|indexedDB|SAVE_KEYS|GameState|Phaser|emmys-hustle:|AudioManager/);
  });

  test('the save keys are exactly the three they were; ownership is never written to a save', () => {
    assert.deepEqual(SAVE_KEYS, { main: 'emmys-hustle:save', backup: 'emmys-hustle:save:backup', corrupt: 'emmys-hustle:save:corrupt' });
    assert.match(read('src', 'state', 'saveSchema.js'), /purchases never live in this save/);
  });

  test('no secret and no web address appears in the module; the only strings it sends are the two backend paths', () => {
    assert.doesNotMatch(code, /VATAR_SECRET|vtr_(test|live)_|vtr_whsec|Bearer|Authorization|VITE_/);
    assert.doesNotMatch(strip(code), /https?:\/\//i);
    assert.equal((code.match(/\bfetch\(/g) ?? []).length, 1);
    assert.equal(CLAIM_PATH, '/api/purchases/claim');
    assert.equal(OWNED_PATH, '/api/purchases/owned');
  });

  test('main.js imports the service and starts it once, inside a guard, after Vatar, without waiting for it, keeping CRLF', () => {
    const raw = fs.readFileSync(path.join(GAME_DIR, 'src', 'main.js'), 'utf8');
    const main = raw.replace(/\r\n/g, '\n');
    assert.equal((raw.match(/\r\n/g) ?? []).length, (raw.match(/\n/g) ?? []).length, 'every line still ends CRLF');
    assert.match(main, /import purchases from '\.\/vatar\/purchases\.js';/);
    assert.equal((main.match(/purchases\.start\(/g) ?? []).length, 1);
    assert.match(main, /try\s*\{\s*purchases\.start\(\{ vatar \}\);\s*\}\s*catch/);
    assert.ok(main.indexOf('vatar.start(') < main.indexOf('purchases.start('), 'Vatar first, then purchases');
    assert.ok(main.indexOf('purchases.start(') < main.indexOf('function syncCanvasSize'), 'before the resize set-up');
    assert.doesNotMatch(main, /await\s+purchases|purchases\.start\([^)]*\)\s*\.then/, 'start-up never waits for the store');
    assert.match(main, /scene: \[BootScene, IntroScene, GameScene\]/);
    const dev = main.slice(main.indexOf('if (import.meta.env.DEV) {'));
    assert.match(dev, /window\.__emmyPurchases = purchases\.consoleApi\(\);/);
    assert.equal((main.match(/__emmyPurchases/g) ?? []).length, 1, 'the dev reference exists once and only inside the development-only block');
  });

  test('no scene, mission, save or UI file knows about purchases', () => {
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
    const offenders = walk(path.join(GAME_DIR, 'src'))
      .filter((f) => f.endsWith('.js') && !f.endsWith(`${path.sep}purchases.js`) && !f.endsWith(`${path.sep}main.js`))
      .filter((f) => /purchases\.js|__emmyPurchases|PurchaseService/.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(GAME_DIR, f));
    assert.deepEqual(offenders, []);
  });

  test('the Vatar bridge still needs exactly what it needed, and its only purchase member is the narrow purchaseApi()', () => {
    const bridge = read('src', 'vatar', 'vatar.js');
    assert.match(bridge, /const SDK_METHODS = \['init', 'onPause', 'onResume', 'onTheme'\];/);
    assert.match(bridge, /const PURCHASE_METHODS = \['session', 'purchase', 'purchases', 'onPurchase'\];/);
    assert.match(bridge, /function isUsableSdk\([^)]*\) \{[^}]*SDK_METHODS\.every/, 'a usable SDK is still judged by the four original methods only');
    assert.doesNotMatch(bridge, /^\s*import\s/m);
    assert.doesNotMatch(bridge, /\bfetch\(|\/api\/purchases|PurchaseService/);
    assert.deepEqual([...bridge.matchAll(/^  (\w+)\([^)]*\) \{/gm)].map((m) => m[1]).filter((n) => /purchase/i.test(n)), ['purchaseApi']);
  });

  test('index.html still loads the SDK exactly once and package.json gained no dependency', () => {
    assert.equal((read('index.html').match(/vatar-games-v1\.js/g) ?? []).length, 1);
    assert.doesNotMatch(read('package.json'), /vatar|purchase/i);
  });
});
