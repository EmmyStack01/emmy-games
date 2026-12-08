// Real D1 compatibility check: applies the real migration to a real LOCAL D1 database (Wrangler's local
// runtime) and runs the D1 contract scenarios through the real backend code.
//
//   npm run test:d1-compat                 run the check (needs network once, to fetch the pinned Wrangler)
//   npm run test:d1-compat -- --dry-run    show exactly what would run, start and write nothing
//
// It is LOCAL ONLY: no Cloudflare login, no remote database, no deployment, no secrets. It does not need
// (and the repo does not have) a wrangler configuration file: a throw-away one is written into a temporary
// folder outside the repository and deleted afterwards. Process handling, Windows quoting, time limits
// and failure reports live in scripts/wrangler-runner.mjs (limits can be raised with EMMY_CHECK_*_MS).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WRANGLER_VERSION } from '../wrangler-version.mjs';
import { CheckFailure, hintsFor, runCheck } from '../wrangler-runner.mjs';

export { WRANGLER_VERSION };
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');

const code = await runCheck({
  name: 'd1-compat',
  version: WRANGLER_VERSION,
  dryRun: process.argv.includes('--dry-run'),
  prepare: ({ work, port }) => ({
    cwd: work,
    files: [
      {
        path: path.join(work, 'wrangler.jsonc'),
        content: JSON.stringify(
          {
            name: 'd1-compat',
            main: path.join(here, 'worker.mjs'),
            compatibility_date: '2025-03-01',
            d1_databases: [{ binding: 'DB', database_name: 'd1-compat', database_id: '00000000-0000-0000-0000-000000000000', migrations_dir: path.join(repo, 'migrations') }],
          },
          null,
          2,
        ),
      },
    ],
    applyArgs: ['d1', 'migrations', 'apply', 'DB', '--local'],
    devArgs: ['dev', '--local', '--ip', '127.0.0.1', '--port', String(port)],
  }),
  exercise: async ({ base, timeouts }) => {
    let response;
    try {
      response = await fetch(`${base}/run`, { signal: AbortSignal.timeout(timeouts.runMs) });
    } catch (error) {
      throw new CheckFailure(error?.name === 'TimeoutError' ? `the D1 scenarios did not finish within ${Math.round(timeouts.runMs / 1000)} seconds` : `the D1 scenario request failed (${error?.cause?.code ?? error?.name ?? 'error'})`, {
        hints: hintsFor({ stage: 'scenarios', timedOut: error?.name === 'TimeoutError' }),
      });
    }
    const text = await response.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch (_) {
      /* reported below */
    }
    if (!response.ok || !Array.isArray(body?.results) || body.results.length === 0) {
      throw new CheckFailure(`the D1 scenario worker answered HTTP ${response.status} without usable results`, { output: text.slice(0, 2000) });
    }
    return {
      results: body.results,
      passLine: (n) => `All ${n} D1 contract scenarios passed on real local D1.`,
      failLine: (f, n) => `${f} of ${n} scenarios FAILED on real local D1.`,
    };
  },
});
process.exit(code);
