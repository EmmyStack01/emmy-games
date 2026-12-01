// Stage 5: the release build is a separate command that refuses to build while any audio file is
// missing or unapproved. The ordinary build stays as it was, because the root build (and a
// Cloudflare deploy) runs "npm run build" and must keep working while audio is still awaiting approval.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scripts = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts;

test('[source] "npm run build" is still the plain Vite build, with no audio check', () => {
  assert.equal(scripts.build, 'vite build');
});

test('[source] "npm run build:release" runs the strict audio check first, then the Vite build', () => {
  const steps = scripts['build:release'].split('&&').map((step) => step.trim());
  assert.deepEqual(steps, ['npm run audio:check -- --strict', 'vite build']);
});

test('[source] the strict check exists and the audio:check script runs the audio tool\'s check command', () => {
  assert.equal(scripts['audio:check'], 'node tools/audio-tool.mjs check');
});

test('[source] the root build does not call the release build', () => {
  const rootDir = path.resolve(ROOT, '..', '..');
  const orchestrator = path.join(rootDir, 'scripts', 'lib', 'orchestrator.mjs');
  if (!fs.existsSync(orchestrator)) return; // the game is being tested on its own
  assert.doesNotMatch(fs.readFileSync(orchestrator, 'utf8'), /build:release/);
});
