// Guards for the start-up work (loading screen + intro). These read the SOURCE files, so they
// keep protecting the rules in later stages as new files appear:
//   - player saves are started once (in BootScene) and never touched by start-up screens
//   - the pure start-up modules stay pure
//   - GameScene does not depend on the start-up code
//   - ?skipintro can only ever be enabled by a development build

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const rel = (file) => path.relative(SRC, file).split(path.sep).join('/');

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return entry.name.endsWith('.js') ? [full] : [];
  });
}

// Source text without comments (comments may legitimately mention these words).
const code = (file) =>
  fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

const allFiles = walk(SRC);
const startupFiles = allFiles.filter((f) => rel(f).startsWith('startup/'));

// Files added in later stages. They are checked automatically as soon as they exist.
const LATER_STAGE_FILES = ['scenes/IntroScene.js', 'ui/IntroScreen.js', 'ui/BootScreen.js']
  .map((r) => path.join(SRC, r))
  .filter((f) => fs.existsSync(f));

test('the save system is started in exactly one place: BootScene', () => {
  const callers = allFiles
    .filter((f) => rel(f) !== 'state/saveSystem.js')
    .filter((f) => /\bstartSaveSystem\s*\(/.test(code(f)))
    .map(rel);
  assert.deepEqual(callers, ['scenes/BootScene.js']);
});

test('start-up modules are pure: no Phaser, no browser globals, no clock, no timers', () => {
  assert.ok(startupFiles.length >= 6, 'expected the start-up modules to exist');
  const forbidden = /\b(document|window|navigator|localStorage|sessionStorage|Date\.now|performance\.now|setTimeout|setInterval|requestAnimationFrame|Math\.random)\b|\bphaser\b/i;
  for (const file of startupFiles) {
    assert.doesNotMatch(code(file), forbidden, `${rel(file)} must stay pure`);
  }
});

test('start-up modules only import each other (nothing from the rest of the game)', () => {
  for (const file of startupFiles) {
    for (const match of code(file).matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      assert.match(match[1], /^\.\/[A-Za-z]+\.js$/, `${rel(file)} imports ${match[1]}`);
    }
  }
});

test('start-up code never changes saves or storage', () => {
  const forbidden = /\b(hydrate|startSaveSystem|snapshotProgress|markDirty|flush|setItem|removeItem)\s*\(|\blocalStorage\b/;
  for (const file of [...startupFiles, ...LATER_STAGE_FILES]) {
    assert.doesNotMatch(code(file), forbidden, `${rel(file)} must not touch saves`);
  }
});

test('start-up screens do not use the game state at all (no money, coins or missions)', () => {
  for (const file of LATER_STAGE_FILES) {
    assert.doesNotMatch(code(file), /state\/GameState|gameState/, `${rel(file)} must not read or write game state`);
  }
});

test('GameScene stays independent of the start-up code', () => {
  assert.doesNotMatch(code(path.join(SRC, 'scenes/GameScene.js')), /startup\//);
});

test('?skipintro is only ever enabled with the development-build flag', () => {
  const callers = allFiles
    .filter((f) => !rel(f).startsWith('startup/'))
    .flatMap((f) => [...code(f).matchAll(/isSkipIntroEnabled\s*\(([^)]*)\)/g)].map((m) => ({ file: rel(f), args: m[1] })));
  for (const { file, args } of callers) {
    assert.match(args, /isDev\s*:\s*import\.meta\.env\.DEV\b/, `${file} must pass isDev: import.meta.env.DEV`);
  }
});
