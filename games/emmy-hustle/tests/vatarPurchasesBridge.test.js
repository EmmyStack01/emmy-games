// Integration: the ACTUAL Stage 1 Vatar bridge (src/vatar/vatar.js) starts the purchase service.
//
// Nothing about the bridge or the service is replaced here. The bridge is the real class and, in the first
// group, the very singleton main.js imports, started in main.js's order with the SDK found where production
// finds it (globalThis.Vatar) through the bridge's own waiting code. The service is the real service, and in the
// first group it reaches the network through the real default request path (global fetch).
//
// Faked, and only these: the Vatar SDK object itself (documented methods and error codes) and the purchases
// backend's replies. So this proves the two real modules work together. It does NOT prove how the real Vatar
// SDK, pay sheet or the deployed backend behave: that is the Vatar sandbox test in docs/PURCHASES-FRONTEND.md.
//
// If the bridge in your project ever stops providing what the service uses (onChange, getState, mode,
// purchaseApi), the "contract" tests below fail and say which member is missing.

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vatarSingleton, { VatarBridge, waitForVatarSdk } from '../src/vatar/vatar.js';
import purchasesSingleton, { CLAIM_PATH, OWNED_PATH, PurchaseService, STARTER_OUTFIT, STATUS } from '../src/vatar/purchases.js';

const GAME_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INIT_TOKEN = 'init-token-DO-NOT-LOG';
const MARK = 'DO-NOT-LOG';
const silent = { info() {}, warn() {} };

/* ------------------------------------------------------------ stand-ins for Vatar's SDK and the backend only */

function makeVatarSdk({ mode = 'test', omit = [], initImpl = null } = {}) {
  const handlers = { purchase: [], pause: [], resume: [], theme: [] };
  const listen = (kind) => (cb) => {
    handlers[kind].push(cb);
    return () => {
      handlers[kind] = handlers[kind].filter((x) => x !== cb);
    };
  };
  let n = 0;
  const sdk = {
    calls: { init: 0, session: 0, purchase: [], purchases: 0 },
    issued: [],
    pendingList: [],
    purchaseImpl: null,
    init: async () => {
      sdk.calls.init += 1;
      if (initImpl) return initImpl();
      return { player: { id: 't_p1', name: 'Ada', avatar: null }, session: INIT_TOKEN, mode, theme: 'dark' };
    },
    session: async () => {
      sdk.calls.session += 1;
      n += 1;
      const token = `vtr1.session-${n}-${MARK}`;
      sdk.issued.push(token);
      return { session: token, exp: 1_800_000_900_000 };
    },
    purchase: async (id) => {
      sdk.calls.purchase.push(id);
      return sdk.purchaseImpl ? sdk.purchaseImpl(id) : { purchaseId: 'pur_1', productId: id };
    },
    purchases: async () => {
      sdk.calls.purchases += 1;
      return sdk.pendingList;
    },
    onPurchase: listen('purchase'),
    onPause: listen('pause'),
    onResume: listen('resume'),
    onTheme: listen('theme'),
    fire: (kind, data) => handlers[kind].forEach((fn) => fn(data)),
  };
  for (const name of omit) delete sdk[name];
  return sdk;
}

// A purchases backend as a fetch-shaped function. A claim it confirms is then in its owned list.
function makeBackend({ ownedReply = null } = {}) {
  const b = { calls: [], owned: [], ownedReply };
  b.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    b.calls.push({ url, init, body });
    let reply;
    if (url === OWNED_PATH) reply = b.ownedReply ?? { status: 200, body: { ok: true, owned: [...b.owned] } };
    else {
      reply = { status: 200, body: { ok: true, productId: STARTER_OUTFIT, owned: true, delivered: true, alreadyClaimed: false } };
      if (!b.owned.includes(STARTER_OUTFIT)) b.owned.push(STARTER_OUTFIT);
    }
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'Content-Type': 'application/json' } });
  };
  b.to = (url) => b.calls.filter((c) => c.url === url);
  return b;
}

