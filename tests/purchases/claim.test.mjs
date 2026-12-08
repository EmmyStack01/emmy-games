// Claiming a purchase: success, duplicates, interruptions, delivery failures, failed/unpaid/invalid
// purchases, one-off rules and atomicity. Real: the handlers, verification logic and SQL (via node:sqlite
// with the real migration). Faked: Vatar's server API (documented contract only) and the clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorld, PRODUCT } from './helpers/world.mjs';

const owned = async (w, session) => (await w.owned(session)).body.owned;

test('success: a verified paid purchase is granted once, delivered, and shows up as owned', async () => {
  const w = createWorld();
  const p = w.paidPlayer();
  const r = await w.claim(p.session, p.purchaseId);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true, productId: PRODUCT, owned: true, delivered: true, alreadyClaimed: false });
  const row = w.row(p.purchaseId);
  assert.equal(row.state, 'granted');
  assert.equal(row.mode, 'test');
  assert.equal(row.amount, 100);
  assert.equal(row.currency, 'NGN');
  assert.ok(row.delivered_at);
  assert.deepEqual(w.events(p.purchaseId), ['granted', 'delivered']);
  assert.equal(w.vatar.status(p.purchaseId), 'delivered');
  assert.deepEqual(await owned(w, p.session), [PRODUCT]);
});

test('the claim talks to Vatar in the documented order: verify the session, read the purchase, then deliver', async () => {
  const w = createWorld();
  const p = w.paidPlayer();
  await w.claim(p.session, p.purchaseId);
  assert.deepEqual(w.vatar.calls.map((c) => `${c.method} ${c.path}`), ['POST /session/verify', `GET /purchases/${p.purchaseId}`, `POST /purchases/${p.purchaseId}/deliver`]);
  assert.ok(w.vatar.calls.every((c) => c.auth === `Bearer ${w.vatar.secret}`));
});

test('a repeated claim grants nothing new and does not call deliver again', async () => {
  const w = createWorld();
  const p = w.paidPlayer();
  await w.claim(p.session, p.purchaseId);
  w.vatar.resetCalls();
  const again = await w.claim(w.vatar.session(p.playerId), p.purchaseId);
  assert.equal(again.status, 200);
  assert.equal(again.body.alreadyClaimed, true);
  assert.equal(again.body.delivered, true);
  assert.equal(w.rows().length, 1);
  assert.deepEqual(w.events(p.purchaseId), ['granted', 'delivered']);
  assert.equal(w.vatar.count('POST', /deliver$/), 0);
  assert.equal(w.vatar.count('GET', /purchases/), 0, 'within the hour nothing is re-read');
});

test('purchase(), onPurchase and purchases() all report the same payment at once: still one grant', async () => {
  const w = createWorld();
  const p = w.paidPlayer();
  const claims = await Promise.all(Array.from({ length: 8 }, () => w.claim(w.vatar.session(p.playerId), p.purchaseId)));
  assert.ok(claims.every((c) => c.status === 200 && c.body.owned === true && c.body.delivered === true));
  assert.equal(claims.filter((c) => c.body.alreadyClaimed === false).length >= 1, true);
  assert.equal(w.rows().length, 1);
  assert.equal(w.rows()[0].state, 'granted');
  assert.deepEqual(w.events(p.purchaseId), ['granted', 'delivered'], 'each audit event exactly once');
});

test('an interrupted purchase (paid, game closed) is claimed on the next start and then owned', async () => {
  const w = createWorld();
  const p = w.paidPlayer();
  assert.deepEqual(await owned(w, p.session), [], 'nothing owned before the claim');
  await w.claim(w.vatar.session(p.playerId), p.purchaseId); // purchases() after init() on the next start
  assert.deepEqual(await owned(w, w.vatar.session(p.playerId)), [PRODUCT]);
});

