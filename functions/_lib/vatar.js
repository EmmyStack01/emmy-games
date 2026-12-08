// The Vatar server API client. It uses ONLY the endpoints and fields in Vatar's published docs
// (https://lagoslife.app/developers/docs):
//
//   POST /session/verify        body { session }  -> { playerId, name, gameId, exp, mode }
//   GET  /purchases/{id}                          -> { id, productId, playerId, amount, currency,
//                                                      status: "paid"|"delivered"|"refunded", createdAt, mode }
//   POST /purchases/{id}/deliver                  -> { id, status: "delivered", deliveredAt }
//
// Every call carries "Authorization: Bearer <secret>". Errors come back as { error, message }.
// Nothing here logs or returns a secret, a session token or Vatar's own message text.

import { VATAR_API_BASE, VATAR_TIMEOUT_MS } from './config.js';
import { ApiError } from './http.js';

const RETRY_AFTER_DEFAULT_S = 5;
const RETRY_AFTER_MIN_S = 1;
const RETRY_AFTER_MAX_S = 60;

/**
 * Turns a Retry-After header into whole seconds between 1 and 60. Only plain whole-second values are
 * accepted ("7", " 12 ", "0"). A missing header, a date, a decimal, a negative number or any other text is
 * invalid and gives the fallback (5 seconds unless told otherwise). Never returns NaN, 0 or a huge wait.
 */
export function parseRetryAfter(value, fallback = RETRY_AFTER_DEFAULT_S) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!/^\d+$/.test(text)) return fallback;
  return Math.min(RETRY_AFTER_MAX_S, Math.max(RETRY_AFTER_MIN_S, Number(text))); // any length: a huge number is simply 60
}

async function call({ fetchImpl, secret, method, path, body }) {
  let response;
  try {
    response = await fetchImpl(VATAR_API_BASE + path, {
      method,
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(VATAR_TIMEOUT_MS),
    });
  } catch (_) {
    return { http: 0, code: 'network' };
  }
  let data = null;
  try {
    data = await response.json();
  } catch (_) {
    data = null;
  }
  const rawRetryAfter = response.headers?.get?.('Retry-After') ?? null;
  // A rate-limited reply always carries a usable wait (5 s when Vatar sends none or something unreadable).
  // Any other reply carries one only if Vatar sent a valid value.
  const retryAfter = response.status === 429 ? parseRetryAfter(rawRetryAfter) : rawRetryAfter === null ? null : parseRetryAfter(rawRetryAfter, null);
  return { http: response.status, data, code: typeof data?.error === 'string' ? data.error : null, retryAfter };
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Who is playing? Returns { playerId, mode } or throws an ApiError with a client-safe code. */
export async function verifySession(ctx, session) {
  const r = await call({ ...ctx, method: 'POST', path: '/session/verify', body: { session } });
  if (r.http === 200 && isObject(r.data) && typeof r.data.playerId === 'string' && r.data.playerId && (r.data.mode === 'test' || r.data.mode === 'live')) {
    return { playerId: r.data.playerId, mode: r.data.mode };
  }
  throw mapSessionFailure(r);
}

function mapSessionFailure(r) {
  if (r.http === 401) {
    if (r.code === 'bad_secret') return new ApiError(503, 'misconfigured'); // our own secret is wrong or rotated
    if (r.code === 'expired') return new ApiError(401, 'session_expired');
    return new ApiError(401, 'session_invalid'); // invalid_token, and any 401 we do not recognise
  }
  if (r.http === 400) return new ApiError(401, 'session_invalid');
  if (r.http === 403 && r.code === 'wrong_mode') return new ApiError(403, 'wrong_mode');
  if (r.http === 403 && r.code === 'game_off') return new ApiError(503, 'unavailable');
  if (r.http === 403) return new ApiError(403, 'session_invalid'); // wrong_game
  return new ApiError(503, 'unavailable', { retryAfter: r.retryAfter ?? undefined }); // 429, 5xx, network, timeout, unreadable reply
}

/**
 * Reads one purchase. Returns one of:
 *   { kind: 'purchase', purchase }   200 with a well-formed purchase (status may be paid/delivered/refunded)
 *   { kind: 'refunded' }             409 refunded (Vatar's explicit "refunded" error code)
 *   { kind: 'not_found' }            404 (unpaid, unknown, or another game's)
 *   { kind: 'unavailable' }          anything else (outage, rate limit, odd reply): NOT a verdict
 *   { kind: 'misconfigured' }        401 bad_secret: our own secret
 */
export async function readPurchase(ctx, purchaseId) {
  const r = await call({ ...ctx, method: 'GET', path: `/purchases/${encodeURIComponent(purchaseId)}` });
  if (r.http === 200 && isObject(r.data)) {
    const p = r.data;
    const ok =
      typeof p.id === 'string' &&
      typeof p.productId === 'string' &&
      typeof p.playerId === 'string' &&
      Number.isFinite(p.amount) &&
      typeof p.currency === 'string' &&
      (p.status === 'paid' || p.status === 'delivered' || p.status === 'refunded') &&
      (p.mode === 'test' || p.mode === 'live');
    if (ok) return { kind: 'purchase', purchase: { id: p.id, productId: p.productId, playerId: p.playerId, amount: p.amount, currency: p.currency, status: p.status, mode: p.mode } };
    return { kind: 'unavailable' };
  }
  if (r.http === 409 && r.code === 'refunded') return { kind: 'refunded' };
  if (r.http === 404) return { kind: 'not_found' };
  // Another mode's or another game's purchase id is simply "not verified", never a server fault.
  if (r.http === 403 && (r.code === 'wrong_mode' || r.code === 'wrong_game')) return { kind: 'not_found' };
  // Only Vatar's explicit bad_secret means OUR secret is wrong. Any other 401 is not a verdict on the purchase.
  if (r.http === 401) return r.code === 'bad_secret' ? { kind: 'misconfigured' } : { kind: 'unavailable', retryAfter: r.retryAfter ?? null };
  return { kind: 'unavailable', retryAfter: r.retryAfter ?? null }; // incl. 403 game_off, 429, 5xx, network
}

/** Marks a purchase delivered. Returns 'delivered' | 'refunded' | 'failed'. Safe to repeat (documented). */
export async function deliverPurchase(ctx, purchaseId) {
  const r = await call({ ...ctx, method: 'POST', path: `/purchases/${encodeURIComponent(purchaseId)}/deliver`, body: {} });
  if (r.http === 200 && isObject(r.data) && r.data.status === 'delivered') return 'delivered';
  if (r.http === 409 && r.code === 'refunded') return 'refunded';
  return 'failed';
}
