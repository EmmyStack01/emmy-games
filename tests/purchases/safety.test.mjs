// Repository-level guarantees for the purchase backend: no secrets in Git or the built game, no Wrangler
// file (dashboard bindings only, by decision), and nothing in the game, saves, art or audio touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SECRET_SHAPES = [/vtr_(test|live)_[A-Za-z0-9]{16,}/, /vtr_whsec_(test|live)_[A-Za-z0-9]{16,}/, /Bearer\s+vtr_/];

async function* walk(dir) {
  let entries = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (_) {
    return;
  }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(full);
    else yield full;
  }
}
const TEXT = /\.(js|mjs|cjs|json|html|css|md|txt|sql|toml|jsonc|yml|yaml|map|svg)$|(^|\/)_headers$|(^|\/)\.[a-z]+$/i;

test('no Vatar secret appears in the repository source, the game, the portal, the docs or any built output', async () => {
  const roots = ['functions', 'migrations', 'scripts', 'docs', 'portal', 'games', 'dist', 'README.md', 'package.json'];
  let scanned = 0;
  for (const r of roots) {
    const full = path.join(ROOT, r);
    const stat = await fs.stat(full).catch(() => null);
    if (!stat) continue;
    const files = stat.isDirectory() ? walk(full) : [full];
    for await (const file of files) {
      if (!TEXT.test(file) || /[\\/]node_modules[\\/]/.test(file)) continue;
      const text = await fs.readFile(file, 'utf8').catch(() => '');
      scanned += 1;
      for (const shape of SECRET_SHAPES) assert.ok(!shape.test(text), `${path.relative(ROOT, file)} contains something shaped like a Vatar secret`);
    }
  }
  assert.ok(scanned > 20, 'the scan really looked at files');
});

test('the browser side never reads a Vatar secret: no VITE_ variable and no secret name in game code or the portal', async () => {
  for (const dir of ['games', 'portal']) {
    for await (const file of walk(path.join(ROOT, dir))) {
      if (!/\.(js|mjs|html|json)$/.test(file) || /[\\/]node_modules[\\/]|[\\/]dist[\\/]/.test(file) || /[\\/]tests[\\/]/.test(file)) continue;
      const text = await fs.readFile(file, 'utf8');
      assert.ok(!/VITE_VATAR/.test(text), `${path.relative(ROOT, file)} reads a VITE_VATAR variable`);
      assert.ok(!/VATAR_SECRET/.test(text), `${path.relative(ROOT, file)} names the server secret`);
    }
  }
});

test('the server code takes its secret only from the environment and never from import.meta.env or a literal', async () => {
  for await (const file of walk(path.join(ROOT, 'functions'))) {
    const text = await fs.readFile(file, 'utf8');
    assert.ok(!/import\.meta\.env|VITE_/.test(text), `${file}`);
    assert.ok(!/console\.\w+\([^)]*(secret|session)\b/i.test(text), `${path.relative(ROOT, file)} logs something named secret or session`);
  }
});

test('Git ignores local secret files, and there is no Wrangler configuration file (dashboard bindings only, by decision)', async () => {
  const ignore = await fs.readFile(path.join(ROOT, '.gitignore'), 'utf8');
  assert.match(ignore, /^\.dev\.vars\*?$/m);
  assert.match(ignore, /^\.wrangler\/?$/m);
  for (const name of ['wrangler.toml', 'wrangler.json', 'wrangler.jsonc']) {
    await assert.rejects(fs.access(path.join(ROOT, name)), `${name} must not exist without approval`);
  }
});

test('the purchase backend is self-contained: it does not import from, or mention the keys of, the game or its save system', async () => {
  for await (const file of walk(path.join(ROOT, 'functions'))) {
    const text = await fs.readFile(file, 'utf8');
    assert.ok(!/from\s+['"][^'"]*(games|portal)\//.test(text), `${file} imports game code`);
    assert.ok(!/emmys-hustle:save|localStorage/.test(text), `${file} touches the save system`);
  }
});

test('Pages Functions routes are exactly the two documented endpoints (helpers live in _lib and export no handlers)', async () => {
  const routes = [];
  for await (const file of walk(path.join(ROOT, 'functions'))) {
    const text = await fs.readFile(file, 'utf8');
    if (/export\s+(const|async function|function)\s+onRequest/.test(text)) routes.push(path.relative(path.join(ROOT, 'functions'), file).split(path.sep).join('/'));
  }
  assert.deepEqual(routes.sort(), ['api/purchases/claim.js', 'api/purchases/owned.js']);
});

test('the Vatar client calls only endpoints that Vatar documents', async () => {
  const text = await fs.readFile(path.join(ROOT, 'functions', '_lib', 'vatar.js'), 'utf8');
  const paths = [...text.matchAll(/path:\s*[`'"]([^`'"]+)[`'"]/g)].map((m) => m[1].replace(/\$\{[^}]+\}/g, '{id}').replace(/\{id\}/, '{id}'));
  assert.deepEqual(paths.sort(), ['/purchases/{id}', '/purchases/{id}/deliver', '/session/verify']);
  assert.match(text, /lagoslife\.app|VATAR_API_BASE/);
});
