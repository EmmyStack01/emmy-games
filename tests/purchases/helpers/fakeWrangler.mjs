// A stand-in for `npx --yes wrangler@4.0.0 ...`, used ONLY to test the check scripts' own behaviour
// (time limits, cleanup, failure reports). It is not Wrangler and proves nothing about Wrangler.
// FAKE_WRANGLER_MODE chooses how it misbehaves; FAKE_PID_FILE records every process it started.
import fs from 'node:fs';
import http from 'node:http';
import { createD1 } from './d1.mjs';
import { handleClaim, handleOwned } from '../../../functions/_lib/handlers.js';

const mode = process.env.FAKE_WRANGLER_MODE ?? 'ok';
const rest = process.argv.slice(4); // node fakeWrangler.mjs --yes wrangler@4.0.0 <rest>
if (process.env.FAKE_PID_FILE) fs.appendFileSync(process.env.FAKE_PID_FILE, `${process.pid}\n`);
const port = () => Number(rest[rest.indexOf('--port') + 1]);
const idle = () => setInterval(() => {}, 1_000_000);

if (rest[0] === '--version') {
  if (mode === 'hang-version') idle();
  else console.log(`wrangler ${mode === 'wrong-version' ? '4.9.9' : '4.0.0'}`);
} else if (rest[0] === 'd1' && rest[1] === 'migrations' && rest[2] === 'apply') {
  if (mode === 'migrate-fail') {
    console.error('Error: no such database: DB');
    process.exit(1);
  }
  console.log('Migrations applied');
} else if (rest[0] === 'dev' || (rest[0] === 'pages' && rest[1] === 'dev')) {
  if (mode === 'dev-exits') {
    console.error('Error: boom while starting the dev server');
    process.exit(1);
  }
  const pages = rest[0] === 'pages';
  const env = { VATAR_EXPECT_MODE: 'test', DB: createD1() }; // deliberately no secret: nothing may call out
  const deps = { fetch: () => { throw new Error('no outbound call allowed'); }, now: () => Date.now(), log: () => {} };
  const routes = { '/api/purchases/claim': handleClaim, '/api/purchases/owned': handleOwned };
  const server = http.createServer(async (req, res) => {
    if (mode === 'never-ready') return; // accepts the connection, never answers
    const { pathname } = new URL(req.url, 'http://x');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (pathname === '/') return res.writeHead(200).end('ok');
    if (!pages) {
      if (pathname === '/run') {
        if (mode === 'run-hang') return;
        const results = [{ name: 'first scenario', ok: true }, mode === 'scenario-fail' ? { name: 'second scenario', ok: false, error: 'expected 1, got 2' } : { name: 'second scenario', ok: true }];
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ results }));
      }
      return res.writeHead(404).end('nope');
    }
    if (mode === 'pages-wrong' && pathname === '/_lib/config.js') return res.writeHead(200).end('export const exposed = true');
    const handler = routes[pathname];
    if (!handler) return res.writeHead(404, { 'Content-Type': 'text/html' }).end('<title>not found</title>');
    const response = await handler(new Request('http://127.0.0.1' + req.url, { method: req.method, headers: req.headers, body: req.method === 'GET' ? undefined : Buffer.concat(chunks) }), env, deps);
    res.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text());
  });
  server.listen(port(), '127.0.0.1');
} else {
  console.error(`fake wrangler: unexpected arguments ${JSON.stringify(rest)}`);
  process.exit(2);
}
