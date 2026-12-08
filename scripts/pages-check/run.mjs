// Pages route check: starts the real Pages dev server (pinned Wrangler) over THIS repository's real
// functions/ folder and probes the routes. LOCAL ONLY: no login, no deployment, no secrets, no Vatar calls.
// It needs no wrangler configuration file: the D1 binding and variable are passed as command-line flags,
// and its state lives in a temporary folder outside the repository. Process handling, Windows quoting,
// time limits and failure reports live in scripts/wrangler-runner.mjs (limits: EMMY_CHECK_*_MS).
//
//   npm run test:pages-routes                 run it (needs network once, to fetch the pinned Wrangler)
//   npm run test:pages-routes -- --dry-run    show exactly what would run, start and write nothing
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WRANGLER_VERSION } from '../wrangler-version.mjs';
import { runCheck } from '../wrangler-runner.mjs';
import { probeRoutes } from './probes.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const code = await runCheck({
  name: 'pages-check',
  version: WRANGLER_VERSION,
  dryRun: process.argv.includes('--dry-run'),
  // functions/ is read from the working directory (the repository). A 404.html in the temporary site stops
  // Pages treating it as a single-page app, so an unknown path really answers 404.
  prepare: ({ work, port }) => {
    const site = path.join(work, 'site');
    return {
      cwd: repo,
      dirs: [site],
      files: [
        { path: path.join(site, 'index.html'), content: '<!doctype html><title>pages-check</title>' },
        { path: path.join(site, '404.html'), content: '<!doctype html><title>not found</title>' },
      ],
      applyArgs: null,
      devArgs: ['pages', 'dev', site, '--ip', '127.0.0.1', '--port', String(port), '--persist-to', path.join(work, 'state'), '--d1', 'DB=00000000-0000-0000-0000-000000000000', '--binding', 'VATAR_EXPECT_MODE=test'],
    };
  },
  exercise: async ({ base, timeouts }) => ({
    results: await probeRoutes(base, { requestMs: timeouts.requestMs }),
    passLine: (n) => `All ${n} route probes passed on the real Pages dev server.`,
    failLine: (f, n) => `${f} of ${n} route probes FAILED.`,
  }),
});
process.exit(code);
