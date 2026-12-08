// Unexpected failures are logged by KIND only. The error text, stack, request body, session token and
// secret can never reach the log, and the client still gets the plain 500 "internal".
import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1 } from './helpers/d1.mjs';
import { createWorld } from './helpers/world.mjs';
import { TEST_SECRET } from './helpers/fakeVatar.mjs';
import { classifyError, logEvent } from '../../functions/_lib/http.js';

const CATEGORIES = new Set(['migration_missing', 'unique_violation', 'constraint_violation', 'database', 'timeout', 'type_error', 'unknown']);
const ALLOWED_KEYS = new Set(['event', 'code', 'errorClass', 'category']);

test('classifyError chooses a category from a fixed list and never returns any of the error text', () => {
  const cases = [
    [new Error('D1_ERROR: no such table: purchases: SQLITE_ERROR'), 'Error', 'migration_missing'],
    [new Error('D1_ERROR: no such column: foo'), 'Error', 'migration_missing'],
    [new Error('D1_ERROR: UNIQUE constraint failed: purchases.mode: SQLITE_CONSTRAINT'), 'Error', 'unique_violation'],
    [new Error('CHECK constraint failed: state'), 'Error', 'constraint_violation'],
    [new Error('NOT NULL constraint failed: purchases.player_id'), 'Error', 'constraint_violation'],
    [new Error('D1_ERROR: something else'), 'Error', 'database'],
    [new Error('SQLITE_BUSY'), 'Error', 'database'],
    [new DOMException('slow', 'TimeoutError'), 'TimeoutError', 'timeout'],
    [new DOMException('stop', 'AbortError'), 'AbortError', 'timeout'],
    [new TypeError('x is not a function'), 'TypeError', 'type_error'],
    [new RangeError('bad'), 'RangeError', 'unknown'],
    [Object.assign(new Error('x'), { cause: new Error('D1_ERROR: no such table: t') }), 'Error', 'migration_missing'],
    [Object.assign(new Error('boom'), { name: 'vtr1.SESSION-TOKEN-NAME' }), 'Other', 'unknown'],
    ['a plain string', 'Other', 'unknown'],
    [null, 'Other', 'unknown'],
    [undefined, 'Other', 'unknown'],
    [{ message: 'D1_ERROR: x' }, 'Other', 'database'],
  ];
  for (const [error, errorClass, category] of cases) {
    const result = classifyError(error);
    assert.deepEqual(Object.keys(result).sort(), ['category', 'errorClass']);
    assert.equal(result.errorClass, errorClass, String(error?.message ?? error));
    assert.equal(result.category, category, String(error?.message ?? error));
    assert.ok(CATEGORIES.has(result.category));
  }
});

test('logEvent only writes the whitelisted keys and plain tokens, even for errorClass and category', () => {
  const lines = [];
  logEvent((l) => lines.push(l), 'x', { errorClass: 'TypeError', category: 'database', message: 'secret text', stack: 'at x', body: '{"session":"t"}', session: 'vtr1.t' });
  const parsed = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(parsed).sort(), ['category', 'errorClass', 'event']);
  logEvent((l) => lines.push(l), 'x', { errorClass: 'has spaces and secrets', category: 'vtr1.TOKEN!' });
  assert.deepEqual(JSON.parse(lines[1]), { event: 'x', errorClass: '[redacted]', category: '[redacted]' });
});

/** Runs a claim that is made to fail in `how`, and returns the response plus every log line. */
async function failing(how) {
  const w = createWorld();
  const p = w.paidPlayer('t_player1', 'pur_X1');
  const body = { session: p.session, purchaseId: p.purchaseId };
  how(w, { session: p.session, secret: TEST_SECRET, body: JSON.stringify(body) });
  const r = await w.claim(p.session, p.purchaseId);
  return { w, r, p, text: w.logs.join('\n') };
}
const SENSITIVE = (ctx) => [ctx.session, ctx.secret, 'DO-NOT-LOG', 'Bearer', ctx.body, 'purchaseId', 'pur_X1', 't_player1'];

test('migration not applied (no such table): logged as migration_missing, nothing sensitive, plain 500 to the client', async () => {
  const { r, w, p, text } = await failing((world) => {
    world.env.DB = createD1({ migrate: false });
  });
  assert.equal(r.status, 500);
  assert.deepEqual(r.body, { ok: false, error: 'internal' });
  const line = w.logs.map((l) => JSON.parse(l)).find((l) => l.event === 'unexpected_error');
  assert.deepEqual(line, { event: 'unexpected_error', code: 'internal', errorClass: 'Error', category: 'migration_missing' });
  for (const s of SENSITIVE({ session: p.session, secret: TEST_SECRET, body: JSON.stringify({ session: p.session, purchaseId: p.purchaseId }) })) assert.ok(!text.includes(s), `log leaked ${s}`);
});

test('a database error whose message contains the token, secret and request body logs only its kind', async () => {
  const { r, w, text, p } = await failing((world, ctx) => {
    world.env.DB = {
      prepare() {
        throw new Error(`D1_ERROR: boom ${ctx.session} ${ctx.secret} ${ctx.body} Bearer ${ctx.secret}`);
      },
      batch() {},
    };
  });
  assert.equal(r.status, 500);
  assert.deepEqual(r.body, { ok: false, error: 'internal' });
  assert.ok(!JSON.stringify(r.body).includes('boom'));
  const line = w.logs.map((l) => JSON.parse(l)).find((l) => l.event === 'unexpected_error');
  assert.equal(line.category, 'database');
  for (const l of w.logs) for (const k of Object.keys(JSON.parse(l))) assert.ok(ALLOWED_KEYS.has(k) || ['mode', 'purchaseId', 'status', 'outcome', 'reason'].includes(k), `unexpected log key ${k}`);
  for (const s of SENSITIVE({ session: p.session, secret: TEST_SECRET, body: JSON.stringify({ session: p.session }) })) assert.ok(!text.includes(s), `log leaked ${s}`);
});

test('a TypeError, a timeout and a thrown string each log their class and category only', async () => {
  const cases = [
    [(w, c) => (w.deps.now = () => { throw new TypeError(`bad ${c.session} ${c.secret}`); }), { errorClass: 'TypeError', category: 'type_error' }],
    [(w, c) => (w.deps.now = () => { throw new DOMException(`slow ${c.session}`, 'TimeoutError'); }), { errorClass: 'TimeoutError', category: 'timeout' }],
    [(w, c) => (w.deps.now = () => { throw `raw string ${c.secret} ${c.session}`; }), { errorClass: 'Other', category: 'unknown' }],
  ];
  for (const [how, expected] of cases) {
    const { r, w, text, p } = await failing(how);
    assert.equal(r.status, 500);
    assert.deepEqual(r.body, { ok: false, error: 'internal' });
    const line = w.logs.map((l) => JSON.parse(l)).find((l) => l.event === 'unexpected_error');
    assert.deepEqual(line, { event: 'unexpected_error', code: 'internal', ...expected });
    for (const s of [p.session, TEST_SECRET, 'raw string', 'bad ', 'slow ']) assert.ok(!text.includes(s), `log leaked ${s}`);
  }
});

test('expected refusals (ApiError) are NOT logged as unexpected errors', async () => {
  const w = createWorld();
  await w.claim(w.vatar.session('t_p'), 'no_such_purchase'); // 403
  await w.claim('vtr1.forged', 'x'); // 401
  assert.ok(!w.logs.some((l) => JSON.parse(l).event === 'unexpected_error'));
});
