// Shared plumbing for the two LOCAL Wrangler checks (npm run test:d1-compat, npm run test:pages-routes).
//
// What it fixes, compared with calling spawn() directly:
//   - Windows quoting: arguments are quoted for cmd.exe, so a path containing spaces (a user name such as
//     "First Last") reaches Wrangler as ONE argument. No `shell: true` with an argument array.
//   - Hangs: every step has a time limit, every readiness request has its own short limit, and the whole
//     run has a watchdog. Nothing waits forever.
//   - Orphans: on timeout, failure or Ctrl+C the WHOLE process tree is stopped (taskkill /T on Windows,
//     the process group elsewhere), so no stray Wrangler or workerd keeps the port or locks the temp folder.
//   - Silence: every failure prints which step failed, the command, the last output Wrangler produced
//     (secret-shaped text removed) and a plain-language hint.
//
// Local only: no login, no remote database, no deployment, no secrets, no Vatar calls.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/* ------------------------------------------------------------------ time limits */

export const DEFAULT_TIMEOUTS = Object.freeze({
  probeMs: 180_000, // first run downloads Wrangler (npx), so this one is generous
  applyMs: 120_000, // applying the migration to local D1
  readyMs: 120_000, // from starting the dev server until it answers
  requestMs: 10_000, // ONE readiness or probe request
  runMs: 120_000, // the D1 scenario run itself
  totalMs: 600_000, // watchdog for the whole check
});
const TIMEOUT_ENV = Object.freeze({
  probeMs: 'EMMY_CHECK_PROBE_MS',
  applyMs: 'EMMY_CHECK_APPLY_MS',
  readyMs: 'EMMY_CHECK_READY_MS',
  requestMs: 'EMMY_CHECK_REQUEST_MS',
  runMs: 'EMMY_CHECK_RUN_MS',
  totalMs: 'EMMY_CHECK_TOTAL_MS',
});

/** Defaults, optionally overridden by EMMY_CHECK_*_MS variables (whole milliseconds). */
export function timeoutsFromEnv(env = process.env) {
  const out = { ...DEFAULT_TIMEOUTS };
  for (const [key, name] of Object.entries(TIMEOUT_ENV)) {
    const value = env[name];
    if (value === undefined || value === '') continue;
    if (!/^\d{1,9}$/.test(value) || Number(value) < 1) throw new Error(`${name} must be a whole number of milliseconds, got ${JSON.stringify(value)}`);
    out[key] = Number(value);
  }
  return out;
}

/* ------------------------------------------------------------------ quoting and launching */

/**
 * Quotes one argument for cmd.exe. Plain arguments are left alone; anything else is wrapped in double
 * quotes (with trailing backslashes doubled so they cannot escape the closing quote). Characters that
 * cannot be passed safely through cmd.exe are refused with a clear error instead of being mangled.
 */
export function quoteForCmd(arg) {
  if (typeof arg !== 'string') throw new TypeError('command arguments must be strings');
  if (/["%\r\n\0]/.test(arg)) throw new Error('an argument contains a character that cannot be passed safely through cmd.exe (a double quote, a percent sign or a line break). Use a folder path without those characters.');
  if (arg === '') return '""';
  if (/^[A-Za-z0-9_@.:=/\\+,-]+$/.test(arg)) return arg;
  const trailing = /\\+$/.exec(arg)?.[0] ?? '';
  return `"${arg}${trailing}"`;
}

/** How a command will be started on a platform. Windows: one quoted command line for cmd.exe. */
export function launchSpec(file, args, { platform = process.platform } = {}) {
  if (platform === 'win32') return { command: [file, ...args].map(quoteForCmd).join(' '), options: { shell: true, windowsHide: true } };
  return { file, args, options: { detached: true } }; // detached = its own process group, so the whole tree can be stopped
}

/** The command as a person would read it (for the dry run and for failure reports). */
export function describeCommand(file, args, { platform = process.platform } = {}) {
  const spec = launchSpec(file, args, { platform });
  return spec.command ?? [spec.file, ...spec.args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a))].join(' ');
}

export function childEnv(extra = {}) {
  return { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false', CLOUDFLARE_API_TOKEN: '', CLOUDFLARE_ACCOUNT_ID: '', FORCE_COLOR: '0', NO_COLOR: '1', ...extra };
}

/* ------------------------------------------------------------------ processes */

/** Stops a process AND everything it started. Never throws. */
export function killTree(child, { platform = process.platform } = {}) {
  if (!child?.pid) return;
  try {
    if (platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      return;
    }
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch (_) {
      child.kill('SIGTERM');
    }
    setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (_) {
        /* already gone */
      }
    }, 2000).unref();
  } catch (_) {
    /* nothing more can be done */
  }
}