const makeGame = () => ({
  isPaused: false,
  pause() {
    this.isPaused = true;
  },
  resume() {
    this.isPaused = false;
  },
});
const makeAudio = () => ({
  masterVolume: 0.7,
  setMasterVolume(v) {
    this.masterVolume = v;
  },
});

async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for the condition');
}
const settle = async (rounds = 6) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** A real bridge that finds the SDK through the bridge's own waiting code, with short limits so a missing SDK ends fast. */
function realBridge(sdk) {
  return new VatarBridge({
    getSdk: () => sdk,
    wait: (options) => waitForVatarSdk({ ...options, getSdk: () => sdk, timeoutMs: 60, pollMs: 10 }),
    log: silent,
  });
}

/** A real service on a real bridge, talking to a fake backend. Returns once the bridge has settled. */
async function started({ sdk, backend = makeBackend(), game = makeGame(), audio = makeAudio() } = {}) {
  const bridge = realBridge(sdk);
  const target = {};
  const service = new PurchaseService({ request: backend.fetch, log: silent, target });
  service.start({ vatar: bridge });
  await bridge.start({ game, audio });
  await settle(10);
  return { bridge, service, backend, target, game, audio, sdk };
}

/* ================================================================= the contract with the real bridge */

describe('what the service needs from the real bridge', () => {
  test('the real bridge provides every member the service uses, with the shapes it expects', () => {
    const bridge = new VatarBridge({ log: silent });
    for (const member of ['onChange', 'getState', 'purchaseApi', 'start', 'stop']) {
      assert.equal(typeof bridge[member], 'function', `the bridge no longer provides ${member}()`);
    }
    const state = bridge.getState();
    assert.equal(typeof state.status, 'string');
    assert.ok('mode' in state, 'the bridge state no longer reports the mode');
    assert.ok(Object.getOwnPropertyDescriptor(VatarBridge.prototype, 'mode')?.get, 'the bridge no longer has a mode getter');
    assert.equal(bridge.mode, null, 'no mode before init');
    assert.equal(bridge.purchaseApi(), null, 'no purchase API before init');
    assert.equal(typeof bridge.onChange(() => {}), 'function', 'onChange returns an unsubscribe function');
  });

  test('the service reports exactly why it cannot use a bridge that lacks a member', () => {
    const missing = {
      onChange: { getState: () => ({ status: 'idle' }), purchaseApi: () => null },
      getState: { onChange: () => () => {}, purchaseApi: () => null },
      purchaseApi: { onChange: () => () => {}, getState: () => ({ status: 'idle' }) },
    };
    const expectation = { onChange: 'no_bridge', getState: 'no_bridge', purchaseApi: 'bridge_incompatible' };
    for (const [member, bridge] of Object.entries(missing)) {
      const service = new PurchaseService({ log: silent, target: {} });
      assert.doesNotThrow(() => service.start({ vatar: bridge }), member);
      assert.equal(service.getState().status, STATUS.UNAVAILABLE, member);
      assert.equal(service.getState().reason, expectation[member], member);
    }
  });

  test('purchases.js never reaches into the bridge: no .sdk, no getSession(), no raw SDK object', () => {
    const code = fs.readFileSync(path.join(GAME_DIR, 'src', 'vatar', 'purchases.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(code, /\.sdk\b|getSession\s*\(|globalThis\.Vatar|window\.Vatar|\bVatar\.(init|session|purchase|purchases|onPurchase|onPause|onResume|onTheme)\b/);
    assert.match(code, /this\.bridge\.purchaseApi\(\)/);
  });
});

/* ================================================================= the singletons, started like main.js does */

describe('the real singletons, started in main.js order (nothing replaced but the SDK object and the network)', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    purchasesSingleton.stop();
    vatarSingleton.stop();
    vatarSingleton.resetState();
    delete globalThis.Vatar;
    delete globalThis.__emmyPurchases;
    globalThis.fetch = realFetch;
  });

  test('vatar.start() then purchases.start({ vatar }), neither awaited: both come up, the service reads ownership with a FRESH session', async () => {
    const sdk = makeVatarSdk({ mode: 'test' });
    const backend = makeBackend();
    globalThis.Vatar = sdk;
    globalThis.fetch = backend.fetch;
    const game = makeGame();
    const audio = makeAudio();

    vatarSingleton.start({ game, audio }); // main.js: try { vatar.start({ game, audio }); } catch ...
    purchasesSingleton.start({ vatar: vatarSingleton }); // main.js: try { purchases.start({ vatar }); } catch ...
    await until(() => purchasesSingleton.getState().ownershipLoaded);

    assert.equal(vatarSingleton.getState().status, 'ready');
    assert.equal(vatarSingleton.inVatar, true);
    const state = purchasesSingleton.getState();
    assert.deepEqual([state.status, state.available, state.mode, state.purchasable], [STATUS.READY, true, 'test', true]);
    assert.equal(sdk.calls.init, 1, 'the bridge initialised the SDK once, the service did not init it again');

    const read = backend.to(OWNED_PATH);
    assert.equal(read.length, 1);
    assert.deepEqual(Object.keys(read[0].body), ['session']);
    assert.equal(read[0].body.session, sdk.issued[0], 'the token sent is the one Vatar.session() just issued');
    assert.notEqual(read[0].body.session, INIT_TOKEN, 'never the token from init()');
    assert.equal(sdk.calls.session, 1);
  });

  test('a purchase through the real singletons: pay sheet, claim with { session, purchaseId }, then owned; a refund later removes it', async () => {
    const sdk = makeVatarSdk({ mode: 'test' });
    const backend = makeBackend();
    globalThis.Vatar = sdk;
    globalThis.fetch = backend.fetch;
    vatarSingleton.start({ game: makeGame(), audio: makeAudio() });
    purchasesSingleton.start({ vatar: vatarSingleton });
    await until(() => purchasesSingleton.getState().ownershipLoaded);

    const result = await purchasesSingleton.buy();
    assert.equal(result.ok, true);
    assert.deepEqual(sdk.calls.purchase, [STARTER_OUTFIT]);
    const claim = backend.to(CLAIM_PATH)[0];
    assert.deepEqual(Object.keys(claim.body), ['session', 'purchaseId']);
    assert.equal(claim.body.purchaseId, 'pur_1');
    assert.ok(sdk.issued.includes(claim.body.session) && claim.body.session !== INIT_TOKEN);
    assert.equal(purchasesSingleton.owns(STARTER_OUTFIT), true);

    backend.owned = []; // the backend saw a refund
    assert.equal((await purchasesSingleton.refreshOwnership()).ok, true);
    assert.equal(purchasesSingleton.owns(STARTER_OUTFIT), false);
  });

  test('every backend request in a whole run used its own fresh Vatar.session(), and the bridge session was never read', async () => {
    const sdk = makeVatarSdk({ mode: 'test' });
    const backend = makeBackend();
    globalThis.Vatar = sdk;
    globalThis.fetch = backend.fetch;
    vatarSingleton.getSession = () => {
      throw new Error('the purchase service must never read the bridge session');
    };
    try {
      vatarSingleton.start({ game: makeGame(), audio: makeAudio() });
      purchasesSingleton.start({ vatar: vatarSingleton });
      await until(() => purchasesSingleton.getState().ownershipLoaded);
      sdk.pendingList = [{ purchaseId: 'pur_old', productId: STARTER_OUTFIT }];
      await purchasesSingleton.recover();
      await purchasesSingleton.refreshOwnership();
      sdk.fire('purchase', { purchaseId: 'pur_away', productId: STARTER_OUTFIT });
      await settle();
    } finally {
      delete vatarSingleton.getSession;
    }
    const sent = backend.calls.map((c) => c.body.session);
    assert.ok(sent.length >= 4);
    assert.equal(new Set(sent).size, sent.length, 'no token was ever reused');
    assert.ok(sent.every((t) => sdk.issued.includes(t)), 'every token came from Vatar.session()');
    assert.equal(sdk.calls.session, sent.length, 'one Vatar.session() call per backend request, no more, no fewer');
    assert.ok(!JSON.stringify(backend.calls.map((c) => c.body)).includes(INIT_TOKEN));
  });

  test('the SDK arriving late (its script finishes after the game started) is found by the bridge, then purchases come up', async () => {
    const sdk = makeVatarSdk({ mode: 'test' });
    const backend = makeBackend();
    globalThis.fetch = backend.fetch;
    vatarSingleton.start({ game: makeGame(), audio: makeAudio() });
    purchasesSingleton.start({ vatar: vatarSingleton });
    await settle();
    assert.equal(purchasesSingleton.getState().status, STATUS.WAITING, 'nothing happens until Vatar is initialised');
    assert.equal(backend.calls.length, 0);
    assert.equal(purchasesSingleton.isReady(), false);
    setTimeout(() => {
      globalThis.Vatar = sdk;
    }, 150);
    await until(() => purchasesSingleton.isReady(), 5000);
    await until(() => purchasesSingleton.getState().ownershipLoaded);
    assert.equal(backend.to(OWNED_PATH).length, 1);
  });
});

