// End to end tests of the two LOCAL check scripts (npm run test:d1-compat / test:pages-routes), run as real
// child processes against a FAKE npx (tests/purchases/helpers/fakeWrangler.mjs) that can hang, crash, start
// late or answer wrongly. They prove the scripts never hang silently, always stop what they started, always
// clean up, and always explain a failure. They do NOT prove anything about real Wrangler or Windows:
// the real runs still have to be done by hand (see docs/PURCHASES.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FAKE = path.join(ROOT, 'tests', 'purchases', 'helpers', 'fakeWrangler.mjs');
const skip = process.platform === 'win32' && 'needs a POSIX shell script as the fake npx';

const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'emmy-fake-npx-'));
if (!skip) {
  fs.writeFileSync(path.join(bin, 'npx'), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`, { mode: 0o755 });
}
test.after(() => fs.rmSync(bin, { recursive: true, force: true }));

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (_) {
    return false;
  }
};

/** Runs a check script with the fake npx first on PATH. Resolves { code, output, pids, ms }. */
async function run(script, mode, limits = {}, args = []) {
  const pidFile = path.join(bin, `pids-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAKE_WRANGLER_MODE: mode, FAKE_PID_FILE: pidFile, EMMY_CHECK_REQUEST_MS: '1000', EMMY_CHECK_READY_MS: '8000', ...limits };
  const started = Date.now();
  const child = spawn(process.execPath, [path.join(ROOT, script), ...args], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  const guard = setTimeout(() => child.kill('SIGKILL'), 60_000); // the test itself must never hang
  const code = await new Promise((resolve) => child.on('close', resolve));
  clearTimeout(guard);
  const pids = fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8').split('\n').filter(Boolean).map(Number) : [];
  // everything the fake started must be gone shortly after the script ends
  const end = Date.now() + 4000;
  while (Date.now() < end && pids.some(alive)) await new Promise((r) => setTimeout(r, 50));
  const workDir = /working in (\S+)/.exec(output)?.[1];
  return { code, output, pids, survivors: pids.filter(alive), workDir, ms: Date.now() - started };
}
const D1 = 'scripts/d1-compat/run.mjs';
const PAGES = 'scripts/pages-check/run.mjs';

test('d1-compat: happy path passes, stops what it started and removes its temporary folder', { skip }, async () => {
  const r = await run(D1, 'ok');
  assert.equal(r.code, 0, r.output);
  assert.match(r.output, /Wrangler 4\.0\.0 \(local only\)/);
  assert.match(r.output, /ok\s+first scenario/);
  assert.match(r.output, /All 2 D1 contract scenarios passed on real local D1\./);
  assert.ok(r.pids.length >= 3, 'version, migration and dev server were all started');
  assert.deepEqual(r.survivors, [], 'no process left behind');
  assert.ok(r.workDir && !fs.existsSync(r.workDir), 'temporary folder removed');
});

test('d1-compat: a failing scenario fails the run and names the scenario', { skip }, async () => {
  const r = await run(D1, 'scenario-fail');
  assert.equal(r.code, 1);
  assert.match(r.output, /FAILED\s+second scenario/);
  assert.match(r.output, /expected 1, got 2/);
  assert.match(r.output, /1 of 2 scenarios FAILED on real local D1\./);
  assert.deepEqual(r.survivors, []);
});

test('d1-compat: a version other than the pinned one is refused', { skip }, async () => {
  const r = await run(D1, 'wrong-version');
  assert.equal(r.code, 1);
  assert.match(r.output, /did not report the pinned version 4\.0\.0/);
  assert.match(r.output, /4\.9\.9/, 'what it printed is shown');
  assert.match(r.output, /scripts\/wrangler-version\.mjs/);
});

test('d1-compat: a hanging version check is stopped at its limit with a useful report, never hangs', { skip }, async () => {
  const r = await run(D1, 'hang-version', { EMMY_CHECK_PROBE_MS: '800' });
  assert.equal(r.code, 1);
  assert.ok(r.ms < 15_000, `took ${r.ms} ms`);
  assert.match(r.output, /FAILED: "checking the Wrangler version" timed out after 1 seconds/);
  assert.match(r.output, /command: npx --yes wrangler@4\.0\.0 --version/);
  assert.match(r.output, /hint: .*npx wrangler@4\.0\.0 --version.*EMMY_CHECK_PROBE_MS/);
  assert.deepEqual(r.survivors, [], 'the hung process was killed');
  assert.ok(r.workDir && !fs.existsSync(r.workDir));
});

test('d1-compat: a failing migration step shows its exit code and the output', { skip }, async () => {
  const r = await run(D1, 'migrate-fail');
  assert.equal(r.code, 1);
  assert.match(r.output, /FAILED: "applying the migration to local D1" failed \(exit code 1\)/);
  assert.match(r.output, /\| Error: no such database: DB/);
  assert.deepEqual(r.survivors, []);
});

test('d1-compat: a dev server that crashes at start fails fast and shows what it printed', { skip }, async () => {
  const r = await run(D1, 'dev-exits', { EMMY_CHECK_READY_MS: '60000' });
  assert.equal(r.code, 1);
  assert.ok(r.ms < 15_000, `took ${r.ms} ms, did not wait out the ready limit`);
  assert.match(r.output, /the local dev server did not become ready: the process exited before it answered/);
  assert.match(r.output, /boom while starting the dev server/);
  assert.match(r.output, /hint: Wrangler did not come up/);
  assert.deepEqual(r.survivors, []);
});

test('d1-compat: a dev server that accepts connections but never answers is stopped at the ready limit', { skip }, async () => {
  const r = await run(D1, 'never-ready', { EMMY_CHECK_READY_MS: '1500', EMMY_CHECK_REQUEST_MS: '300' });
  assert.equal(r.code, 1);
  assert.ok(r.ms < 15_000, `took ${r.ms} ms`);
  assert.match(r.output, /not ready after 1500 ms/);
  assert.match(r.output, /last: no answer within 300 ms/);
  assert.deepEqual(r.survivors, []);
  assert.ok(r.workDir && !fs.existsSync(r.workDir));
});

test('d1-compat: scenarios that never finish are stopped at their limit', { skip }, async () => {
  const r = await run(D1, 'run-hang', { EMMY_CHECK_RUN_MS: '500' });
  assert.equal(r.code, 1);
  assert.match(r.output, /the D1 scenarios did not finish within 1 seconds/);
  assert.deepEqual(r.survivors, []);
});

test('both scripts: the overall watchdog stops a check that is stuck, and cleans up what is running', { skip }, async () => {
  for (const script of [D1, PAGES]) {
    const r = await run(script, 'hang-version', { EMMY_CHECK_PROBE_MS: '60000', EMMY_CHECK_TOTAL_MS: '1200' });
    assert.equal(r.code, 1, script);
    assert.ok(r.ms < 15_000, `${script} took ${r.ms} ms`);
    assert.match(r.output, /the whole check did not finish within 1 seconds and was stopped/, script);
    assert.deepEqual(r.survivors, [], `${script}: the stuck step was killed by the watchdog`);
    assert.ok(r.workDir && !fs.existsSync(r.workDir), `${script}: temp folder removed`);
  }
});

test('pages-routes: passes when only the two routes exist, and fails loudly when a helper file is exposed', { skip }, async () => {
  const good = await run(PAGES, 'ok');
  assert.equal(good.code, 0, good.output);
  assert.match(good.output, /ok\s+GET \/api\/purchases\/claim is answered by our handler/);
  assert.match(good.output, /ok\s+\/_lib\/config\.js is not a route/);
  assert.match(good.output, /All \d+ route probes passed on the real Pages dev server\./);
  assert.deepEqual(good.survivors, []);

  const bad = await run(PAGES, 'pages-wrong');
  assert.equal(bad.code, 1);
  assert.match(bad.output, /FAILED\s+\/_lib\/config\.js is not a route/);
  assert.match(bad.output, /route probes FAILED\./);
  assert.deepEqual(bad.survivors, []);
});

test('pages-routes: a slow Pages server cannot make a probe hang (per-request limit)', { skip }, async () => {
  const r = await run(PAGES, 'never-ready', { EMMY_CHECK_READY_MS: '1200', EMMY_CHECK_REQUEST_MS: '250' });
  assert.equal(r.code, 1);
  assert.match(r.output, /last: no answer within 250 ms/);
});

test('--dry-run prints the exact commands and starts and writes nothing', { skip }, async () => {
  for (const script of [D1, PAGES]) {
    const before = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('emmy-'));
    const r = await run(script, 'ok', {}, ['--dry-run']);
    assert.equal(r.code, 0, script);
    const plan = JSON.parse(r.output.slice(r.output.indexOf('{')));
    assert.equal(plan.wrangler, '4.0.0');
    assert.ok(plan.commands.every((c) => c.startsWith('npx --yes wrangler@4.0.0 ')), script);
    assert.ok(plan.commands.some((c) => c.endsWith('--version')));
    assert.ok(!plan.commands.some((c) => /--remote|SECRET|TOKEN/.test(c)));
    assert.equal(plan.note, 'nothing was started or written');
    assert.equal(r.pids.length, 0, 'the fake npx was never started');
    assert.deepEqual(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('emmy-') && !before.includes(n)), []);
  }
});
