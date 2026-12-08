// Route probes for the Pages Functions layout. They check, over real HTTP, that:
//   - exactly the two documented endpoints exist and are answered by OUR handlers,
//   - the helper files under functions/_lib are NOT reachable as routes.
// Nothing here needs a Vatar secret or contacts Vatar: with no secret configured, a well-formed request
// ends in "503 misconfigured" before any outbound call, which still proves our handler ran.
const ENDPOINTS = ['/api/purchases/claim', '/api/purchases/owned'];
const NOT_ROUTES = ['/_lib/config.js', '/_lib/config', '/_lib/store.js', '/_lib/purchases', '/api/purchases', '/api/purchases/config', '/api/purchases/store', '/functions/api/purchases/claim.js'];

const eq = (actual, expected, what) => {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
};

export async function probeRoutes(base, { requestMs = 10_000 } = {}) {
  const results = [];
  const check = async (name, fn) => {
    try {
      await fn();
      results.push({ name, ok: true });
    } catch (error) {
      results.push({ name, ok: false, error: String(error?.message ?? error) });
    }
  };
  // Every request has its own time limit, so one stuck request becomes one failed probe, never a hang.
  const signal = () => AbortSignal.timeout(requestMs);
  const get = (path) => fetch(base + path, { signal: signal() });
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: signal() });

  for (const route of ENDPOINTS) {
    await check(`GET ${route} is answered by our handler (405, Allow: POST)`, async () => {
      const r = await get(route);
      eq(r.status, 405, 'status');
      eq(r.headers.get('allow'), 'POST', 'Allow header');
      eq((await r.json()).error, 'method_not_allowed', 'error code');
    });
    await check(`POST ${route} with malformed JSON is answered by our handler (400)`, async () => {
      const r = await post(route, '{nope');
      eq(r.status, 400, 'status');
      eq((await r.json()).error, 'bad_request', 'error code');
    });
    await check(`POST ${route} well-formed, nothing configured: 503 misconfigured, no outbound call`, async () => {
      const r = await post(route, JSON.stringify({ session: 'vtr1.probe', purchaseId: 'probe_1' }));
      eq(r.status, 503, 'status');
      eq((await r.json()).error, 'misconfigured', 'error code');
    });
  }
  for (const path of NOT_ROUTES) {
    await check(`${path} is not a route (404, never one of our handlers)`, async () => {
      const r = await get(path);
      const text = await r.text();
      eq(r.status, 404, 'status');
      if (/"ok"\s*:/.test(text)) throw new Error('answered by one of our handlers');
    });
  }
  return results;
}
