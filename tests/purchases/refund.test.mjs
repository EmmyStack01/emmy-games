// Refund detection and revocation. Ownership is revoked ONLY on an explicit refund from Vatar, it is
// idempotent, and a revoked purchase never silently comes back.
// How Vatar reports a refund of an already-delivered purchase is NOT documented; both documented forms are
// simulated: GET status "refunded", and the 409 "refunded" error code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorld, PRODUCT } from './helpers/world.mjs';

const HOUR = 60 * 60 * 1000;

async function ownerWithGrant(over) {
  const w = createWorld(over);
  const p = w.paidPlayer();
  await w.claim(p.session, p.purchaseId);
  w.vatar.resetCalls();
  return { w, p };
}

test('within the hour, the ownership lookup does not call Vatar about the purchase', async () => {
  const { w, p } = await ownerWithGrant();
  w.clock.advance(HOUR - 1000);
  const r = await w.owned(w.vatar.session(p.playerId));
  assert.deepEqual(r.body.owned, [PRODUCT]);
  assert.equal(w.vatar.count('GET', /purchases/), 0);
});

test('after the hour, a still-paid purchase is re-confirmed once and stays owned', async () => {
  const { w, p } = await ownerWithGrant();
  w.clock.advance(HOUR + 1);
  const r = await w.owned(w.vatar.session(p.playerId));
  assert.deepEqual(r.body.owned, [PRODUCT]);
  assert.equal(w.vatar.count('GET', /purchases/), 1);
  assert.equal(w.row(p.purchaseId).last_verified_at, w.clock.now);
  await w.owned(w.vatar.session(p.playerId));
  assert.equal(w.vatar.count('GET', /purchases/), 1, 'and not again until another hour passes');
});

for (const refundAs of ['status', '409']) {
  test(`refund confirmed by Vatar (${refundAs === 'status' ? 'status "refunded"' : '409 refunded'}): ownership is revoked, once, with both audit events`, async () => {
    const { w, p } = await ownerWithGrant();
    w.vatar.switches.refundAs = refundAs;
    w.vatar.setStatus(p.purchaseId, 'refunded');
    w.clock.advance(HOUR + 1);

    const r = await w.owned(w.vatar.session(p.playerId));
    assert.deepEqual(r.body.owned, [], 'the outfit is gone');
    const row = w.row(p.purchaseId);
    assert.equal(row.state, 'revoked');
    assert.equal(row.vatar_status, 'refunded');
    assert.equal(row.revoked_at, w.clock.now);
    assert.deepEqual(w.events(p.purchaseId), ['granted', 'delivered', 'refund_detected', 'revoked']);
  });
}

test('revocation is idempotent: repeating lookups and claims changes nothing and adds no events', async () => {
  const { w, p } = await ownerWithGrant();
  w.vatar.setStatus(p.purchaseId, 'refunded');
  w.clock.advance(HOUR + 1);
  await w.owned(w.vatar.session(p.playerId));
  const snapshot = JSON.stringify([w.rows(), w.allEvents()]);
  w.vatar.resetCalls();
  for (let i = 0; i < 4; i += 1) {
    assert.deepEqual((await w.owned(w.vatar.session(p.playerId))).body.owned, []);
    const claim = await w.claim(w.vatar.session(p.playerId), p.purchaseId);
    assert.equal(claim.status, 409);
    assert.equal(claim.body.error, 'refunded');
  }
  assert.equal(JSON.stringify([w.rows(), w.allEvents()]), snapshot, 'identical database');
  assert.equal(w.vatar.count('GET', /purchases/), 0, 'a revoked purchase is not re-read');
});

test('concurrent refund detection (many lookups at once) revokes exactly once', async () => {
  const { w, p } = await ownerWithGrant();
  w.vatar.setStatus(p.purchaseId, 'refunded');
  w.clock.advance(HOUR + 1);
  const results = await Promise.all(Array.from({ length: 8 }, () => w.owned(w.vatar.session(p.playerId))));
  assert.ok(results.every((r) => r.status === 200 && r.body.owned.length === 0));
  assert.equal(w.row(p.purchaseId).state, 'revoked');
  assert.deepEqual(w.events(p.purchaseId), ['granted', 'delivered', 'refund_detected', 'revoked']);
});

test('a revoked purchase NEVER silently restores ownership, even if Vatar later says "paid" again', async () => {
  const { w, p } = await ownerWithGrant();
  w.vatar.setStatus(p.purchaseId, 'refunded');
  w.clock.advance(HOUR + 1);
  await w.owned(w.vatar.session(p.playerId));
  w.vatar.setStatus(p.purchaseId, 'paid'); // an odd or malicious Vatar reply
  w.clock.advance(10 * HOUR);
  assert.deepEqual((await w.owned(w.vatar.session(p.playerId))).body.owned, []);
  const claim = await w.claim(w.vatar.session(p.playerId), p.purchaseId);
  assert.equal(claim.status, 409);
  assert.equal(w.row(p.purchaseId).state, 'revoked');
  assert.equal(w.rows().filter((r) => r.state === 'granted').length, 0);
});

test('the database itself cannot be told to grant a revoked purchase by the normal code paths: a re-insert is a no-op', async () => {
  const { w, p } = await ownerWithGrant();
  w.vatar.setStatus(p.purchaseId, 'refunded');
  w.clock.advance(HOUR + 1);
  await w.owned(w.vatar.session(p.playerId));
  w.vatar.setStatus(p.purchaseId, 'paid');
  await Promise.all([w.claim(w.vatar.session(p.playerId), p.purchaseId), w.claim(w.vatar.session(p.playerId), p.purchaseId)]);
  assert.equal(w.row(p.purchaseId).state, 'revoked');
  assert.deepEqual(w.events(p.purchaseId).filter((e) => e === 'granted'), ['granted'], 'one granted event, ever');
});

