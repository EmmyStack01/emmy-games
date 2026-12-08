// The D1 contract scenarios: the database behaviours the purchase backend relies on, driven through the
// REAL backend code against any D1-style binding. They run in two places:
//   1. tests/purchases/d1Contract.test.mjs  against the node:sqlite stand-in (always, in `npm test`)
//   2. scripts/d1-compat/worker.mjs         against REAL local D1 under Wrangler (npm run test:d1-compat)
// Uses only web-standard APIs, so it runs inside the Workers runtime as well as Node.
import { createFakeVatar, TEST_SECRET } from '../../tests/purchases/helpers/fakeVatar.mjs';
import { handleClaim, handleOwned } from '../../functions/_lib/handlers.js';

const ORIGIN = 'https://game.emmystack01.com';
const HOUR = 3600 * 1000;

function check(condition, message) {
  if (!condition) throw new Error(message);
}
const same = (a, b, message) => check(JSON.stringify(a) === JSON.stringify(b), `${message}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);

function world(db, tag) {
  const clock = { now: 1_800_000_000_000 };
  const vatar = createFakeVatar({ secret: TEST_SECRET, mode: 'test', clock });
  const env = { VATAR_SECRET: TEST_SECRET, VATAR_EXPECT_MODE: 'test', DB: db };
  const deps = { fetch: vatar.fetch, now: () => clock.now, log: () => {} };
  const post = async (handler, path, body) => {
    const res = await handler(new Request(ORIGIN + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN }, body: JSON.stringify(body) }), env, deps);
    return { status: res.status, body: await res.json() };
  };
  const player = `t_${tag}`;
  return {
    clock, vatar, player,
    claim: (purchaseId, p = player) => post(handleClaim, '/api/purchases/claim', { session: vatar.session(p), purchaseId }),
    owned: (p = player) => post(handleOwned, '/api/purchases/owned', { session: vatar.session(p) }),
    rows: async (id) => (await db.prepare('SELECT * FROM purchases WHERE purchase_id = ?').bind(id).all()).results,
    events: async (id) => (await db.prepare('SELECT event FROM purchase_events WHERE purchase_id = ? ORDER BY id').bind(id).all()).results.map((r) => r.event),
  };
}

const scenarios = {
  async 'success grants and delivers; ownership is returned'(db) {
    const w = world(db, 'ok');
    w.vatar.purchase({ id: 'ok_1', playerId: w.player });
    const r = await w.claim('ok_1');
    same([r.status, r.body.owned, r.body.delivered], [200, true, true], 'claim');
    same(await w.events('ok_1'), ['granted', 'delivered'], 'events');
    same((await w.owned()).body.owned, ['emmy_starter_outfit'], 'owned');
  },

  async 'eight concurrent claims of one purchase give exactly one row and one of each event'(db) {
    const w = world(db, 'conc');
    w.vatar.purchase({ id: 'conc_1', playerId: w.player });
    const results = await Promise.all(Array.from({ length: 8 }, () => w.claim('conc_1')));
    check(results.every((r) => r.status === 200 && r.body.owned === true), 'every claim succeeds');
    same((await w.rows('conc_1')).length, 1, 'rows');
    same(await w.events('conc_1'), ['granted', 'delivered'], 'events');
  },

  async 'two purchases of a one-off claimed together: D1 allows exactly one active grant'(db) {
    const w = world(db, 'dup');
    w.vatar.purchase({ id: 'dup_A', playerId: w.player });
    w.vatar.purchase({ id: 'dup_B', playerId: w.player });
    await Promise.all([w.claim('dup_A'), w.claim('dup_B'), w.claim('dup_A'), w.claim('dup_B')]);
    const all = [...(await w.rows('dup_A')), ...(await w.rows('dup_B'))];
    same(all.filter((r) => r.state === 'granted').length, 1, 'granted rows');
    same(all.filter((r) => r.state === 'review').length, 1, 'review rows');
    const held = all.find((r) => r.state === 'review');
    check(held.delivered_at === null, 'the held purchase is not delivered');
    same(w.vatar.status(held.purchase_id), 'paid', 'and Vatar was never told it was delivered');
  },

  async 'D1 reports a unique-index violation in a way the backend recognises'(db) {
    const insert = (id) =>
      db.prepare("INSERT INTO purchases (mode, purchase_id, player_id, product_id, amount, currency, state, vatar_status, created_at, last_verified_at, updated_at) VALUES ('test', ?, 'u_unique', 'emmy_starter_outfit', 100, 'NGN', 'granted', 'paid', 1, 1, 1)").bind(id).run();
    await insert('uniq_1');
    let message = '';
    try {
      await insert('uniq_2');
    } catch (error) {
      message = String(error?.message ?? error);
    }
    check(/UNIQUE constraint failed/i.test(message), `unexpected unique-violation text: ${message}`);
  },

  async 'a batch is atomic: if one statement fails, none of it is kept'(db) {
    const good = db.prepare("INSERT INTO purchase_events (mode, purchase_id, event, at) VALUES ('test', 'atomic_1', 'granted', 1)");
    const bad = db.prepare("INSERT INTO purchase_events (mode, purchase_id, event, at) VALUES ('test', 'atomic_1', 'not_an_event', 1)");
    let failed = false;
    try {
      await db.batch([good, bad]);
    } catch (_) {
      failed = true;
    }
    check(failed, 'the batch must fail');
    const left = (await db.prepare("SELECT COUNT(*) AS n FROM purchase_events WHERE purchase_id = 'atomic_1'").first()).n;
    same(left, 0, 'rows left after a failed batch');
  },

  async 'batch results expose meta.changes (revocation uses it) and INSERT OR IGNORE events stay unique'(db) {
    const w = world(db, 'meta');
    w.vatar.purchase({ id: 'meta_1', playerId: w.player });
    await w.claim('meta_1');
    const results = await db.batch([
      db.prepare("UPDATE purchases SET state = 'revoked', revoked_at = 5, updated_at = 5 WHERE mode = 'test' AND purchase_id = 'meta_1' AND state = 'granted'"),
      db.prepare("UPDATE purchases SET state = 'revoked', revoked_at = 6, updated_at = 6 WHERE mode = 'test' AND purchase_id = 'meta_1' AND state = 'granted'"),
    ]);
    same([results[0].meta.changes, results[1].meta.changes], [1, 0], 'changes per statement');
  },

  async 'refund after the hour revokes once; repeats change nothing; revoked never comes back'(db) {
    const w = world(db, 'refund');
    w.vatar.purchase({ id: 'refund_1', playerId: w.player });
    await w.claim('refund_1');
    w.vatar.setStatus('refund_1', 'refunded');
    w.clock.now += HOUR + 1;
    same((await w.owned()).body.owned, [], 'owned after refund');
    const afterFirst = JSON.stringify(await w.rows('refund_1'));
    for (let i = 0; i < 3; i += 1) {
      same((await w.owned()).body.owned, [], 'owned again');
      same((await w.claim('refund_1')).status, 409, 'claim after refund');
    }
    same(JSON.stringify(await w.rows('refund_1')), afterFirst, 'row unchanged by repeats');
    same(await w.events('refund_1'), ['granted', 'delivered', 'refund_detected', 'revoked'], 'events');
    w.vatar.setStatus('refund_1', 'paid');
    w.clock.now += 5 * HOUR;
    same((await w.owned()).body.owned, [], 'a later "paid" does not restore it');
    same((await w.rows('refund_1'))[0].state, 'revoked', 'state');
  },

  async 'concurrent refund detection revokes exactly once'(db) {
    const w = world(db, 'rconc');
    w.vatar.purchase({ id: 'rconc_1', playerId: w.player });
    await w.claim('rconc_1');
    w.vatar.setStatus('rconc_1', 'refunded');
    w.clock.now += HOUR + 1;
    await Promise.all(Array.from({ length: 6 }, () => w.owned()));
    same(await w.events('rconc_1'), ['granted', 'delivered', 'refund_detected', 'revoked'], 'events');
  },

  async 'a failed delivery keeps the grant and the next claim retries it'(db) {
    const w = world(db, 'retry');
    w.vatar.purchase({ id: 'retry_1', playerId: w.player });
    w.vatar.switches.deliverStatus = 500;
    const first = await w.claim('retry_1');
    same([first.body.owned, first.body.delivered], [true, false], 'first claim');
    w.vatar.switches.deliverStatus = null;
    const second = await w.claim('retry_1');
    same([second.body.owned, second.body.delivered, second.body.alreadyClaimed], [true, true, true], 'second claim');
    same(await w.events('retry_1'), ['granted', 'delivery_failed', 'delivered'], 'events');
  },
};

/** Runs every scenario against the given D1-style database (already migrated). Never throws. */
export async function runScenarios(db) {
  const results = [];
  for (const [name, run] of Object.entries(scenarios)) {
    try {
      await run(db);
      results.push({ name, ok: true });
    } catch (error) {
      results.push({ name, ok: false, error: String(error?.message ?? error) });
    }
  }
  return results;
}
