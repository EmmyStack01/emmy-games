// The two request handlers. The route files are one-liners that call these with the real fetch, clock
// and console, so tests can drive exactly the same code with fakes.

import { ApiError, classifyError, errorResponse, json, logEvent, readJsonBody, requirePurchaseId, requireSession } from './http.js';
import { claimPurchase, lookupOwned } from './purchases.js';

export function realDeps() {
  return { fetch: (...args) => fetch(...args), now: () => Date.now(), log: (line) => console.log(line) };
}

async function run(request, deps, work) {
  try {
    const body = await readJsonBody(request);
    return json(200, await work(body));
  } catch (error) {
    // Log what kind of failure it was (class + category from fixed lists), never the error text, stack, body or token.
    if (!(error instanceof ApiError)) logEvent(deps.log, 'unexpected_error', { code: 'internal', ...classifyError(error) });
    return errorResponse(error);
  }
}

export function handleClaim(request, env, deps = realDeps()) {
  return run(request, deps, (body) => {
    const session = requireSession(body);
    const purchaseId = requirePurchaseId(body);
    return claimPurchase({ env, session, purchaseId, deps });
  });
}

export function handleOwned(request, env, deps = realDeps()) {
  return run(request, deps, (body) => lookupOwned({ env, session: requireSession(body), deps }));
}