test('delivery failure is safe to retry: ownership is kept, delivered_at stays empty, the next claim delivers', async () => {
  const w = createWorld();
  const p = w.paidPlayer();
  w.vatar.switches.deliverStatus = 500;
  const first = await w.claim(p.session, p.purchaseId);
  assert.equal(first.status, 200);
  assert.equal(first.body.owned, true);
  assert.equal(first.body.delivered, false);
  assert.equal(w.row(p.purchaseId).delivered_at, null);
  assert.equal(w.row(p.purchaseId).delivery_attempts, 1);
  assert.deepEqual(w.events(p.purchaseId), ['granted', 'delivery_failed']);
  assert.deepEqual(await owned(w, p.session), [PRODUCT], 'the player has the outfit even though Vatar was not told yet');

  w.vatar.switches.deliverStatus = 500;
  await w.claim(w.vatar.session(p.playerId), p.purchaseId); // fails again
  assert.equal(w.row(p.purchaseId).delivery_attempts, 2);
  assert.deepEqual(w.events(p.purchaseId), ['granted', 'delivery_failed'], 'the failure is audited once');

  w.vatar.switches.deliverStatus = null;
  const retry = await w.claim(w.vatar.session(p.playerId), p.purchaseId);
  assert.equal(retry.body.delivered, true);
  assert.equal(retry.body.alreadyClaimed, true);
  assert.ok(w.row(p.purchaseId).delivered_at);
  assert.deepEqual(w.events(p.purchaseId), ['granted', 'delivery_failed', 'delivered']);
  assert.equal(w.rows().length, 1);
});

test('a network error while delivering is treated like any delivery failure', async () => {
  const w = createWorld();
  const p = w.paidPlayer();
  const realFetch = w.deps.fetch;
  w.deps.fetch = async (url, init) => {
    if (/deliver$/.test(String(url))) throw new TypeError('network down');
    return realFetch(url, init);
  };
  const r = await w.claim(p.session, p.purchaseId);
  assert.equal(r.body.owned, true);
  assert.equal(r.body.delivered, false);
  assert.equal(w.row(p.purchaseId).state, 'granted');
});

test('a purchase Vatar already shows as "delivered" is granted without calling deliver again', async () => {
  const w = createWorld();
  const p = w.paidPlayer('t_p', 'pur_done', { status: 'delivered' });
  const r = await w.claim(p.session, p.purchaseId);
  assert.equal(r.body.owned, true);
  assert.equal(r.body.delivered, true);
  assert.equal(w.vatar.count('POST', /deliver$/), 0);
  assert.deepEqual(w.events(p.purchaseId), ['granted']);
});

test('failed, cancelled and unpaid purchases (Vatar says 404) never grant, and leave no record at all', async () => {
  for (const status of ['pending', 'failed', 'cancelled']) {
    const w = createWorld();
    const p = w.paidPlayer('t_p', `pur_${status}`, { status });
    const r = await w.claim(p.session, p.purchaseId);
    assert.equal(r.status, 403, status);
    assert.equal(r.body.error, 'purchase_not_verified');
    assert.equal(w.rows().length, 0, 'nothing stored: attackers cannot grow the table');
    assert.equal(w.allEvents().length, 0);
    assert.deepEqual(await owned(w, p.session), []);
  }
  const w = createWorld();
  const none = await w.claim(w.vatar.session('t_p'), 'does_not_exist');
  assert.equal(none.status, 403);
  assert.equal(w.rows().length, 0);
});

test('the client saying "paid" changes nothing: no Vatar purchase means no ownership', async () => {
  const w = createWorld();
  const session = w.vatar.session('t_liar');
  const r = await w.claim(session, 'pur_invented_by_the_client');
  assert.equal(r.status, 403);
  assert.deepEqual(await owned(w, session), []);
});

test("someone else's purchase is refused and nothing is stored (and a refunded one is not revealed)", async () => {
  const w = createWorld();
  const victim = w.paidPlayer('t_victim', 'pur_victim');
  const thief = w.vatar.session('t_thief');
  const r = await w.claim(thief, victim.purchaseId);
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'purchase_not_verified');
  assert.equal(w.rows().length, 0);
  w.vatar.setStatus(victim.purchaseId, 'refunded');
  const r2 = await w.claim(thief, victim.purchaseId);
  assert.equal(r2.status, 403, 'still the same answer: no hint that it was refunded');
  assert.deepEqual(await owned(w, thief), []);

  // and once it IS the victim's record, the thief still cannot reach it
  const w2 = createWorld();
  const v2 = w2.paidPlayer('t_victim', 'pur_victim');
  await w2.claim(v2.session, v2.purchaseId);
  const r3 = await w2.claim(w2.vatar.session('t_thief'), v2.purchaseId);
  assert.equal(r3.status, 403);
});

