// The purchase rules. The game client is never trusted: ownership exists only because Vatar's own
// server API said, for THIS player and THIS product, that the purchase is paid. See docs/PURCHASES.md.

import { ALLOW_REPURCHASE_AFTER_REFUND, PRODUCTS, REFUND_RECHECK_TTL_MS, readEnvironment } from './config.js';
import { ApiError, logEvent } from './http.js';
import { deliverPurchase, readPurchase, verifySession } from './vatar.js';
import { findHoldings, getPurchase, insertPurchase, isUniqueViolation, listGranted, markDeliveryFailed, markDelivered, revokePurchase, touchVerified } from './store.js';

function open(env, deps) {
  const cfg = readEnvironment(env);
  if (!cfg.ok) {
    logEvent(deps.log, 'misconfigured', { reason: cfg.reason });
    throw new ApiError(503, 'misconfigured');
  }
  return { mode: cfg.mode, db: cfg.db, vatar: { fetchImpl: deps.fetch, secret: cfg.secret } };
}

async function whoIsPlaying(c, session) {
  const me = await verifySession(c.vatar, session);
  if (me.mode !== c.mode) throw new ApiError(403, 'wrong_mode'); // a live player on a test deployment, or the reverse
  return me;
}

/**
 * Re-reads a granted purchase from Vatar when it has not been confirmed for REFUND_RECHECK_TTL_MS.
 * Ownership is revoked ONLY on an explicit refund from Vatar (status "refunded" or the documented
 * 409 "refunded" code). An outage, a rate limit, a 404 or an odd reply never changes ownership.
 * Returns the current row (state 'granted' or 'revoked').
 */
async function refreshGranted(c, deps, row) {
  const now = deps.now();
  if (now - row.last_verified_at < REFUND_RECHECK_TTL_MS) return row;

  const r = await readPurchase(c.vatar, row.purchase_id);
  const refunded = r.kind === 'refunded' || (r.kind === 'purchase' && r.purchase.id === row.purchase_id && r.purchase.status === 'refunded');
  if (refunded) {
    const done = await revokePurchase(c.db, c.mode, row.purchase_id, now);
    logEvent(deps.log, done ? 'revoked' : 'revoke_repeat', { mode: c.mode, purchaseId: row.purchase_id });
    return (await getPurchase(c.db, c.mode, row.purchase_id)) ?? row;
  }
  if (r.kind === 'purchase' && r.purchase.id === row.purchase_id && r.purchase.playerId === row.player_id && r.purchase.productId === row.product_id) {
    await touchVerified(c.db, c.mode, row.purchase_id, r.purchase.status, now);
    return { ...row, last_verified_at: now, vatar_status: r.purchase.status };
  }
  logEvent(deps.log, 'recheck_inconclusive', { mode: c.mode, purchaseId: row.purchase_id, outcome: r.kind });
  return row; // keep ownership as it is
}

/** Marks a granted purchase delivered with Vatar. Returns true/false for "delivered"; throws 409 if Vatar says refunded. */
async function deliverStep(c, deps, row) {
  if (row.delivered_at !== null && row.delivered_at !== undefined) return true;
  const now = deps.now();
  const outcome = await deliverPurchase(c.vatar, row.purchase_id);
  if (outcome === 'delivered') {
    try {
      await markDelivered(c.db, c.mode, row.purchase_id, now);
    } catch (_) {
      logEvent(deps.log, 'mark_delivered_failed', { mode: c.mode, purchaseId: row.purchase_id }); // Vatar has it; repeating is safe
    }
    return true;
  }
  if (outcome === 'refunded') {
    await revokePurchase(c.db, c.mode, row.purchase_id, now); // explicit confirmation from Vatar
    logEvent(deps.log, 'revoked', { mode: c.mode, purchaseId: row.purchase_id, reason: 'deliver_refunded' });
    throw new ApiError(409, 'refunded');
  }
  await markDeliveryFailed(c.db, c.mode, row.purchase_id, now);
  logEvent(deps.log, 'delivery_failed', { mode: c.mode, purchaseId: row.purchase_id });
  return false;
}

