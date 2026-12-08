// Request validation, safe responses, misconfiguration, log hygiene and the route files themselves.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createWorld, ORIGIN, PRODUCT } from './helpers/world.mjs';
import { LIVE_SECRET, TEST_SECRET } from './helpers/fakeVatar.mjs';
import { handleClaim, handleOwned } from '../../functions/_lib/handlers.js';
import { onRequest as claimRoute } from '../../functions/api/purchases/claim.js';
import { onRequest as ownedRoute } from '../../functions/api/purchases/owned.js';

const send = async (w, handler, path, body, options) => {
  const res = await handler(w.request(path, body, options), w.env, w.deps);
  return { status: res.status, body: await res.json(), headers: res.headers };
};
const claimReq = (w, body, options) => send(w, handleClaim, '/api/purchases/claim', body, options);

test('only POST is accepted (GET, PUT, DELETE, OPTIONS all get 405 with Allow: POST)', async () => {
  const w = createWorld();
  for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
    const r = await claimReq(w, {}, { method });
    assert.equal(r.status, 405, method);
    assert.equal(r.headers.get('Allow'), 'POST');
  }
  const options = await handleOwned(new Request(ORIGIN + '/api/purchases/owned', { method: 'OPTIONS' }), w.env, w.deps);
  assert.equal(options.status, 405);
  assert.equal(w.vatar.calls.length, 0);
});

test('bad requests are refused before any Vatar call: content type, origin, size, JSON, fields', async () => {
  const w = createWorld();
  const ok = { session: 'vtr1.abc', purchaseId: 'pur_1' };
  const cases = [
    ['wrong content type', ok, { headers: { 'Content-Type': 'text/plain' } }, 415],
    ['other origin', ok, { headers: { Origin: 'https://evil.example' } }, 403],
    ['null origin', ok, { headers: { Origin: 'null' } }, 403],
    ['declared too large', ok, { headers: { 'Content-Length': '9000' } }, 413],
    ['streamed too large', { ...ok, junk: 'x'.repeat(9000) }, {}, 413],
    ['not JSON', null, { raw: '{nope' }, 400],
    ['JSON array', null, { raw: '[]' }, 400],
    ['JSON null', null, { raw: 'null' }, 400],
    ['missing session', { purchaseId: 'pur_1' }, {}, 400],
    ['session not a string', { session: 5, purchaseId: 'pur_1' }, {}, 400],
    ['session with spaces', { session: 'a b', purchaseId: 'pur_1' }, {}, 400],
    ['empty session', { session: '', purchaseId: 'pur_1' }, {}, 400],
    ['huge session', { session: 'a'.repeat(5000), purchaseId: 'pur_1' }, {}, 400],
    ['missing purchaseId', { session: 'vtr1.abc' }, {}, 400],
    ['purchaseId with a slash', { session: 'vtr1.abc', purchaseId: '../deliver' }, {}, 400],
    ['purchaseId too long', { session: 'vtr1.abc', purchaseId: 'a'.repeat(65) }, {}, 400],
    ['purchaseId not a string', { session: 'vtr1.abc', purchaseId: ['x'] }, {}, 400],
  ];
  for (const [label, body, options, status] of cases) {
    const r = await claimReq(w, body, options);
    assert.equal(r.status, status, label);
    assert.equal(r.body.ok, false, label);
  }
  assert.equal(w.vatar.calls.length, 0, 'none of them cost a Vatar call');
  assert.equal(w.rows().length, 0);
});

test('a same-origin request, and one with no Origin header at all, are accepted', async () => {
  const w = createWorld();
  const p = w.paidPlayer();
  assert.equal((await claimReq(w, { session: p.session, purchaseId: p.purchaseId })).status, 200);
  const w2 = createWorld();
  const p2 = w2.paidPlayer();
  const noOrigin = new Request(ORIGIN + '/api/purchases/claim', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session: p2.session, purchaseId: p2.purchaseId }) });
  assert.equal((await handleClaim(noOrigin, w2.env, w2.deps)).status, 200);
});

test('the player is taken ONLY from the verified session: a playerId in the request is ignored', async () => {
  const w = createWorld();
  const victim = w.paidPlayer('t_victim', 'pur_victim');
  const attacker = w.vatar.session('t_attacker');
  const r = await send(w, handleClaim, '/api/purchases/claim', { session: attacker, purchaseId: victim.purchaseId, playerId: 't_victim', player: 't_victim' });
  assert.equal(r.status, 403);
  const o = await send(w, handleOwned, '/api/purchases/owned', { session: attacker, playerId: 't_victim' });
  assert.deepEqual(o.body.owned, []);
});