const OUTPUT_KEEP = 64 * 1024;

/** Starts a process, remembering the tail of its output. `exited` resolves for exit AND for spawn errors. */
export function startProcess(file, args, { cwd, env, platform = process.platform } = {}) {
  const spec = launchSpec(file, args, { platform });
  const options = { ...spec.options, cwd, env, stdio: ['ignore', 'pipe', 'pipe'] };
  const child = spec.command ? spawn(spec.command, options) : spawn(spec.file, spec.args, options);
  let output = '';
  const keep = (chunk) => {
    output += chunk;
    if (output.length > OUTPUT_KEEP) output = output.slice(-OUTPUT_KEEP);
  };
  child.stdout?.on('data', keep);
  child.stderr?.on('data', keep);
  let exit = null;
  const exited = new Promise((resolve) => {
    child.on('error', (error) => {
      exit ??= { code: null, signal: null, error };
      resolve(exit);
    });
    child.on('close', (code, signal) => {
      exit ??= { code, signal, error: null };
      resolve(exit);
    });
  });
  return { child, exited, output: () => output, hasExited: () => exit !== null, kill: () => killTree(child, { platform }) };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs a process to completion, or stops it when `timeoutMs` passes. Resolves with { code, timedOut, output, error }. */
export async function runWithTimeout(file, args, { cwd, env, timeoutMs, platform = process.platform, onWait, onStart } = {}) {
  const proc = startProcess(file, args, { cwd, env, platform });
  onStart?.(proc);
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  const beat = onWait ? setInterval(onWait, 15_000) : null;
  beat?.unref?.();
  const result = await Promise.race([proc.exited, timeout]);
  clearTimeout(timer);
  if (beat) clearInterval(beat);
  if (result === 'timeout') {
    proc.kill();
    await Promise.race([proc.exited, sleep(3000)]);
    return { code: null, timedOut: true, output: proc.output(), error: null };
  }
  return { code: result.code, timedOut: false, output: proc.output(), error: result.error };
}

/** Polls a URL until it answers 2xx. Each request has its own limit, and a dead process fails fast. */
export async function waitForHttp(url, { readyMs, requestMs, intervalMs = 500, isAlive = () => true } = {}) {
  const deadline = Date.now() + readyMs;
  let attempts = 0;
  let last = 'no answer yet';
  while (Date.now() < deadline) {
    if (!isAlive()) throw new Error(`the process exited before it answered (${attempts} attempts; last: ${last})`);
    attempts += 1;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(Math.max(1, Math.min(requestMs, deadline - Date.now()))) });
      await response.arrayBuffer().catch(() => {});
      if (response.ok) return { attempts };
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error?.name === 'TimeoutError' ? `no answer within ${requestMs} ms` : String(error?.cause?.code ?? error?.code ?? error?.name ?? 'request failed');
    }
    await sleep(intervalMs);
  }
  throw new Error(`not ready after ${readyMs} ms (${attempts} attempts; last: ${last})`);
}

/** A free local port, so a leftover process or another program can never block the check. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/* ------------------------------------------------------------------ failure reports */

export class CheckFailure extends Error {
  constructor(title, { command = null, output = '', hints = [], cwd = null } = {}) {
    super(title);
    this.name = 'CheckFailure';
    this.command = command;
    this.output = output;
    this.hints = hints;
    this.cwd = cwd;
  }
}

const SECRET_SHAPES = [/vtr_(?:test|live|whsec)_[A-Za-z0-9_]+/g, /\bvtr1\.[A-Za-z0-9._-]+/g, /Bearer\s+\S+/gi];
export function redact(text) {
  return SECRET_SHAPES.reduce((t, pattern) => t.replace(pattern, '[redacted]'), String(text));
}

