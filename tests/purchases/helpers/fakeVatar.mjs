// A stand-in for Vatar's server API that follows ONLY what Vatar's docs publish
// (https://lagoslife.app/developers/docs): the three endpoints, the Bearer secret, the response shapes
// and the documented error codes. Extra switches let tests simulate outages and refunds.
//
// MOCK-BASED: this proves how OUR code reacts to the documented contract, not how Vatar behaves.
// How Vatar reports a refund after delivery is NOT documented, so refunds are simulated both ways the docs
// allow for (status "refunded" on GET, and the 409 "refunded" error code).

export const TEST_SECRET = 'vtr_test_unit_test_only';
export const LIVE_SECRET = 'vtr_live_unit_test_only';

export function createFakeVatar({ secret = TEST_SECRET, mode = 'test', clock } = {}) {
  const sessions = new Map(); // token -> { playerId, mode, exp }
  const purchases = new Map(); // id -> { id, productId, playerId, amount, currency, status, createdAt, mode }
  const calls = []; // { method, path } in order
  const sw = { down: false, rateLimited: false, deliverStatus: null, refundAs: 'status', unreadable: false };
  let counter = 0;

  const reply = (status, body, headers = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
  const err = (status, code, headers) => reply(status, { error: code, message: 'x' }, headers);

  async function fetchImpl(url, init = {}) {
    const u = new URL(url);
    const apiPath = u.pathname.replace('/api/games/v1', '');
    const method = init.method ?? 'GET';
    calls.push({ method, path: apiPath, auth: init.headers?.Authorization ?? null });
    if (sw.down) throw new TypeError('network down');
    if (u.origin + '/api/games/v1' !== 'https://lagoslife.app/api/games/v1') throw new Error(`unexpected host ${u.origin}`);
    if (init.headers?.Authorization !== `Bearer ${secret}`) return err(401, 'bad_secret');
    if (sw.rateLimited) return err(429, 'rate_limited', { 'Retry-After': '7' });
    if (sw.unreadable) return new Response('<html>oops</html>', { status: 502 });

    if (method === 'POST' && apiPath === '/session/verify') {
      let body;
      try {
        body = JSON.parse(init.body);
      } catch (_) {
        return err(400, 'bad_request');
      }
      const s = sessions.get(body?.session);
      if (!s) return err(401, 'invalid_token');
      if (s.mode !== mode) return err(403, 'wrong_mode');
      if (s.exp < clock.now) return err(401, 'expired');
      return reply(200, { playerId: s.playerId, name: 'Tolu', gameId: 'game-1', exp: s.exp, mode: s.mode });
    }

    const m = /^\/purchases\/([^/]+)(\/deliver)?$/.exec(apiPath);
    if (m) {
      const p = purchases.get(decodeURIComponent(m[1]));
      if (!p || p.status === 'pending' || p.status === 'failed' || p.status === 'cancelled') return err(404, 'not_found');
      if (p.mode !== mode) return err(403, 'wrong_mode');
      if (method === 'GET' && !m[2]) {
        if (p.status === 'refunded' && sw.refundAs === '409') return err(409, 'refunded');
        return reply(200, { id: p.id, productId: p.productId, playerId: p.playerId, amount: p.amount, currency: p.currency, status: p.status, createdAt: p.createdAt, mode: p.mode });
      }
      if (method === 'POST' && m[2]) {
        if (sw.deliverStatus) return err(sw.deliverStatus, 'error');
        if (p.status === 'refunded') return err(409, 'refunded');
        p.status = 'delivered';
        return reply(200, { id: p.id, status: 'delivered', deliveredAt: clock.now });
      }
    }
    return err(404, 'not_found');
  }

  return {
    fetch: fetchImpl,
    calls,
    switches: sw,
    secret,
    mode,
    /** A signed-in player: returns the session token the game would hold. */
    session(playerId, { expired = false, sessionMode = mode } = {}) {
      counter += 1;
      const token = `vtr1.SESSION-${playerId}-${counter}-DO-NOT-LOG`;
      sessions.set(token, { playerId, mode: sessionMode, exp: clock.now + (expired ? -1 : 15 * 60 * 1000) });
      return token;
    },
    /** A purchase that Vatar has (status paid by default; pending/failed/cancelled are invisible, as unpaid ones are 404). */
    purchase({ id, playerId, productId = 'emmy_starter_outfit', amount = 100, currency = 'NGN', status = 'paid', purchaseMode = mode }) {
      purchases.set(id, { id, productId, playerId, amount, currency, status, createdAt: clock.now, mode: purchaseMode });
      return id;
    },
    setStatus(id, status) {
      purchases.get(id).status = status;
    },
    status: (id) => purchases.get(id)?.status,
    count: (method, pathPattern) => calls.filter((c) => c.method === method && pathPattern.test(c.path)).length,
    resetCalls: () => calls.splice(0, calls.length),
  };
}
