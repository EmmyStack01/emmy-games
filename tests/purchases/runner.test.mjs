// The shared runner behind test:d1-compat and test:pages-routes: Windows quoting, time limits, stopping the
// whole process tree, and readable failure reports. These run on any OS. The Windows quoting is tested as
// text (cmd.exe itself cannot run here); the process handling is tested for real where the OS allows.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { CheckFailure, DEFAULT_TIMEOUTS, describeCommand, formatFailure, freePort, hintsFor, killTree, launchSpec, quoteForCmd, redact, runWithTimeout, startProcess, timeoutsFromEnv, waitForHttp } from '../../scripts/wrangler-runner.mjs';

const POSIX = process.platform !== 'win32';
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (_) {
    return false;
  }
};
const waitDead = async (pids, ms = 4000) => {
  const end = Date.now() + ms;
  while (Date.now() < end && pids.some(alive)) await new Promise((r) => setTimeout(r, 50));
  return pids.filter(alive);
};

/* ------------------------------------------------------------------ Windows quoting (as text) */

test('quoteForCmd leaves plain arguments alone and wraps anything with spaces or shell characters', () => {
  for (const plain of ['--yes', 'wrangler@4.0.0', '127.0.0.1', '8799', 'DB=00000000-0000-0000-0000-000000000000', 'VATAR_EXPECT_MODE=test', 'C:\\Temp\\site', 'C:/Temp/site']) assert.equal(quoteForCmd(plain), plain);
  assert.equal(quoteForCmd('C:\\Users\\First Last\\AppData\\Local\\Temp\\emmy-x\\site'), '"C:\\Users\\First Last\\AppData\\Local\\Temp\\emmy-x\\site"');
  assert.equal(quoteForCmd('R&D folder'), '"R&D folder"');
  assert.equal(quoteForCmd('a(b)^c'), '"a(b)^c"');
  assert.equal(quoteForCmd("it's here"), '"it\'s here"');
  assert.equal(quoteForCmd(''), '""');
});

test('quoteForCmd doubles trailing backslashes so they cannot swallow the closing quote', () => {
  assert.equal(quoteForCmd('C:\\Program Files\\x\\'), '"C:\\Program Files\\x\\\\"');
  assert.equal(quoteForCmd('C:\\Program Files\\x\\\\'), '"C:\\Program Files\\x\\\\\\\\"');
});

test('quoteForCmd refuses what cmd.exe cannot carry safely, instead of mangling it', () => {
  for (const bad of ['50%', '%PATH%', 'say "hi"', 'two\nlines', 'a\rb', 'nul\0byte']) assert.throws(() => quoteForCmd(bad), /cannot be passed safely/, JSON.stringify(bad));
  assert.throws(() => quoteForCmd(5), /strings/);
  assert.throws(() => quoteForCmd(null), /strings/);
});

test('on Windows the whole command is ONE quoted string for cmd.exe (no argument array with shell:true)', () => {
  const site = 'C:\\Users\\First Last\\AppData\\Local\\Temp\\emmy-pages-check-AbC123\\site';
  const spec = launchSpec('npx', ['--yes', 'wrangler@4.0.0', 'pages', 'dev', site, '--persist-to', `${site}\\..\\state dir`, '--binding', 'VATAR_EXPECT_MODE=test'], { platform: 'win32' });
  assert.equal(spec.args, undefined);
  assert.equal(spec.file, undefined);
  assert.equal(spec.options.shell, true);
  assert.equal(spec.options.windowsHide, true);
  assert.equal(spec.command, `npx --yes wrangler@4.0.0 pages dev "${site}" --persist-to "${site}\\..\\state dir" --binding VATAR_EXPECT_MODE=test`);
  assert.equal(describeCommand('npx', ['a b'], { platform: 'win32' }), 'npx "a b"');
});

test('elsewhere the arguments are passed as an array without a shell, in their own process group', () => {
  const spec = launchSpec('npx', ['--yes', 'a b'], { platform: 'linux' });
  assert.deepEqual(spec.args, ['--yes', 'a b']);
  assert.equal(spec.file, 'npx');
  assert.equal(spec.options.shell, undefined);
  assert.equal(spec.options.detached, true);
  assert.equal(describeCommand('npx', ['--yes', 'a b'], { platform: 'linux' }), 'npx --yes "a b"');
});

test('arguments with spaces and shell characters reach a real process intact', { skip: !POSIX && 'POSIX launch path' }, async () => {
  const tricky = ['a b', 'c&d', "it's", '--x=1 2', 'C:\\Users\\First Last\\x', '$HOME', '*', ''];
  const r = await runWithTimeout(process.execPath, ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', ...tricky], { timeoutMs: 10_000 });
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.output.trim()), tricky);
});

/* ------------------------------------------------------------------ time limits */

