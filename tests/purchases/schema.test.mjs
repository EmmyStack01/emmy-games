// The database itself refuses what the code must never do: this is the last line of defence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1 } from './helpers/d1.mjs';

const insert = (db, over = {}) => {
  const r = { mode: 'test', purchase_id: 'p1', player_id: 'u1', product_id: 'emmy_starter_outfit', amount: 100, currency: 'NGN', state: 'granted', review_reason: null, vatar_status: 'paid', delivered_at: null, created_at: 1, revoked_at: null, last_verified_at: 1, updated_at: 1, ...over };
  db.exec(`INSERT INTO purchases (mode, purchase_id, player_id, product_id, amount, currency, state, review_reason, vatar_status, delivered_at, created_at, revoked_at, last_verified_at, updated_at)
           VALUES (${[r.mode, r.purchase_id, r.player_id, r.product_id].map((v) => `'${v}'`).join(',')}, ${r.amount}, '${r.currency}', '${r.state}', ${r.review_reason ? `'${r.review_reason}'` : 'NULL'}, '${r.vatar_status}', ${r.delivered_at ?? 'NULL'}, ${r.created_at}, ${r.revoked_at ?? 'NULL'}, ${r.last_verified_at}, ${r.updated_at})`);
};

test('the migration applies cleanly to an empty database and creates both tables and the guard index', () => {
  const db = createD1();
  const names = db.rows("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").map((r) => r.name);
  for (const n of ['purchases', 'purchase_events', 'purchases_one_active_grant', 'purchase_events_once']) assert.ok(names.includes(n), n);
});

test('D1 refuses a second active grant of the same product to the same player in the same mode', () => {
  const db = createD1();
  insert(db, { purchase_id: 'a' });
  assert.throws(() => insert(db, { purchase_id: 'b' }), /UNIQUE constraint failed/);
});

test('the one-grant rule does not block other players, other modes, or non-granted rows', () => {
  const db = createD1();
  insert(db, { purchase_id: 'a' });
  insert(db, { purchase_id: 'b', player_id: 'u2' });
  insert(db, { purchase_id: 'c', mode: 'live' });
  insert(db, { purchase_id: 'd', state: 'review', review_reason: 'duplicate_paid' });
  insert(db, { purchase_id: 'e', state: 'revoked', revoked_at: 5, vatar_status: 'refunded' });
  assert.equal(db.rows('SELECT COUNT(*) AS n FROM purchases')[0].n, 5);
});

test('after a revocation the player may hold a new grant only through a NEW purchase id', () => {
  const db = createD1();
  insert(db, { purchase_id: 'a', state: 'revoked', revoked_at: 5, vatar_status: 'refunded' });
  insert(db, { purchase_id: 'b' });
  assert.throws(() => insert(db, { purchase_id: 'a' }), /UNIQUE constraint failed/, 'the same purchase id cannot be inserted twice');
});

test('the same purchase id cannot exist twice in a mode, but may in the other mode', () => {
  const db = createD1();
  insert(db, { purchase_id: 'x' });
  assert.throws(() => insert(db, { purchase_id: 'x', player_id: 'u9' }), /UNIQUE constraint failed/);
  insert(db, { purchase_id: 'x', mode: 'live' });
});

test('CHECK constraints reject bad modes, states, statuses, amounts, and incomplete review/revoked rows', () => {
  const db = createD1();
  assert.throws(() => insert(db, { mode: 'staging' }), /CHECK constraint failed/);
  assert.throws(() => insert(db, { purchase_id: 'a', state: 'owned' }), /CHECK constraint failed/);
  assert.throws(() => insert(db, { purchase_id: 'b', vatar_status: 'pending' }), /CHECK constraint failed/);
  assert.throws(() => insert(db, { purchase_id: 'c', amount: -1 }), /CHECK constraint failed/);
  assert.throws(() => insert(db, { purchase_id: 'd', state: 'review' }), /CHECK constraint failed/, 'review needs a reason');
  assert.throws(() => insert(db, { purchase_id: 'e', state: 'revoked' }), /CHECK constraint failed/, 'revoked needs a time');
  assert.throws(() => insert(db, { purchase_id: 'f', state: 'review', review_reason: 'because' }), /CHECK constraint failed/);
});

test('audit events: each kind at most once per purchase and mode; unknown kinds are rejected', () => {
  const db = createD1();
  db.exec("INSERT INTO purchase_events (mode, purchase_id, event, at) VALUES ('test', 'a', 'granted', 1)");
  assert.throws(() => db.exec("INSERT INTO purchase_events (mode, purchase_id, event, at) VALUES ('test', 'a', 'granted', 2)"), /UNIQUE constraint failed/);
  db.exec("INSERT INTO purchase_events (mode, purchase_id, event, at) VALUES ('live', 'a', 'granted', 2)");
  assert.throws(() => db.exec("INSERT INTO purchase_events (mode, purchase_id, event, at) VALUES ('test', 'a', 'gifted', 2)"), /CHECK constraint failed/);
});

test('a batch is all-or-nothing in the stand-in (the real-D1 check repeats this against Wrangler)', async () => {
  const db = createD1();
  const ok = db.prepare("INSERT INTO purchase_events (mode, purchase_id, event, at) VALUES ('test', 'z', 'granted', 1)");
  const bad = db.prepare("INSERT INTO purchase_events (mode, purchase_id, event, at) VALUES ('test', 'z', 'nonsense', 1)");
  await assert.rejects(db.batch([ok, bad]));
  assert.equal(db.rows('SELECT COUNT(*) AS n FROM purchase_events')[0].n, 0);
});
