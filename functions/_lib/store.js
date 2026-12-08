// All D1 access. Every purchase change is ONE atomic db.batch() together with its audit event(s), so
// a purchase and the audit trail can never disagree. Event kinds are unique per purchase (see the
// migration), so INSERT OR IGNORE makes every event idempotent, and each event is written only when
// the purchase really is in the state the event describes.
//
// Only guarded UPDATEs exist: nothing here can move a 'revoked' purchase back to 'granted'.

const EVENT_IF_STATE = `
  INSERT OR IGNORE INTO purchase_events (mode, purchase_id, event, detail, at)
  SELECT ?, ?, ?, ?, ? WHERE EXISTS (
    SELECT 1 FROM purchases WHERE mode = ? AND purchase_id = ? AND `;

const eventWhen = (condition, [mode, id, event, detail, at]) => ({
  sql: EVENT_IF_STATE + condition + ')',
  values: [mode, id, event, detail ?? null, at, mode, id],
});

const stmt = (db, { sql, values }) => db.prepare(sql).bind(...values);

export function isUniqueViolation(error) {
  return /UNIQUE constraint failed/i.test(String(error?.message ?? error));
}

export async function getPurchase(db, mode, purchaseId) {
  return (await db.prepare('SELECT * FROM purchases WHERE mode = ? AND purchase_id = ?').bind(mode, purchaseId).first()) ?? null;
}

export async function listGranted(db, mode, playerId) {
  const { results } = await db
    .prepare("SELECT * FROM purchases WHERE mode = ? AND player_id = ? AND state = 'granted' ORDER BY created_at LIMIT 20")
    .bind(mode, playerId)
    .all();
  return results ?? [];
}

/** What this player already holds for this product: an active grant, and/or a refunded (revoked) one. */
export async function findHoldings(db, mode, playerId, productId) {
  const { results } = await db
    .prepare("SELECT DISTINCT state FROM purchases WHERE mode = ? AND player_id = ? AND product_id = ? AND state IN ('granted', 'revoked')")
    .bind(mode, playerId, productId)
    .all();
  const states = new Set((results ?? []).map((r) => r.state));
  return { granted: states.has('granted'), revoked: states.has('revoked') };
}

/**
 * Records a verified purchase and its audit event atomically. ON CONFLICT DO NOTHING on the primary key
 * means a repeated or concurrent claim of the same purchase changes nothing. A second *active* grant
 * of the same product to the same player is refused by the database itself (partial unique index) and
 * surfaces as a UNIQUE error, which the caller turns into a manual-review record.
 */
export async function insertPurchase(db, row, now) {
  const event = row.state === 'granted' ? 'granted' : 'review';
  const insert = {
    sql: `INSERT INTO purchases
            (mode, purchase_id, player_id, product_id, amount, currency, state, review_reason, vatar_status,
             delivered_at, delivery_attempts, created_at, revoked_at, last_verified_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?, ?)
          ON CONFLICT (mode, purchase_id) DO NOTHING`,
    values: [row.mode, row.purchaseId, row.playerId, row.productId, row.amount, row.currency, row.state, row.reviewReason ?? null, row.vatarStatus, row.deliveredAt ?? null, now, now, now],
  };
  const audit = eventWhen('state = ?', [row.mode, row.purchaseId, event, row.reviewReason, now]);
  audit.values.push(row.state);
  await db.batch([stmt(db, insert), stmt(db, audit)]);
}

/** Vatar confirmed our deliver call. Atomic with the 'delivered' event. Repeating it changes nothing. */
export async function markDelivered(db, mode, purchaseId, now) {
  const update = {
    sql: `UPDATE purchases SET delivered_at = ?, delivery_attempts = delivery_attempts + 1, updated_at = ?
          WHERE mode = ? AND purchase_id = ? AND state = 'granted' AND delivered_at IS NULL`,
    values: [now, now, mode, purchaseId],
  };
  const audit = eventWhen('delivered_at IS NOT NULL', [mode, purchaseId, 'delivered', null, now]);
  await db.batch([stmt(db, update), stmt(db, audit)]);
}

/** A deliver attempt failed. The grant stays; the next claim retries. Counts attempts, logs the first failure. */
export async function markDeliveryFailed(db, mode, purchaseId, now) {
  const update = {
    sql: `UPDATE purchases SET delivery_attempts = delivery_attempts + 1, updated_at = ?
          WHERE mode = ? AND purchase_id = ? AND state = 'granted' AND delivered_at IS NULL`,
    values: [now, mode, purchaseId],
  };
  const audit = eventWhen("state = 'granted' AND delivered_at IS NULL", [mode, purchaseId, 'delivery_failed', null, now]);
  await db.batch([stmt(db, update), stmt(db, audit)]);
}

/**
 * Revokes a granted purchase. Call ONLY after Vatar explicitly confirmed the refund. Idempotent: the
 * guarded UPDATE changes a row at most once, and both events are written only when the purchase is
 * revoked, once each. Returns true if THIS call performed the revocation.
 */
export async function revokePurchase(db, mode, purchaseId, now) {
  const update = {
    sql: `UPDATE purchases SET state = 'revoked', vatar_status = 'refunded', revoked_at = ?, last_verified_at = ?, updated_at = ?
          WHERE mode = ? AND purchase_id = ? AND state = 'granted'`,
    values: [now, now, now, mode, purchaseId],
  };
  const refund = eventWhen("state = 'revoked'", [mode, purchaseId, 'refund_detected', null, now]);
  const revoked = eventWhen("state = 'revoked'", [mode, purchaseId, 'revoked', null, now]);
  const results = await db.batch([stmt(db, update), stmt(db, refund), stmt(db, revoked)]);
  return (results?.[0]?.meta?.changes ?? 0) === 1;
}

/** Vatar re-confirmed a still-valid purchase: remember when (drives the 1-hour re-check). */
export async function touchVerified(db, mode, purchaseId, vatarStatus, now) {
  await db
    .prepare("UPDATE purchases SET last_verified_at = ?, vatar_status = ?, updated_at = ? WHERE mode = ? AND purchase_id = ? AND state = 'granted'")
    .bind(now, vatarStatus, now, mode, purchaseId)
    .run();
}
