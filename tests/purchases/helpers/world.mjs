// Shared set-up for the purchase tests: a clock, a fake Vatar, a D1 stand-in with the REAL migration,
// the real handlers, and a log that remembers every line.
import { createD1 } from './d1.mjs';
import { createFakeVatar, TEST_SECRET, LIVE_SECRET } from './fakeVatar.mjs';
import { handleClaim, handleOwned } from '../../../functions/_lib/handlers.js';

export const ORIGIN = 'https://game.emmystack01.com';
export const PRODUCT = 'emmy_starter_outfit';

export function createWorld({ mode = 'test', secret, expect, withDb = true } = {}) {
  const clock = { now: 1_800_000_000_000, advance(ms) { this.now += ms; } };
  const vatar = createFakeVatar({ secret: secret ?? (mode === 'live' ? LIVE_SECRET : TEST_SECRET), mode, clock });
  const db = createD1();
  const logs = [];
  const env = { VATAR_SECRET: vatar.secret, VATAR_EXPECT_MODE: expect ?? mode, ...(withDb ? { DB: db } : {}) };
  const deps = { fetch: vatar.fetch, now: () => clock.now, log: (line) => logs.push(line) };

  const request = (path, body, { headers = {}, method = 'POST', raw } = {}) =>
    new Request(ORIGIN + path, { method, headers: { 'Content-Type': 'application/json', Origin: ORIGIN, ...headers }, body: method === 'GET' ? undefined : raw ?? JSON.stringify(body) });

  const world = {
    clock, vatar, db, env, deps, logs, request,
    async claim(session, purchaseId) {
      const res = await handleClaim(request('/api/purchases/claim', { session, purchaseId }), env, deps);
      return { status: res.status, body: await res.json(), headers: res.headers };
    },
    async owned(session) {
      const res = await handleOwned(request('/api/purchases/owned', { session }), env, deps);
      return { status: res.status, body: await res.json(), headers: res.headers };
    },
    row: (id) => db.rows('SELECT * FROM purchases WHERE purchase_id = ?', id)[0] ?? null,
    rows: () => db.rows('SELECT * FROM purchases ORDER BY created_at, purchase_id'),
    events: (id) => db.rows('SELECT event FROM purchase_events WHERE purchase_id = ? ORDER BY id', id).map((r) => r.event),
    allEvents: () => db.rows('SELECT * FROM purchase_events'),
    /** A signed-in player who has paid for the outfit. Returns { session, purchaseId, playerId }. */
    paidPlayer(playerId = 't_player1', purchaseId = `pur_${playerId}`, over = {}) {
      vatar.purchase({ id: purchaseId, playerId, ...over });
      return { playerId, purchaseId, session: vatar.session(playerId) };
    },
  };
  return world;
}