test('timeoutsFromEnv: sensible defaults, whole-millisecond overrides, and clear errors', () => {
  assert.deepEqual(timeoutsFromEnv({}), DEFAULT_TIMEOUTS);
  for (const [k, v] of Object.entries(DEFAULT_TIMEOUTS)) assert.ok(v >= 1000, k);
  assert.ok(DEFAULT_TIMEOUTS.requestMs < DEFAULT_TIMEOUTS.readyMs && DEFAULT_TIMEOUTS.readyMs < DEFAULT_TIMEOUTS.totalMs);
  const t = timeoutsFromEnv({ EMMY_CHECK_PROBE_MS: '500', EMMY_CHECK_TOTAL_MS: '9000', EMMY_CHECK_REQUEST_MS: '' });
  assert.equal(t.probeMs, 500);
  assert.equal(t.totalMs, 9000);
  assert.equal(t.requestMs, DEFAULT_TIMEOUTS.requestMs);
  for (const bad of ['abc', '-5', '1.5', '0', '12s']) assert.throws(() => timeoutsFromEnv({ EMMY_CHECK_READY_MS: bad }), /EMMY_CHECK_READY_MS/, bad);
});

test('runWithTimeout returns output and exit code, and reports a missing program instead of throwing', async () => {
  const ok = await runWithTimeout(process.execPath, ['-e', "console.log('hello'); console.error('warn')"], { timeoutMs: 10_000 });
  assert.equal(ok.code, 0);
  assert.equal(ok.timedOut, false);
  assert.match(ok.output, /hello/);
  assert.match(ok.output, /warn/);
  const bad = await runWithTimeout(process.execPath, ['-e', "console.error('nope'); process.exit(3)"], { timeoutMs: 10_000 });
  assert.equal(bad.code, 3);
  assert.match(bad.output, /nope/);
  const missing = await runWithTimeout('definitely-not-a-real-program-xyz', [], { timeoutMs: 10_000, platform: 'linux' });
  assert.equal(missing.error?.code, 'ENOENT');
  assert.equal(missing.timedOut, false);
});

test('runWithTimeout stops a command that never finishes, quickly, and reports what it printed', { skip: !POSIX && 'POSIX process groups' }, async () => {
  const pidFile = path.join(os.tmpdir(), `emmy-runner-${process.pid}-${Date.now()}.pid`);
  const started = Date.now();
  const r = await runWithTimeout(process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); console.log('downloading...'); setInterval(() => {}, 1000)`], { timeoutMs: 600 });
  assert.equal(r.timedOut, true);
  assert.ok(Date.now() - started < 6000, 'did not hang');
  assert.match(r.output, /downloading/);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  fs.rmSync(pidFile, { force: true });
  assert.deepEqual(await waitDead([pid]), [], 'the stuck process was killed');
});

test('killTree stops the whole tree: a grandchild does not survive its parent', { skip: !POSIX && 'POSIX process groups' }, async () => {
  const pidFile = path.join(os.tmpdir(), `emmy-tree-${process.pid}-${Date.now()}.pids`);
  const grand = `require('fs').appendFileSync(${JSON.stringify(pidFile)}, 'grandchild ' + process.pid + '\\n'); setInterval(() => {}, 1000)`;
  const parent = `require('fs').appendFileSync(${JSON.stringify(pidFile)}, 'parent ' + process.pid + '\\n'); require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grand)}], { stdio: 'ignore' }); setInterval(() => {}, 1000)`;
  const proc = startProcess(process.execPath, ['-e', parent], {});
  const end = Date.now() + 5000;
  while (Date.now() < end && (!fs.existsSync(pidFile) || fs.readFileSync(pidFile, 'utf8').trim().split('\n').length < 2)) await new Promise((r) => setTimeout(r, 50));
  const pids = fs.readFileSync(pidFile, 'utf8').trim().split('\n').map((l) => Number(l.split(' ')[1]));
  fs.rmSync(pidFile, { force: true });
  assert.equal(pids.length, 2);
  assert.ok(pids.every(alive), 'both were running');
  killTree(proc.child);
  assert.deepEqual(await waitDead(pids), [], 'parent and grandchild are both gone');
});

test('killTree never throws, even for a process that is already gone or does not exist', () => {
  assert.doesNotThrow(() => killTree(null));
  assert.doesNotThrow(() => killTree({}));
  assert.doesNotThrow(() => killTree({ pid: 2 ** 22 + 12345, kill() { throw new Error('x'); } }));
});

/* ------------------------------------------------------------------ readiness */

const listen = (handler) => new Promise((resolve) => {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1', () => resolve(server));
});

test('waitForHttp: succeeds once the server answers, even if it starts late or answers 500 first', async () => {
  const port = await freePort();
  let n = 0;
  const late = setTimeout(async () => {
    const server = http.createServer((req, res) => res.writeHead(++n < 3 ? 500 : 200).end('x'));
    server.listen(port, '127.0.0.1');
    late.server = server;
  }, 600);
  try {
    const r = await waitForHttp(`http://127.0.0.1:${port}/`, { readyMs: 8000, requestMs: 500, intervalMs: 100 });
    assert.ok(r.attempts >= 3);
  } finally {
    clearTimeout(late);
    late.server?.close();
  }
});