async function answerFor(c, deps, row, alreadyClaimed) {
  if (row.state === 'review') throw new ApiError(409, 'manual_review'); // paid, but held: not granted, not delivered
  if (row.state === 'revoked') throw new ApiError(409, 'refunded'); // never restored
  const fresh = await refreshGranted(c, deps, row);
  if (fresh.state === 'revoked') throw new ApiError(409, 'refunded');
  const delivered = await deliverStep(c, deps, fresh);
  return { ok: true, productId: fresh.product_id, owned: true, delivered, alreadyClaimed };
}

/** POST /api/purchases/claim */
export async function claimPurchase({ env, session, purchaseId, deps }) {
  const c = open(env, deps);
  const me = await whoIsPlaying(c, session);

  const existing = await getPurchase(c.db, c.mode, purchaseId);
  if (existing) {
    if (existing.player_id !== me.playerId) throw new ApiError(403, 'purchase_not_verified');
    logEvent(deps.log, 'claim_repeat', { mode: c.mode, purchaseId, status: existing.state });
    return answerFor(c, deps, existing, true);
  }

  const read = await readPurchase(c.vatar, purchaseId);
  if (read.kind === 'misconfigured') {
    logEvent(deps.log, 'misconfigured', { reason: 'vatar_rejected_secret' });
    throw new ApiError(503, 'misconfigured');
  }
  if (read.kind === 'unavailable') throw new ApiError(503, 'unavailable', { retryAfter: read.retryAfter ?? undefined });
  // Unpaid, cancelled, failed, unknown, another game's: Vatar answers 404. A refund seen with no record of
  // ours cannot be tied to this player, so it is treated the same way (no grant, nothing revealed).
  if (read.kind === 'not_found' || read.kind === 'refunded') throw new ApiError(403, 'purchase_not_verified');

  const p = read.purchase;
  if (p.id !== purchaseId || p.playerId !== me.playerId || p.mode !== c.mode) throw new ApiError(403, 'purchase_not_verified');
  if (p.status === 'refunded') throw new ApiError(409, 'refunded');

  const product = Object.hasOwn(PRODUCTS, p.productId) ? PRODUCTS[p.productId] : null;
  if (!product) throw new ApiError(422, 'wrong_product');
  if (p.amount !== product.amount || p.currency !== product.currency) {
    logEvent(deps.log, 'amount_mismatch', { mode: c.mode, purchaseId });
    throw new ApiError(422, 'amount_mismatch');
  }

  // Decide whether this verified, paid purchase grants ownership or is held for manual review.
  const holds = await findHoldings(c.db, c.mode, p.playerId, p.productId);
  let state = 'granted';
  let reviewReason = null;
  if (product.oneOff && holds.granted) [state, reviewReason] = ['review', 'duplicate_paid'];
  else if (product.oneOff && holds.revoked && !ALLOW_REPURCHASE_AFTER_REFUND) [state, reviewReason] = ['review', 'repurchase_after_refund'];

  const now = deps.now();
  const record = (s, why) => ({
    mode: c.mode, purchaseId, playerId: p.playerId, productId: p.productId, amount: p.amount, currency: p.currency,
    state: s, reviewReason: why, vatarStatus: p.status, deliveredAt: s === 'granted' && p.status === 'delivered' ? now : null,
  });
  try {
    await insertPurchase(c.db, record(state, reviewReason), now);
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    // Lost a race: another purchase just became this player's active grant. The database refused ours.
    await insertPurchase(c.db, record('review', 'duplicate_paid'), now);
  }

  // Act on what is actually stored: a concurrent claim of this same purchase may have written it first.
  const stored = await getPurchase(c.db, c.mode, purchaseId);
  if (!stored) throw new ApiError(503, 'unavailable');
  logEvent(deps.log, stored.state === 'granted' ? 'granted' : 'held_for_review', { mode: c.mode, purchaseId, reason: stored.review_reason ?? 'none' });
  return answerFor(c, deps, stored, false);
}

/** POST /api/purchases/owned */
export async function lookupOwned({ env, session, deps }) {
  const c = open(env, deps);
  const me = await whoIsPlaying(c, session);
  const owned = new Set();
  for (const row of await listGranted(c.db, c.mode, me.playerId)) {
    const fresh = await refreshGranted(c, deps, row);
    if (fresh.state === 'granted' && Object.hasOwn(PRODUCTS, fresh.product_id)) owned.add(fresh.product_id);
  }
  return { ok: true, owned: [...owned] };
}