test('wrong product, wrong amount and wrong currency are refused and not stored', async () => {
  const cases = [
    ['other product', { productId: 'something_else' }, 'wrong_product'],
    ['cheaper', { amount: 99 }, 'amount_mismatch'],
    ['dearer', { amount: 1000 }, 'amount_mismatch'],
    ['zero', { amount: 0 }, 'amount_mismatch'],
    ['other currency', { currency: 'USD' }, 'amount_mismatch'],
  ];
  for (const [label, over, code] of cases) {
    const w = createWorld();
    const p = w.paidPlayer('t_p', 'pur_x', over);
    const r = await w.claim(p.session, p.purchaseId);
    assert.equal(r.status, 422, label);
    assert.equal(r.body.error, code, label);
    assert.equal(w.rows().length, 0, label);
    assert.deepEqual(await owned(w, p.session), [], label);
  }
});

test("a purchase Vatar reports in a different mode than this deployment is refused (even if Vatar misbehaved)", async () => {
  const w = createWorld({ mode: 'test' });
  const p = w.paidPlayer('t_p', 'pur_live_one', { purchaseMode: 'live' });
  // the real Vatar would answer 403 wrong_mode; both that and a stray mode field must end as "not verified"
  const r = await w.claim(p.session, p.purchaseId);
  assert.equal(r.status, 403);
  assert.equal(w.rows().length, 0);
});

test('an expired, forged or other-mode session is refused before any purchase is read', async () => {
  const w = createWorld();
  w.vatar.purchase({ id: 'pur_1', playerId: 't_p' });
  const expired = await w.claim(w.vatar.session('t_p', { expired: true }), 'pur_1');
  assert.equal(expired.status, 401);
  assert.equal(expired.body.error, 'session_expired');
  const forged = await w.claim('vtr1.not-a-real-token', 'pur_1');
  assert.equal(forged.status, 401);
  assert.equal(forged.body.error, 'session_invalid');
  const live = await w.claim(w.vatar.session('p_live', { sessionMode: 'live' }), 'pur_1');
  assert.equal(live.status, 403);
  assert.equal(live.body.error, 'wrong_mode');
  assert.equal(w.vatar.count('GET', /purchases/), 0);
  assert.equal(w.rows().length, 0);
});

test('Vatar being down or rate limiting us fails closed and retryable, with nothing stored', async () => {
  const w = createWorld();
  const p = w.paidPlayer();
  w.vatar.switches.down = true;
  assert.equal((await w.claim(p.session, p.purchaseId)).status, 503);
  w.vatar.switches.down = false;
  w.vatar.switches.rateLimited = true;
  const limited = await w.claim(p.session, p.purchaseId);
  assert.equal(limited.status, 503);
  assert.equal(limited.headers.get('Retry-After'), '7', "Vatar's own Retry-After is passed on");
  w.vatar.switches.rateLimited = false;
  w.vatar.switches.unreadable = true;
  assert.equal((await w.claim(p.session, p.purchaseId)).status, 503);
  assert.equal(w.rows().length, 0);
  w.vatar.switches.unreadable = false;
  assert.equal((await w.claim(p.session, p.purchaseId)).status, 200, 'and it works once Vatar is back');
});

test('a wrong or rotated secret (Vatar says bad_secret) is reported as misconfigured, not as a player error', async () => {
  const w = createWorld();
  const p = w.paidPlayer();
  w.env.VATAR_SECRET = 'vtr_test_a_different_secret';
  const r = await w.claim(p.session, p.purchaseId);
  assert.equal(r.status, 503);
  assert.equal(r.body.error, 'misconfigured');
  assert.equal(w.rows().length, 0);
});

/* ------------------------------------------------------------ one-off rules */

