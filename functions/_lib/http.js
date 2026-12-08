// Request guards, JSON responses and safe logging shared by both endpoints.
// Nothing here ever echoes a secret, a session token, an amount or a player id to the client or the log.

import { MAX_BODY_BYTES, MAX_SESSION_LENGTH, PURCHASE_ID_PATTERN } from './config.js';

/** An error whose message is safe to show the client (only the short code is ever sent). */
export class ApiError extends Error {
  constructor(status, code, { retryAfter } = {}) {
    super(code);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    // Whole seconds, 1 to 60, or none: a wait copied from anywhere can never become 0, NaN or hours.
    this.retryAfter = Number.isFinite(retryAfter) ? Math.min(60, Math.max(1, Math.trunc(retryAfter))) : null;
  }
}

const BASE_HEADERS = Object.freeze({
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
});

export function json(status, body, extra = {}) {
  return new Response(JSON.stringify(body), { status, headers: { ...BASE_HEADERS, ...extra } });
}

export function errorResponse(error) {
  if (error instanceof ApiError) {
    const extra = {};
    if (error.status === 405) extra.Allow = 'POST';
    if (error.retryAfter) extra['Retry-After'] = String(error.retryAfter);
    return json(error.status, { ok: false, error: error.code }, extra);
  }
  return json(500, { ok: false, error: 'internal' });
}

// Log fields are limited to short, plain tokens. Anything else is replaced, so a token or a secret
// that somehow ended up in a value can never reach the log.
const SAFE_VALUE = /^[A-Za-z0-9_.:-]{1,80}$/;
const SAFE_KEYS = new Set(['mode', 'purchaseId', 'code', 'status', 'outcome', 'reason', 'errorClass', 'category']);

// What went wrong, in terms that are safe to write to a log. The error is READ only to choose one entry
// from fixed lists: its message, its stack, its cause and any name outside the list below are never
// copied anywhere, so a token, a secret or part of a request body inside an error cannot reach the log.
const KNOWN_ERROR_CLASSES = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError', 'URIError', 'AbortError', 'TimeoutError']);

export function classifyError(error) {
  const name = typeof error?.name === 'string' ? error.name : '';
  const errorClass = KNOWN_ERROR_CLASSES.has(name) ? name : 'Other';
  const text = `${typeof error?.message === 'string' ? error.message : ''} ${typeof error?.cause?.message === 'string' ? error.cause.message : ''}`;
  let category = 'unknown';
  if (/no such (table|column)/i.test(text)) category = 'migration_missing'; // the migration was not applied to this database
  else if (/UNIQUE constraint failed/i.test(text)) category = 'unique_violation';
  else if (/(CHECK|NOT NULL|FOREIGN KEY) constraint failed|SQLITE_CONSTRAINT/i.test(text)) category = 'constraint_violation';
  else if (/\bD1_[A-Z_]+|\bSQLITE_[A-Z_]+/.test(text)) category = 'database';
  else if (name === 'TimeoutError' || name === 'AbortError') category = 'timeout';
  else if (name === 'TypeError') category = 'type_error';
  return { errorClass, category };
}

export function logEvent(log, name, fields = {}) {
  if (!log) return;
  const safe = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!SAFE_KEYS.has(key)) continue;
    safe[key] = typeof value === 'string' && SAFE_VALUE.test(value) ? value : '[redacted]';
  }
  try {
    log(JSON.stringify({ event: name, ...safe }));
  } catch (_) {
    /* logging must never break a request */
  }
}

/** Reads the JSON object body of a POST, enforcing method, type, origin and size. */
export async function readJsonBody(request) {
  if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed');

  // Browsers always send Origin on a same-origin POST. If one is present it must be this site.
  // (Defense in depth: the credential is the Vatar session token in the body, not a cookie.)
  const origin = request.headers.get('Origin');
  if (origin !== null && origin !== new URL(request.url).origin) throw new ApiError(403, 'bad_origin');

  const type = (request.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') throw new ApiError(415, 'unsupported_media_type');

  const declared = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw new ApiError(413, 'too_large');

  let text = '';
  if (request.body) {
    const reader = request.body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        try {
          await reader.cancel();
        } catch (_) {
          /* already closing */
        }
        throw new ApiError(413, 'too_large');
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  }

  let body;
  try {
    body = JSON.parse(text);
  } catch (_) {
    throw new ApiError(400, 'bad_request');
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'bad_request');
  return body;
}

export function requireSession(body) {
  const { session } = body;
  if (typeof session !== 'string' || session.length === 0 || session.length > MAX_SESSION_LENGTH || !/^[\x21-\x7E]+$/.test(session)) {
    throw new ApiError(400, 'bad_request');
  }
  return session;
}

export function requirePurchaseId(body) {
  const { purchaseId } = body;
  if (typeof purchaseId !== 'string' || !PURCHASE_ID_PATTERN.test(purchaseId)) throw new ApiError(400, 'bad_request');
  return purchaseId;
}