/** Plain-language hints for the usual causes, chosen from what actually happened. */
export function hintsFor({ stage, timedOut = false, output = '', spawnError = null, version = '' } = {}) {
  const hints = [];
  const text = `${output}\n${spawnError?.code ?? ''} ${spawnError?.message ?? ''}`;
  if (spawnError?.code === 'ENOENT') hints.push('npx could not be started. Install Node.js (it includes npx) and make sure it is on PATH.');
  if (spawnError?.code === 'EINVAL') hints.push('The system refused to start the command (EINVAL). Run the check from a normal Command Prompt or PowerShell window.');
  if (/EADDRINUSE|address already in use/i.test(text)) hints.push('The local port is already in use. Close other Wrangler or dev-server windows and run it again.');
  if (/ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNRESET|getaddrinfo|proxy|certificate|self.signed/i.test(text)) {
    hints.push('Looks like a network, proxy or certificate problem while fetching Wrangler from the npm registry. Check your connection and npm proxy settings (npm config get proxy), then try again.');
  }
  if (/EPERM|EACCES|EBUSY|operation not permitted/i.test(text)) hints.push('A file was locked or not permitted. Antivirus or a sync tool (OneDrive) can cause this. Retry, or exclude the temp folder from scanning.');
  if (timedOut && stage === 'version') {
    hints.push(`No answer in time. The first run downloads Wrangler and its runtime (a large download). Run  npx wrangler@${version} --version  by hand until it prints a version, then run this check again. Raise the limit with EMMY_CHECK_PROBE_MS.`);
  } else if (timedOut) {
    hints.push(`The "${stage}" step took too long and was stopped. Raise its limit with the EMMY_CHECK_*_MS variables (see scripts/wrangler-runner.mjs) if your machine is slow.`);
  }
  if (stage === 'start' && !timedOut) hints.push('Wrangler did not come up. Whatever it printed is shown above (it may have printed nothing). Try  npx wrangler@' + version + ' --version  and check that Node.js is a version Wrangler supports.');
  return hints;
}

export function formatFailure(error, { version = '', platform = process.platform } = {}) {
  const tail = String(error.output ?? '').trim();
  const clipped = tail.length > 3000 ? `...${tail.slice(-3000)}` : tail;
  const lines = ['', `FAILED: ${error.message}`, `  node ${process.version} on ${platform}, wrangler pinned at ${version}`];
  if (error.command) lines.push(`  command: ${redact(error.command)}`);
  if (error.cwd) lines.push(`  folder:  ${error.cwd}`);
  if (clipped) lines.push('  ----- last output -----', ...redact(clipped).split(/\r?\n/).map((l) => `  | ${l}`), '  ----- end of output -----');
  else lines.push('  (the command produced no output)');
  for (const hint of error.hints ?? []) lines.push(`  hint: ${hint}`);
  return lines.join('\n');
}

/* ------------------------------------------------------------------ the check itself */

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    console.error(`Could not remove the temporary folder ${dir} (${error?.code ?? 'error'}). It is safe to delete by hand.`);
  }
}

/**
 * Runs one local Wrangler check.
 *   prepare({ work, port }) -> { cwd, files: [{ path, content }], applyArgs|null, devArgs }   (pure)
 *   exercise({ base, timeouts }) -> { results: [{ name, ok, error? }], passLine(n), failLine(f, n) }
 * Returns the process exit code (0 = passed).
 */