test('a second paid purchase of an owned one-off is NOT granted and NOT marked delivered: held for manual review', async () => {
  const w = createWorld();
  const a = w.paidPlayer('t_p', 'pur_A');
  await w.claim(a.session, a.purchaseId);
  const b = { purchaseId: w.vatar.purchase({ id: 'pur_B', playerId: 't_p' }), session: w.vatar.session('t_p') };
  w.vatar.resetCalls();

  const r = await w.claim(b.session, b.purchaseId);
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'manual_review');
  const row = w.row('pur_B');
  assert.equal(row.state, 'review');
  assert.equal(row.review_reason, 'duplicate_paid');
  assert.equal(row.delivered_at, null);
  assert.equal(w.vatar.status('pur_B'), 'paid', 'never delivered at Vatar');
  assert.equal(w.vatar.count('POST', /deliver$/), 0);
  assert.deepEqual(w.events('pur_B'), ['review']);
  assert.deepEqual(await owned(w, b.session), [PRODUCT], 'ownership still rests on purchase A alone');
  assert.equal(w.rows().filter((x) => x.state === 'granted').length, 1);

  w.vatar.resetCalls();
  const again = await w.claim(w.vatar.session('t_p'), 'pur_B'); // purchases() lists it on every start
  assert.equal(again.status, 409);
  assert.equal(w.vatar.count('POST', /deliver$/), 0);
  assert.equal(w.vatar.count('GET', /purchases/), 0, 'a held purchase costs no further Vatar reads');
  assert.deepEqual(w.events('pur_B'), ['review']);
});

test('two different purchases of a one-off claimed at the same moment: exactly one grant, the other held', async () => {
  for (let round = 0; round < 10; round += 1) {
    const w = createWorld();
    w.vatar.purchase({ id: 'pur_A', playerId: 't_p' });
    w.vatar.purchase({ id: 'pur_B', playerId: 't_p' });
    const results = await Promise.all([w.claim(w.vatar.session('t_p'), 'pur_A'), w.claim(w.vatar.session('t_p'), 'pur_B'), w.claim(w.vatar.session('t_p'), 'pur_A'), w.claim(w.vatar.session('t_p'), 'pur_B')]);
    const granted = w.rows().filter((r) => r.state === 'granted');
    const review = w.rows().filter((r) => r.state === 'review');
    assert.equal(granted.length, 1, `round ${round}`);
    assert.equal(review.length, 1, `round ${round}`);
    assert.equal(results.filter((r) => r.status === 200).length >= 1, true);
    assert.equal(w.vatar.status(review[0].purchase_id), 'paid', 'the held one is never delivered');
    assert.equal(w.vatar.status(granted[0].purchase_id), 'delivered');
  }
});

test('a different player buying the same product is unaffected (one-off is per player)', async () => {
  const w = createWorld();
  const a = w.paidPlayer('t_one', 'pur_1');
  const b = w.paidPlayer('t_two', 'pur_2');
  assert.equal((await w.claim(a.session, a.purchaseId)).status, 200);
  assert.equal((await w.claim(b.session, b.purchaseId)).status, 200);
  assert.equal(w.rows().filter((r) => r.state === 'granted').length, 2);
});

/* ------------------------------------------------------------ atomicity */

test('the purchase and its audit event are written atomically: if the event cannot be written, no purchase is left behind', async () => {
  const w = createWorld();
  const p = w.paidPlayer();
  w.db.failStatementsContaining('INSERT OR IGNORE INTO purchase_events');
  const r = await w.claim(p.session, p.purchaseId);
  assert.equal(r.status, 500);
  assert.equal(r.body.error, 'internal');
  assert.equal(w.rows().length, 0, 'the grant rolled back with the event');
  assert.deepEqual(await owned(w, p.session), []);
  assert.equal(w.vatar.status(p.purchaseId), 'paid', 'and nothing was delivered');

  w.db.clearFailure();
  assert.equal((await w.claim(p.session, p.purchaseId)).status, 200, 'safe to retry');
  assert.deepEqual(w.events(p.purchaseId), ['granted', 'delivered']);
});

test('a database failure on the delivered mark never loses the grant (Vatar already has it; repeating is safe)', async () => {
  const w = createWorld();
  const p = w.paidPlayer();
  const realBatch = w.db.batch;
  w.db.batch = async (statements) => {
    if (statements.some((s) => /UPDATE purchases SET delivered_at/.test(s.sql))) throw new Error('boom');
    return realBatch(statements);
  };
  const r = await w.claim(p.session, p.purchaseId);
  assert.equal(r.status, 200);
  assert.equal(r.body.owned, true);
  assert.equal(w.row(p.purchaseId).state, 'granted');
  assert.equal(w.row(p.purchaseId).delivered_at, null);
  w.db.batch = realBatch;
  const retry = await w.claim(w.vatar.session(p.playerId), p.purchaseId);
  assert.equal(retry.body.delivered, true);
  assert.ok(w.row(p.purchaseId).delivered_at);
});
