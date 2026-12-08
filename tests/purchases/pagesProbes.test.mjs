// Exercises the Pages route probes against a Node HTTP server that maps ONLY the two documented routes to
// the real handlers (like Pages file routing does) and 404s everything else. If this passes but
// `npm run test:pages-routes` fails, real Pages routing differs from the layout the probes assume.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createD1 } from './helpers/d1.mjs';
import { handleClaim, handleOwned } from '../../functions/_lib/handlers.js';
import { probeRoutes } from '../../scripts/pages-check/probes.mjs';

test('route probes pass against the two real handlers and fail nothing else in the layout', async () => {
  const env = { VATAR_EXPECT_MODE: 'test', DB: createD1() }; // deliberately no secret: nothing may call out
  const deps = { fetch: () => { throw new Error('no outbound call allowed'); }, now: () => Date.now(), log: () => {} };
  const routes = { '/api/purchases/claim': handleClaim, '/api/purchases/owned': handleOwned };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const handler = routes[new URL(req.url, 'http://x').pathname];
    if (!handler) {
      res.writeHead(404, { 'Content-Type': 'text/html' }).end('<title>not found</title>');
      return;
    }
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const response = await handler(new Request('http://127.0.0.1' + req.url, { method: req.method, headers: req.headers, body: req.method === 'GET' ? undefined : body }), env, deps);
    res.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text());
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const results = await probeRoutes(`http://127.0.0.1:${server.address().port}`);
    assert.ok(results.length >= 14);
    assert.deepEqual(results.filter((r) => !r.ok), []);
  } finally {
    server.close();
  }
});