test('every response is no-store JSON and carries only the documented fields (no secret, token, player id or amount)', async () => {
  const w = createWorld();
  const p = w.paidPlayer();
  const ok = await claimReq(w, { session: p.session, purchaseId: p.purchaseId });
  const owned = await send(w, handleOwned, '/api/purchases/owned', { session: p.session });
  const bad = await claimReq(w, { session: 'vtr1.bad', purchaseId: 'x' });
  for (const r of [ok, owned, bad]) {
    assert.equal(r.headers.get('Cache-Control'), 'no-store');
    assert.equal(r.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.match(r.headers.get('Content-Type'), /^application\/json/);
    const text = JSON.stringify(r.body);
    for (const secret of [TEST_SECRET, p.session, p.playerId, '100', 'NGN']) assert.ok(!text.includes(secret), `leaked ${secret}`);
  }
  assert.deepEqual(Object.keys(ok.body).sort(), ['alreadyClaimed', 'delivered', 'ok', 'owned', 'productId']);
  assert.deepEqual(Object.keys(owned.body).sort(), ['ok', 'owned']);
  assert.deepEqual(Object.keys(bad.body).sort(), ['error', 'ok']);
});

test('misconfiguration fails closed: no secret, a webhook secret, a mismatched mode, no database: 503 and zero work', async () => {
  const broken = [
    ['no secret', { VATAR_SECRET: undefined }],
    ['empty secret', { VATAR_SECRET: '  ' }],
    ['a webhook signing secret', { VATAR_SECRET: 'vtr_whsec_test_unit_test_only' }],
    ['an unrelated secret', { VATAR_SECRET: 'sk_live_whatever' }],
    ['no expected mode', { VATAR_EXPECT_MODE: undefined }],
    ['an unknown expected mode', { VATAR_EXPECT_MODE: 'staging' }],
    ['test secret but live expected', { VATAR_EXPECT_MODE: 'live' }],
    ['live secret but test expected', { VATAR_SECRET: LIVE_SECRET }],
    ['no database', { DB: undefined }],
  ];
  for (const [label, change] of broken) {
    const w = createWorld();
    const p = w.paidPlayer();
    Object.assign(w.env, change);
    for (const handler of [[handleClaim, '/api/purchases/claim', { session: p.session, purchaseId: p.purchaseId }], [handleOwned, '/api/purchases/owned', { session: p.session }]]) {
      const r = await send(w, handler[0], handler[1], handler[2]);
      assert.equal(r.status, 503, label);
      assert.equal(r.body.error, 'misconfigured', label);
    }
    assert.equal(w.vatar.calls.length, 0, `${label}: Vatar was never called`);
    assert.equal(w.rows().length, 0, label);
  }
});

test('mode separation: a live deployment with its own secret and database works, and ignores test data entirely', async () => {
  const live = createWorld({ mode: 'live' });
  const p = live.paidPlayer('p_real', 'pur_live_1');
  const r = await claimReq(live, { session: p.session, purchaseId: p.purchaseId });
  assert.equal(r.status, 200);
  assert.equal(live.row('pur_live_1').mode, 'live');
  const test = createWorld({ mode: 'test' });
  assert.deepEqual((await send(test, handleOwned, '/api/purchases/owned', { session: test.vatar.session('p_real') })).body.owned, []);
});

test('logs never contain the secret, a session token, a player id, an amount, or Vatar message text', async () => {
  const w = createWorld();
  const p = w.paidPlayer('t_player1', 'pur_X1');
  w.vatar.purchase({ id: 'pur_B', playerId: p.playerId });
  await w.claim(p.session, p.purchaseId);
  await w.claim(w.vatar.session(p.playerId), 'pur_B'); // review
  await w.claim('vtr1.forged-DO-NOT-LOG', p.purchaseId);
  w.vatar.setStatus(p.purchaseId, 'refunded');
  w.clock.advance(2 * 60 * 60 * 1000);
  await w.owned(w.vatar.session(p.playerId));
  w.vatar.switches.down = true;
  await w.claim(w.vatar.session(p.playerId), 'pur_C').catch(() => {});
  w.db.failStatementsContaining('INSERT OR IGNORE INTO purchase_events');
  w.vatar.switches.down = false;
  w.vatar.purchase({ id: 'pur_D', playerId: 't_other' });
  await w.claim(w.vatar.session('t_other'), 'pur_D'); // unexpected error path
  assert.ok(w.logs.length > 0, 'events are logged');
  const text = w.logs.join('\n');
  for (const secret of [TEST_SECRET, 'DO-NOT-LOG', p.playerId, 't_other', 'Bearer', '"amount"', 'NGN']) assert.ok(!text.includes(secret), `log leaked ${secret}`);
  for (const line of w.logs) assert.doesNotThrow(() => JSON.parse(line), 'one JSON object per line');
});

test('the route files wire the handlers to the real fetch, clock and console (end to end through onRequest)', async (t) => {
  const w = createWorld();
  const p = w.paidPlayer();
  t.mock.method(globalThis, 'fetch', (url, init) => w.vatar.fetch(url, init));
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  const claim = await claimRoute({ request: w.request('/api/purchases/claim', { session: p.session, purchaseId: p.purchaseId }), env: w.env });
  assert.equal(claim.status, 200);
  const owned = await ownedRoute({ request: w.request('/api/purchases/owned', { session: w.vatar.session(p.playerId) }), env: w.env });
  assert.deepEqual((await owned.json()).owned, [PRODUCT]);
  const get = await ownedRoute({ request: w.request('/api/purchases/owned', null, { method: 'GET' }), env: w.env });
  assert.equal(get.status, 405);
  assert.ok(lines.length > 0);
  mock.restoreAll();
});