/* ================================================================= only after init, only in a known mode */

describe('purchases exist only after a successful init, and only in a known mode', () => {
  test('before init completes nothing is available and nothing is asked of Vatar or the backend', async () => {
    const sdk = makeVatarSdk();
    const gate = {};
    const slow = new Promise((resolve) => {
      gate.release = resolve;
    });
    const realInit = sdk.init;
    sdk.init = async () => {
      await slow;
      return realInit();
    };
    const backend = makeBackend();
    const bridge = realBridge(sdk);
    const service = new PurchaseService({ request: backend.fetch, log: silent, target: {} });
    service.start({ vatar: bridge });
    const starting = bridge.start({});
    await settle(10);
    assert.equal(bridge.getState().status, 'waiting');
    assert.equal(bridge.purchaseApi(), null);
    assert.equal(service.getState().status, STATUS.WAITING);
    assert.equal((await service.buy()).code, 'sdk_unavailable');
    assert.deepEqual([backend.calls.length, sdk.calls.session, sdk.calls.purchase.length, sdk.calls.purchases], [0, 0, 0, 0]);
    gate.release();
    await starting;
    await settle(10);
    assert.equal(service.getState().status, STATUS.READY);
    assert.ok(sdk.calls.session >= 1);
  });

  test('a failed init() (not framed, timeout, anything) means no purchases, ever, and no requests', async () => {
    for (const code of ['not_framed', 'timeout', 'error']) {
      const sdk = makeVatarSdk({
        initImpl: () => {
          throw Object.assign(new Error(code), { code });
        },
      });
      const { service, backend, bridge, target } = await started({ sdk });
      assert.equal(service.getState().status, STATUS.UNAVAILABLE, code);
      assert.equal(bridge.purchaseApi(), null, code);
      assert.equal((await service.buy()).code, 'sdk_unavailable', code);
      assert.deepEqual([backend.calls.length, sdk.calls.session, sdk.calls.purchase.length], [0, 0, 0], code);
      assert.equal(target.__emmyPurchases, undefined, code);
    }
  });

  test('no Vatar SDK at all (a plain browser tab): the real waiting code gives up, purchases stay off, the game plays on', async () => {
    const bridge = new VatarBridge({ getSdk: () => undefined, wait: (o) => waitForVatarSdk({ ...o, getSdk: () => undefined, timeoutMs: 40, pollMs: 10 }), log: silent });
    const backend = makeBackend();
    const service = new PurchaseService({ request: backend.fetch, log: silent, target: {} });
    service.start({ vatar: bridge });
    await bridge.start({});
    await settle(10);
    assert.equal(bridge.getState().status, 'unavailable');
    assert.equal(service.getState().status, STATUS.UNAVAILABLE);
    assert.equal((await service.buy()).code, 'sdk_unavailable');
    assert.equal(backend.calls.length, 0);
  });

  test('a mode that is not live or test: the bridge stays up for pause/resume/theme, but offers no purchases', async () => {
    for (const mode of ['staging', '', undefined, null, 'TEST', 7]) {
      const sdk = makeVatarSdk({ initImpl: () => ({ player: { id: 't_p1', name: 'Ada', avatar: null }, session: INIT_TOKEN, mode, theme: 'light' }) });
      const { service, backend, bridge, target, game } = await started({ sdk });
      const label = JSON.stringify(mode);
      assert.equal(bridge.getState().status, 'ready', label);
      assert.equal(bridge.purchaseApi(), null, label);
      assert.equal(service.getState().status, STATUS.UNAVAILABLE, label);
      assert.equal(service.getState().reason, 'unknown_mode', label);
      assert.equal((await service.buy()).code, 'sdk_unavailable', label);
      assert.deepEqual([backend.calls.length, sdk.calls.session, sdk.calls.purchase.length], [0, 0, 0], label);
      assert.equal(target.__emmyPurchases, undefined, label);
      sdk.fire('pause');
      assert.equal(game.isPaused, true, `${label}: Stage 1 pause still works`);
      sdk.fire('resume');
      assert.equal(game.isPaused, false, label);
    }
  });

  test('an SDK without the four purchase methods keeps every Stage 1 behaviour but sells nothing', async () => {
    for (const missing of ['session', 'purchase', 'purchases', 'onPurchase']) {
      const sdk = makeVatarSdk({ omit: [missing] });
      const { service, bridge, game, backend } = await started({ sdk });
      assert.equal(bridge.getState().status, 'ready', missing);
      assert.equal(bridge.purchaseApi(), null, missing);
      assert.equal(service.getState().reason, 'sdk_incomplete', missing);
      sdk.fire('pause');
      assert.equal(game.isPaused, true, missing);
      sdk.fire('resume');
      assert.equal(backend.calls.length, 0, missing);
    }
  });

  test('"test" and "live" both come up; only test mode gets the console hook', async () => {
    for (const mode of ['test', 'live']) {
      const sdk = makeVatarSdk({ mode });
      const { service, target, bridge } = await started({ sdk });
      assert.equal(bridge.mode, mode);
      assert.deepEqual([service.getState().status, service.getState().mode, service.getState().purchasable], [STATUS.READY, mode, true], mode);
      assert.equal(target.__emmyPurchases === service.consoleApi(), mode === 'test', mode);
    }
  });

  test('even if the bridge\'s internals looked complete, purchaseApi() still demands a ready status (a second guard, not just the mode)', async () => {
    const sdk = makeVatarSdk({ mode: 'test' });
    const bridge = realBridge(sdk);
    bridge.sdk = sdk; // forced: an SDK found, a known mode recorded, but init() has not succeeded
    bridge.modeValue = 'test';
    for (const status of ['idle', 'waiting', 'unavailable', 'not_framed', 'error']) {
      bridge.status = status;
      assert.equal(bridge.purchaseApi(), null, status);
    }
    bridge.status = 'ready';
    assert.ok(bridge.purchaseApi(), 'and the same internals ARE accepted once ready, so the guard is the status');
  });

  test('after stop() the bridge hands out no purchase API, and an API obtained earlier refuses to work', async () => {
    const sdk = makeVatarSdk();
    const { bridge } = await started({ sdk });
    const api = bridge.purchaseApi();
    assert.ok(api);
    assert.equal(await api.session().then((r) => typeof r.session), 'string');
    bridge.stop();
    assert.equal(bridge.purchaseApi(), null);
    for (const call of [() => api.session(), () => api.purchase(STARTER_OUTFIT), () => api.purchases()]) {
      assert.equal(await call().then(() => 'worked', (e) => e.code), 'not_framed');
    }
    assert.equal(typeof api.onPurchase(() => {}), 'function', 'onPurchase answers with a harmless unsubscribe');
  });
});