test('waitForHttp: nothing listening gives up at the limit with a readable reason', async () => {
  const port = await freePort();
  const started = Date.now();
  await assert.rejects(waitForHttp(`http://127.0.0.1:${port}/`, { readyMs: 700, requestMs: 200, intervalMs: 100 }), /not ready after 700 ms \(\d+ attempts; last: ECONNREFUSED\)/);
  assert.ok(Date.now() - started < 3000);
});

test('waitForHttp: a server that accepts but never answers cannot hang it (each request has its own limit)', async () => {
  const hung = await listen(() => {});
  try {
    const started = Date.now();
    await assert.rejects(waitForHttp(`http://127.0.0.1:${hung.address().port}/`, { readyMs: 1200, requestMs: 250, intervalMs: 100 }), /last: no answer within 250 ms/);
    assert.ok(Date.now() - started < 4000, 'returned promptly');
  } finally {
    hung.closeAllConnections?.();
    hung.close();
  }
});

test('waitForHttp: fails fast when the process it is waiting for has already died', async () => {
  const port = await freePort();
  const started = Date.now();
  await assert.rejects(waitForHttp(`http://127.0.0.1:${port}/`, { readyMs: 60_000, requestMs: 200, intervalMs: 100, isAlive: () => false }), /the process exited before it answered/);
  assert.ok(Date.now() - started < 2000);
});

test('freePort returns a port that can really be bound', async () => {
  const port = await freePort();
  assert.ok(port > 1023 && port < 65536);
  await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(port, '127.0.0.1', () => s.close(resolve));
  });
});

/* ------------------------------------------------------------------ failure reports */

test('redact removes secret-shaped text, tokens and bearer headers', () => {
  const text = 'key vtr_test_abcdef123456 and vtr_live_ZZZ_999 hook vtr_whsec_test_q1 token vtr1.AAA.bbb-CCC header Authorization: Bearer abc.def';
  const clean = redact(text);
  for (const s of ['abcdef123456', 'ZZZ_999', 'whsec_test_q1', 'AAA.bbb', 'abc.def']) assert.ok(!clean.includes(s), s);
  assert.match(clean, /\[redacted\]/);
});

test('formatFailure shows the step, versions, command, folder, redacted output tail and hints', () => {
  const output = `${'x'.repeat(5000)}\nTAIL-LINE-1\nsecret vtr_test_abcdef123456 here\nTAIL-LINE-3`;
  const text = formatFailure(new CheckFailure('"starting" failed (exit code 1)', { command: 'npx --yes wrangler@4.0.0 dev', cwd: 'C:\\Users\\First Last\\x', output, hints: ['try again'] }), { version: '4.0.0', platform: 'win32' });
  for (const s of ['FAILED: "starting" failed (exit code 1)', `node ${process.version} on win32`, 'wrangler pinned at 4.0.0', 'command: npx --yes wrangler@4.0.0 dev', 'folder:  C:\\Users\\First Last\\x', 'TAIL-LINE-1', 'TAIL-LINE-3', 'hint: try again']) assert.ok(text.includes(s), s);
  assert.ok(!text.includes('abcdef123456'), 'secrets are redacted');
  assert.ok(text.length < 4500, 'only the tail is shown');
  assert.match(formatFailure(new CheckFailure('boom'), { version: '4.0.0' }), /the command produced no output/);
});

test('hintsFor explains the usual causes in plain language', () => {
  const has = (hints, re) => hints.some((h) => re.test(h));
  assert.ok(has(hintsFor({ stage: 'x', spawnError: { code: 'ENOENT' } }), /Install Node\.js/));
  assert.ok(has(hintsFor({ stage: 'x', spawnError: { code: 'EINVAL' } }), /EINVAL/));
  assert.ok(has(hintsFor({ stage: 'start', output: 'Error: listen EADDRINUSE: address already in use 127.0.0.1:8799' }), /port is already in use/));
  assert.ok(has(hintsFor({ stage: 'x', output: 'npm ERR! code ETIMEDOUT' }), /network, proxy or certificate/));
  assert.ok(has(hintsFor({ stage: 'x', output: 'EPERM: operation not permitted' }), /Antivirus|locked/));
  const probe = hintsFor({ stage: 'version', timedOut: true, version: '4.0.0' });
  assert.ok(has(probe, /npx wrangler@4\.0\.0 --version/) && has(probe, /EMMY_CHECK_PROBE_MS/));
  assert.ok(has(hintsFor({ stage: 'applying the migration', timedOut: true }), /EMMY_CHECK_\*_MS/));
  assert.ok(has(hintsFor({ stage: 'start', version: '4.0.0' }), /did not come up/));
  assert.deepEqual(hintsFor({ stage: 'scenarios' }), []);
});
