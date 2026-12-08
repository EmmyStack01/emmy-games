// How Vatar's error replies are understood: the Retry-After wait, and what a 401 means.
// Mock-based: Vatar's replies are simulated; this proves how OUR code classifies them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorld, PRODUCT } from './helpers/world.mjs';
import { parseRetryAfter } from '../../functions/_lib/vatar.js';
import { ApiError } from '../../functions/_lib/http.js';

const HOUR = 60 * 60 * 1000;
const reply = (status, body, headers = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

/** Makes the fake Vatar answer one kind of call differently. `match` is tested against "METHOD /path". */
function override(w, match, answer) {
  const real = w.deps.fetch;
  w.deps.fetch = async (url, init = {}) => {
    const key = `${init.method ?? 'GET'} ${new URL(url).pathname.replace('/api/games/v1', '')}`;
    return match.test(key) ? answer() : real(url, init);
  };
}

/* ------------------------------------------------------------------ Retry-After */

test('parseRetryAfter: whole seconds are clamped to 1..60, everything else falls back to 5', () => {
  const valid = [['7', 7], [' 12 ', 12], ['1', 1], ['0', 1], ['60', 60], ['61', 60], ['999999', 60], ['9'.repeat(400), 60]];
  for (const [input, expected] of valid) assert.equal(parseRetryAfter(input), expected, JSON.stringify(input));
  const invalid = [null, undefined, '', '   ', 'abc', '2.5', '-3', '+5', '1e3', '5s', '0x10', 'Wed, 21 Oct 2026 07:28:00 GMT', 7, {}];
  for (const input of invalid) assert.equal(parseRetryAfter(input), 5, JSON.stringify(input));
  assert.equal(parseRetryAfter(null, null), null, 'the fallback can be changed (used for non-429 replies)');
});

test('ApiError never carries a wait outside 1..60 seconds, whatever it is given', () => {
  const wait = (v) => new ApiError(503, 'unavailable', { retryAfter: v }).retryAfter;
  assert.equal(wait(undefined), null);
  assert.equal(wait(NaN), null);
  assert.equal(wait(Infinity), null);
  assert.equal(wait('7'), null, 'only numbers');
  assert.equal(wait(0), 1);
  assert.equal(wait(-4), 1);
  assert.equal(wait(7.9), 7);
  assert.equal(wait(30), 30);
  assert.equal(wait(86_400), 60);
  assert.equal(new ApiError(503, 'unavailable').retryAfter, null);
});

for (const [label, path, match] of [
  ['the session check', 'claim', /POST \/session\/verify/],
  ['the purchase read', 'claim', /GET \/purchases\//],
  ['the ownership lookup session check', 'owned', /POST \/session\/verify/],
]) {
  test(`rate limited at ${label}: a missing, invalid or out-of-range Retry-After still gives a usable 1..60 s wait`, async () => {
    const cases = [[undefined, '5'], ['abc', '5'], ['2.5', '5'], ['Wed, 21 Oct 2026 07:28:00 GMT', '5'], ['0', '1'], ['30', '30'], ['999999', '60'], ['  9 ', '9']];
    for (const [header, expected] of cases) {
      const w = createWorld();
      const p = w.paidPlayer();
      override(w, match, () => reply(429, { error: 'rate_limited', message: 'x' }, header === undefined ? {} : { 'Retry-After': header }));
      const r = path === 'claim' ? await w.claim(p.session, p.purchaseId) : await w.owned(p.session);
      assert.equal(r.status, 503, `${label} ${header}`);
      assert.equal(r.body.error, 'unavailable');
      assert.equal(r.headers.get('Retry-After'), expected, `${label}: Retry-After ${JSON.stringify(header)}`);
      assert.equal(w.rows().length, 0);
    }
  });
}

test('a 5xx from Vatar passes on its Retry-After only when it is valid, and never invents one', async () => {
  for (const [header, expected] of [[undefined, null], ['abc', null], ['20', '20'], ['5000', '60']]) {
    const w = createWorld();
    const p = w.paidPlayer();
    override(w, /POST \/session\/verify/, () => reply(503, { error: 'down', message: 'x' }, header === undefined ? {} : { 'Retry-After': header }));
    const r = await w.claim(p.session, p.purchaseId);
    assert.equal(r.status, 503);
    assert.equal(r.headers.get('Retry-After'), expected, `header ${JSON.stringify(header)}`);
  }
});

/* ------------------------------------------------------------------ what a 401 means */

test('session check: ONLY bad_secret means misconfiguration; other 401s are session problems', async () => {
  const cases = [
    ['bad_secret', 503, 'misconfigured'],
    ['expired', 401, 'session_expired'],
    ['invalid_token', 401, 'session_invalid'],
    ['something_new', 401, 'session_invalid'],
    [undefined, 401, 'session_invalid'], // a 401 with no error code at all
  ];
  for (const [code, status, error] of cases) {
    const w = createWorld();
    const p = w.paidPlayer();
    override(w, /POST \/session\/verify/, () => reply(401, code === undefined ? {} : { error: code, message: 'x' }));
    const r = await w.claim(p.session, p.purchaseId);
    assert.equal(r.status, status, String(code));
    assert.equal(r.body.error, error, String(code));
    assert.equal(w.rows().length, 0);
    const o = await w.owned(p.session);
    assert.equal(o.body.error, error, `ownership lookup: ${code}`);
  }
});

test('session check: a 401 that is not even JSON (a gateway page) is an invalid session, not a server fault', async () => {
  const w = createWorld();
  const p = w.paidPlayer();
  override(w, /POST \/session\/verify/, () => new Response('<html>Unauthorized</html>', { status: 401, headers: { 'Content-Type': 'text/html' } }));
  const r = await w.claim(p.session, p.purchaseId);
  assert.equal(r.status, 401);
  assert.equal(r.body.error, 'session_invalid');
});

test('session check: bad_secret on any status other than 401 is not treated as our secret being wrong', async () => {
  const w = createWorld();
  const p = w.paidPlayer();
  override(w, /POST \/session\/verify/, () => reply(403, { error: 'bad_secret', message: 'x' }));
  const r = await w.claim(p.session, p.purchaseId);
  assert.notEqual(r.body.error, 'misconfigured');
});

test('purchase read: bad_secret is misconfigured; any other 401 is "unavailable" and decides nothing about the purchase', async () => {
  for (const [label, answer, status, error] of [
    ['bad_secret', () => reply(401, { error: 'bad_secret', message: 'x' }), 503, 'misconfigured'],
    ['unknown 401 code', () => reply(401, { error: 'who_knows', message: 'x' }), 503, 'unavailable'],
    ['401 without a body', () => new Response('', { status: 401 }), 503, 'unavailable'],
  ]) {
    const w = createWorld();
    const p = w.paidPlayer();
    const real = w.deps.fetch;
    override(w, /GET \/purchases\//, answer);
    const r = await w.claim(p.session, p.purchaseId);
    assert.equal(r.status, status, label);
    assert.equal(r.body.error, error, label);
    assert.equal(w.rows().length, 0, `${label}: nothing stored`);
    assert.deepEqual((await w.owned(w.vatar.session(p.playerId))).body.owned, [], label);
    // and it is recoverable: once Vatar answers properly, the same purchase is granted
    w.deps.fetch = real;
    assert.equal((await w.claim(w.vatar.session(p.playerId), p.purchaseId)).status, 200, `${label}: recovers`);
  }
});

test('re-checking a granted purchase: a 401 of any kind keeps the outfit and revokes nothing', async () => {
  for (const code of ['bad_secret', 'who_knows']) {
    const w = createWorld();
    const p = w.paidPlayer();
    await w.claim(p.session, p.purchaseId);
    w.clock.advance(HOUR + 1);
    const real = w.deps.fetch;
    override(w, /GET \/purchases\//, () => reply(401, { error: code, message: 'x' }));
    const r = await w.owned(w.vatar.session(p.playerId));
    assert.deepEqual(r.body.owned, [PRODUCT], code);
    assert.equal(w.row(p.purchaseId).state, 'granted', code);
    assert.deepEqual(w.events(p.purchaseId), ['granted', 'delivered'], code);
    w.deps.fetch = real;
  }
});

test('delivering: a 401 or 429 is just a failed delivery. Ownership stays and the next claim retries', async () => {
  for (const [label, answer] of [['401', () => reply(401, { error: 'bad_secret', message: 'x' })], ['429 no header', () => reply(429, { error: 'rate_limited', message: 'x' })]]) {
    const w = createWorld();
    const p = w.paidPlayer();
    const real = w.deps.fetch;
    override(w, /POST \/purchases\/.*\/deliver/, answer);
    const first = await w.claim(p.session, p.purchaseId);
    assert.equal(first.status, 200, label);
    assert.equal(first.body.owned, true);
    assert.equal(first.body.delivered, false);
    assert.equal(w.row(p.purchaseId).state, 'granted');
    w.deps.fetch = real;
    const retry = await w.claim(w.vatar.session(p.playerId), p.purchaseId);
    assert.equal(retry.body.delivered, true, label);
  }
});
