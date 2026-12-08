// The one central server-side configuration for purchases. Change prices, products and policy HERE
// and nowhere else; the endpoints and the verification logic read only this file.

export const VATAR_API_BASE = 'https://lagoslife.app/api/games/v1';

// Product catalogue. Vatar holds the real price; the server enforces that what Vatar says was paid
// is EXACTLY what we expect before it grants anything (amount is in naira, per the Vatar docs).
export const PRODUCTS = Object.freeze({
  emmy_starter_outfit: Object.freeze({
    name: 'Emmy Starter Outfit',
    amount: 100,
    currency: 'NGN',
    oneOff: true, // non-consumable: at most one active grant per player
  }),
});

// A granted purchase is re-read from Vatar when it was last verified longer ago than this (1 hour).
export const REFUND_RECHECK_TTL_MS = 60 * 60 * 1000;

// Vatar has not documented what a repurchase after a refund does. Until Vatar clarifies it (and
// before any live release), a paid purchase of a product the player already had refunded is held
// for manual review, not granted and not marked delivered. Flip to true only after that is settled.
export const ALLOW_REPURCHASE_AFTER_REFUND = false;

// Request limits (basic abuse protection).
export const MAX_BODY_BYTES = 8 * 1024; // Vatar's own message cap is 8 KB too
export const MAX_SESSION_LENGTH = 4096; // the token format is not specified by Vatar, so this is only a ceiling
export const PURCHASE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/; // the id format is not specified by Vatar
export const VATAR_TIMEOUT_MS = 8000;

// The secret's own prefix says which mode it is (documented: vtr_test_… and vtr_live_…).
const SECRET_PREFIXES = Object.freeze([
  ['vtr_test_', 'test'],
  ['vtr_live_', 'live'],
]);

/**
 * Reads this deployment's environment. Returns { ok: true, mode, secret, db } or { ok: false }.
 * Fails closed: anything missing, a non-Vatar secret (a webhook signing secret does not count), or
 * VATAR_EXPECT_MODE disagreeing with the secret's own mode means NO purchase work is done at all.
 *
 *   VATAR_SECRET       encrypted Pages variable (test secret in Preview, live secret in Production)
 *   VATAR_EXPECT_MODE  plain Pages variable, "test" in Preview and "live" in Production
 *   DB                 the D1 binding (a test database in Preview, a live one in Production)
 */
export function readEnvironment(env) {
  const secret = typeof env?.VATAR_SECRET === 'string' ? env.VATAR_SECRET.trim() : '';
  const expect = typeof env?.VATAR_EXPECT_MODE === 'string' ? env.VATAR_EXPECT_MODE.trim() : '';
  const mode = SECRET_PREFIXES.find(([prefix]) => secret.startsWith(prefix))?.[1] ?? null;
  const db = env?.DB;
  const dbOk = db && typeof db.prepare === 'function' && typeof db.batch === 'function';
  if (!secret || !mode || (expect !== 'test' && expect !== 'live') || expect !== mode || !dbOk) {
    return { ok: false, reason: !secret ? 'no_secret' : !mode ? 'bad_secret_kind' : expect !== mode ? 'mode_mismatch' : !dbOk ? 'no_database' : 'bad_expect_mode' };
  }
  return { ok: true, mode, secret, db };
}