export async function runCheck({ name, version, prepare, exercise, dryRun = false, timeouts = timeoutsFromEnv(), platform = process.platform }) {
  const port = await freePort();
  const shownWork = path.join(os.tmpdir(), `emmy-${name}-XXXXXX`);
  const plan = prepare({ work: shownWork, port });
  const npxArgs = (args) => ['--yes', `wrangler@${version}`, ...args];
  const versionArgs = npxArgs(['--version']);
  for (const args of [plan.applyArgs, plan.devArgs].filter(Boolean)) {
    if (args.includes('--remote') || args.some((a) => /VATAR_SECRET|SECRET|TOKEN/i.test(a))) throw new Error('this check must stay local and secret-free');
  }
  const applyArgs = plan.applyArgs ? npxArgs(plan.applyArgs) : null;
  const devArgs = npxArgs(plan.devArgs);

  if (dryRun) {
    console.log(JSON.stringify({ check: name, wrangler: version, platform, folder: plan.cwd, timeoutsMs: timeouts, commands: [versionArgs, applyArgs, devArgs].filter(Boolean).map((a) => describeCommand('npx', a, { platform })), note: 'nothing was started or written' }, null, 2));
    return 0;
  }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), `emmy-${name}-`));
  const real = prepare({ work, port });
  for (const dir of real.dirs ?? []) fs.mkdirSync(dir, { recursive: true });
  for (const file of real.files ?? []) fs.writeFileSync(file.path, file.content);
  const env = childEnv();
  const realApply = real.applyArgs ? npxArgs(real.applyArgs) : null;
  const realDev = npxArgs(real.devArgs);
  let dev = null;
  let current = null; // the step process running right now (version probe or migration)
  let finished = false;
  let code = 1;
  const started = Date.now();
  const elapsed = () => `${Math.round((Date.now() - started) / 1000)}s`;

  const cleanup = () => {
    current?.kill();
    dev?.kill();
    removeDir(work);
  };
  const fail = (error) => {
    console.error(formatFailure(error instanceof CheckFailure ? error : new CheckFailure(String(error?.message ?? error)), { version, platform }));
  };
  const watchdog = setTimeout(() => {
    if (finished) return;
    fail(new CheckFailure(`the whole check did not finish within ${Math.round(timeouts.totalMs / 1000)} seconds and was stopped`, { output: dev?.output() ?? '', cwd: real.cwd, hints: hintsFor({ stage: 'overall', timedOut: true }) }));
    cleanup();
    process.exit(1);
  }, timeouts.totalMs);
  watchdog.unref();
  const onSignal = () => {
    console.error('\nInterrupted. Stopping Wrangler and cleaning up...');
    cleanup();
    process.exit(130);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    console.log(`Wrangler ${version} (local only), working in ${work}`);
    const step = async (stage, args, timeoutMs, cwd) => {
      console.log(`[${elapsed()}] ${stage}...`);
      const r = await runWithTimeout('npx', args, { cwd, env, timeoutMs, platform, onStart: (p) => (current = p), onWait: () => console.log(`[${elapsed()}] still waiting for: ${stage}`) });
      if (r.timedOut || r.code !== 0 || r.error) {
        throw new CheckFailure(r.timedOut ? `"${stage}" timed out after ${Math.round(timeoutMs / 1000)} seconds` : `"${stage}" failed${r.code === null ? '' : ` (exit code ${r.code})`}`, {
          command: describeCommand('npx', args, { platform }),
          output: r.output,
          cwd,
          hints: hintsFor({ stage: stage === 'checking the Wrangler version' ? 'version' : stage, timedOut: r.timedOut, output: r.output, spawnError: r.error, version }),
        });
      }
      return r;
    };

    const probe = await step('checking the Wrangler version', versionArgs, timeouts.probeMs, real.cwd);
    if (!probe.output.includes(version)) {
      throw new CheckFailure(`Wrangler did not report the pinned version ${version}`, { command: describeCommand('npx', versionArgs, { platform }), output: probe.output, cwd: real.cwd, hints: ['The version is pinned in scripts/wrangler-version.mjs and is deliberately not upgraded by this check.'] });
    }
    if (realApply) await step('applying the migration to local D1', realApply, timeouts.applyMs, real.cwd);

    console.log(`[${elapsed()}] starting the local dev server on port ${port}...`);
    dev = startProcess('npx', realDev, { cwd: real.cwd, env, platform });
    const base = `http://127.0.0.1:${port}`;
    try {
      await waitForHttp(`${base}/`, { readyMs: timeouts.readyMs, requestMs: timeouts.requestMs, isAlive: () => !dev.hasExited() });
    } catch (error) {
      const out = dev.output();
      throw new CheckFailure(`the local dev server did not become ready: ${error.message}`, { command: describeCommand('npx', realDev, { platform }), output: out, cwd: real.cwd, hints: hintsFor({ stage: 'start', output: out, version }) });
    }
    console.log(`[${elapsed()}] ready, running the checks...`);

    let outcome;
    try {
      outcome = await exercise({ base, timeouts });
    } catch (error) {
      if (error instanceof CheckFailure && !error.output) error.output = dev.output();
      throw error;
    }
    const { results } = outcome;
    for (const r of results) console.log(`${r.ok ? 'ok     ' : 'FAILED '} ${r.name}${r.ok ? '' : `\n         ${r.error}`}`);
    const failed = results.filter((r) => !r.ok).length;
    console.log(failed === 0 ? `\n${outcome.passLine(results.length)}` : `\n${outcome.failLine(failed, results.length)}`);
    code = failed === 0 ? 0 : 1;
  } catch (error) {
    fail(error);
    code = 1;
  } finally {
    finished = true;
    clearTimeout(watchdog);
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    dev?.kill();
    if (dev) await Promise.race([dev.exited, sleep(3000)]);
    removeDir(work);
  }
  return code;
}