/* ================================================================= Stage 1 behaviour is preserved */

describe('Stage 1 pause, resume, theme and session privacy are unchanged by the purchase service', () => {
  test('a purchase is made while Vatar pauses and resumes the game around its pay sheet: the bridge does its Stage 1 work, the service does not interfere', async () => {
    const sdk = makeVatarSdk();
    sdk.purchaseImpl = async (id) => {
      sdk.fire('pause'); // the pay sheet opens: Vatar pauses the game
      assert.equal(game.isPaused, true, 'the bridge paused the game');
      assert.equal(audio.masterVolume, 0, 'and ducked the audio');
      sdk.fire('resume'); // the pay sheet closes
      return { purchaseId: 'pur_1', productId: id };
    };
    const game = makeGame();
    const audio = makeAudio();
    const { service } = await started({ sdk, game, audio });
    const result = await service.buy();
    assert.equal(result.ok, true);
    assert.equal(game.isPaused, false, 'resumed exactly once');
    assert.equal(audio.masterVolume, 0.7, 'the volume is back');
    assert.equal(service.owns(STARTER_OUTFIT), true);
  });

  test('theme changes still reach the bridge, and the service ignores them', async () => {
    const sdk = makeVatarSdk();
    const { bridge, service, backend } = await started({ sdk });
    const before = backend.calls.length;
    sdk.fire('theme', 'light');
    assert.equal(bridge.theme, 'light');
    sdk.fire('theme', 'dark');
    assert.equal(bridge.theme, 'dark');
    assert.equal(backend.calls.length, before);
    assert.equal(service.isReady(), true);
  });

  test('no token appears in the bridge state, the service state, the console hook, the purchase API or any request except as the session field', async () => {
    const sdk = makeVatarSdk();
    const backend = makeBackend();
    const { bridge, service, target } = await started({ sdk, backend });
    await service.buy();
    const seen = JSON.stringify({ bridge: bridge.getState(), service: service.getState(), hook: target.__emmyPurchases, api: bridge.purchaseApi(), player: bridge.player });
    assert.ok(!seen.includes(INIT_TOKEN) && !seen.includes(MARK), 'no token in any snapshot');
    assert.equal(bridge.getState().hasSession, true, 'the bridge still reports only THAT it has a session');
    for (const call of backend.calls) {
      const { session, ...rest } = call.body;
      assert.ok(sdk.issued.includes(session));
      assert.ok(!JSON.stringify(rest).includes(MARK));
      assert.ok(!JSON.stringify(call.init.headers).includes(MARK));
    }
  });

  test('the console hook is a frozen set of functions: neither the bridge, the Vatar API nor a token can be reached through it', async () => {
    const sdk = makeVatarSdk({ mode: 'test' });
    const { target, bridge } = await started({ sdk });
    const hook = target.__emmyPurchases;
    assert.equal(Object.isFrozen(hook), true);
    assert.ok(Object.values(hook).every((v) => typeof v === 'function'));
    const reachable = new Set();
    const walk = (value, depth = 0) => {
      if (value === null || (typeof value !== 'object' && typeof value !== 'function') || reachable.has(value) || depth > 4) return;
      reachable.add(value);
      for (const key of Reflect.ownKeys(value)) {
        let next;
        try {
          next = value[key];
        } catch (_) {
          continue;
        }
        walk(next, depth + 1);
      }
    };
    walk(hook);
    assert.equal(reachable.has(bridge), false);
    assert.equal(reachable.has(sdk), false);
    assert.equal(reachable.has(bridge.purchaseApi()), false);
  });
});