test('ownership is only revoked after EXPLICIT confirmation: outages, rate limits, 404s and odd replies keep the outfit', async () => {
  for (const [label, arrange] of [
    ['Vatar down', (w) => (w.vatar.switches.down = true)],
    ['rate limited', (w) => (w.vatar.switches.rateLimited = true)],
    ['unreadable reply', (w) => (w.vatar.switches.unreadable = true)],
    ['purchase not found (404)', (w, p) => w.vatar.setStatus(p.purchaseId, 'cancelled')],
  ]) {
    const { w, p } = await ownerWithGrant();
    w.clock.advance(HOUR + 1);
    const session = w.vatar.session(p.playerId); // mint before the outage so we can still identify the player
    // session verify must still work for the lookup itself, so only break the purchase read
    const realFetch = w.deps.fetch;
    arrange(w, p);
    if (label !== 'purchase not found (404)') {
      w.deps.fetch = async (url, init) => (String(url).includes('/session/verify') ? (w.vatar.switches.down = false, w.vatar.switches.rateLimited = false, w.vatar.switches.unreadable = false, realFetch(url, init)) : (arrange(w, p), realFetch(url, init)));
    }
    const r = await w.owned(session);
    assert.equal(r.status, 200, label);
    assert.deepEqual(r.body.owned, [PRODUCT], label);
    assert.equal(w.row(p.purchaseId).state, 'granted', label);
    assert.deepEqual(w.events(p.purchaseId), ['granted', 'delivered'], label);
  }
});

test('a purchase that now belongs to another player or product in Vatar\'s reply is not a refund and changes nothing', async () => {
  const { w, p } = await ownerWithGrant();
  w.vatar.purchase({ id: p.purchaseId, playerId: 't_someone_else', status: 'paid' });
  w.clock.advance(HOUR + 1);
  const r = await w.owned(w.vatar.session(p.playerId));
  assert.deepEqual(r.body.owned, [PRODUCT]);
  assert.equal(w.row(p.purchaseId).state, 'granted');
});

test('a claim of a granted purchase after the hour also notices a refund and answers 409', async () => {
  const { w, p } = await ownerWithGrant();
  w.vatar.setStatus(p.purchaseId, 'refunded');
  w.clock.advance(HOUR + 1);
  const r = await w.claim(w.vatar.session(p.playerId), p.purchaseId);
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'refunded');
  assert.equal(w.row(p.purchaseId).state, 'revoked');
});

test('if Vatar answers "refunded" to the deliver call itself, the fresh grant is revoked and the player is told', async () => {
  const w = createWorld();
  const p = w.paidPlayer();
  const realFetch = w.deps.fetch;
  w.deps.fetch = async (url, init) => {
    if (/deliver$/.test(String(url))) return new Response(JSON.stringify({ error: 'refunded', message: 'x' }), { status: 409, headers: { 'Content-Type': 'application/json' } });
    return realFetch(url, init);
  };
  const r = await w.claim(p.session, p.purchaseId);
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'refunded');
  assert.equal(w.row(p.purchaseId).state, 'revoked');
  assert.deepEqual((await w.owned(w.vatar.session(p.playerId))).body.owned, []);
});

test('a refund seen at the FIRST claim (no record of ours) grants nothing and stores nothing', async () => {
  const w = createWorld();
  const p = w.paidPlayer('t_p', 'pur_r', { status: 'refunded' });
  const r = await w.claim(p.session, p.purchaseId);
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'refunded');
  assert.equal(w.rows().length, 0);
  w.vatar.switches.refundAs = '409';
  const r2 = await w.claim(w.vatar.session('t_p'), 'pur_r');
  assert.equal(r2.status, 403, 'the 409 form carries no owner, so it is just "not verified"');
  assert.equal(w.rows().length, 0);
});

test('repurchase after a refund is held for manual review (not granted, not delivered) until Vatar clarifies the rules', async () => {
  const { w, p } = await ownerWithGrant();
  w.vatar.setStatus(p.purchaseId, 'refunded');
  w.clock.advance(HOUR + 1);
  await w.owned(w.vatar.session(p.playerId));

  w.vatar.purchase({ id: 'pur_again', playerId: p.playerId });
  w.vatar.resetCalls();
  const r = await w.claim(w.vatar.session(p.playerId), 'pur_again');
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'manual_review');
  assert.equal(w.row('pur_again').state, 'review');
  assert.equal(w.row('pur_again').review_reason, 'repurchase_after_refund');
  assert.equal(w.vatar.status('pur_again'), 'paid', 'not marked delivered');
  assert.equal(w.vatar.count('POST', /deliver$/), 0);
  assert.deepEqual((await w.owned(w.vatar.session(p.playerId))).body.owned, []);
});

test('test and live rows never mix: a live record is invisible to a test deployment, and vice versa', async () => {
  const w = createWorld({ mode: 'test' });
  w.db.exec(`INSERT INTO purchases (mode, purchase_id, player_id, product_id, amount, currency, state, vatar_status, delivered_at, created_at, last_verified_at, updated_at)
             VALUES ('live', 'pur_live', 't_p', 'emmy_starter_outfit', 100, 'NGN', 'granted', 'delivered', 1, 1, ${w.clock.now}, 1)`);
  assert.deepEqual((await w.owned(w.vatar.session('t_p'))).body.owned, [], 'a live grant is not a test grant');
  const claim = await w.claim(w.vatar.session('t_p'), 'pur_live');
  assert.notEqual(claim.status, 200);
  assert.equal(w.row('pur_live').mode, 'live');
  assert.equal(w.row('pur_live').state, 'granted', 'and the test deployment leaves the live row alone');
});
