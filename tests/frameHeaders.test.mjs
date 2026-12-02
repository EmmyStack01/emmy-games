// Checks of portal/_headers, the Cloudflare Pages header rules that let Vatar frame Emmy's Hustle,
// and of how the root build carries that file into dist/.
//
// Real: the portal/_headers file in this repository, and the real build orchestrator (runBuild) from
// scripts/lib, run on a throw-away fixture repository (tests/helpers/fixture.mjs) that is given a copy of
// the real _headers. Fake: the games' own builds (the fixture games just write a tiny dist). So this
// proves the real build code puts the real file at dist/_headers; it does not run Vite.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isExcludedName } from '../scripts/lib/fsutil.mjs';
import { build, cleanup, makeFixture, write } from './helpers/fixture.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HEADERS_FILE = path.join(ROOT, 'portal', '_headers');

// The seven origins Vatar documents, and the exact policy approved for the game.
const VATAR_ORIGINS = [
  'https://vatarverse.com',
  'https://www.vatarverse.com',
  'https://lagoslife.app',
  'https://www.lagoslife.app',
  'https://naijalife.app',
  'https://www.naijalife.app',
  'https://lagoslife.eliysites.com',
];
const APPROVED_POLICY =
  'frame-ancestors https://vatarverse.com https://www.vatarverse.com https://lagoslife.app https://www.lagoslife.app https://naijalife.app https://www.naijalife.app https://lagoslife.eliysites.com';
const GAME_PATHS = ['/emmy-hustle/', '/emmy-hustle/*'];

const text = await fs.readFile(HEADERS_FILE, 'utf8');
const lines = text.split(/\r?\n/);
const code = lines.filter((line) => !line.trim().startsWith('#')); // the file without its comments

// The file format: a non-indented line starts a rule (a path); indented "Name: value" lines are its headers.
function parseRules() {
  const rules = [];
  for (const line of code) {
    if (!line.trim()) continue;
    if (/^\s/.test(line)) {
      const [name, ...rest] = line.trim().split(':');
      rules.at(-1).headers.push({ name: name.trim(), value: rest.join(':').trim() });
    } else {
      rules.push({ path: line.trim(), headers: [] });
    }
  }
  return rules;
}
const rules = parseRules();
const cspOf = (rule) => rule.headers.filter((h) => h.name.toLowerCase() === 'content-security-policy');
const ruleFor = (p) => rules.find((r) => r.path === p);

/* ------------------------------------------------------------ the rules */

test('frame headers: both /emmy-hustle/ and /emmy-hustle/* are covered, and nothing else is', () => {
  assert.deepEqual(rules.map((r) => r.path).sort(), [...GAME_PATHS].sort());
  assert.equal(new Set(rules.map((r) => r.path)).size, rules.length, 'no rule is repeated');
});

test('frame headers: each of the two rules carries the exact approved policy, once', () => {
  for (const p of GAME_PATHS) {
    const csp = cspOf(ruleFor(p));
    assert.equal(csp.length, 1, `${p}: exactly one Content-Security-Policy`);
    assert.equal(csp[0].value, APPROVED_POLICY, `${p}: the exact approved policy`);
  }
});

test('frame headers: the approved policy is exactly frame-ancestors plus the seven documented Vatar origins', () => {
  assert.equal(APPROVED_POLICY, `frame-ancestors ${VATAR_ORIGINS.join(' ')}`, 'the constant above matches the documented list');
  for (const p of GAME_PATHS) {
    const [directive, ...sources] = cspOf(ruleFor(p))[0].value.split(/\s+/);
    assert.equal(directive, 'frame-ancestors');
    assert.deepEqual(sources, VATAR_ORIGINS, `${p}: all seven origins, no more, no fewer`);
    for (const origin of VATAR_ORIGINS) assert.ok(sources.includes(origin), `${p}: ${origin}`);
  }
  assert.equal(VATAR_ORIGINS.length, 7);
});

test('frame headers: no wildcard origin (or any other loose source) is used', () => {
  const headerLines = code.filter((line) => /^\s/.test(line)); // header lines only: the path /emmy-hustle/* legitimately has a splat
  assert.doesNotMatch(headerLines.join('\n'), /\*/, 'no * in any header value');
  for (const p of GAME_PATHS) {
    const value = cspOf(ruleFor(p))[0].value;
    assert.doesNotMatch(value, /\*|'none'|'self'|\bdata:|\bblob:|\bhttp:|\bhttps:(?!\/\/)/, `${p}: only explicit https origins`);
    assert.doesNotMatch(value, /;/, `${p}: frame-ancestors is the only directive, so nothing else is restricted`);
  }
});

test('frame headers: the two rules stay identical, so a request matching both (values joined by a comma) means the same policy twice', () => {
  assert.equal(cspOf(ruleFor('/emmy-hustle/'))[0].value, cspOf(ruleFor('/emmy-hustle/*'))[0].value);
});

test('frame headers: no X-Frame-Options anywhere, so no DENY or SAMEORIGIN can conflict with Vatar', () => {
  assert.doesNotMatch(code.join('\n'), /x-frame-options/i);
  for (const rule of rules) assert.ok(!rule.headers.some((h) => h.name.toLowerCase() === 'x-frame-options'), rule.path);
});

test('frame headers: within Cloudflare Pages limits (100 rules, 2,000 characters per line)', () => {
  assert.ok(rules.length <= 100);
  for (const line of lines) assert.ok(line.length <= 2000, `line too long: ${line.slice(0, 40)}...`);
});

test('frame headers: _headers is not inside the game folder, where Pages would never read it', async () => {
  const game = path.join(ROOT, 'games', 'emmy-hustle');
  for (const rel of ['public/_headers', '_headers']) {
    await assert.rejects(fs.access(path.join(game, rel)), `${rel} inside the game would end up in dist/emmy-hustle/ and be ignored`);
  }
});

/* ------------------------------------------- the root build copies it */

const exists = (p) => fs.access(p).then(() => true, () => false);

// A fixture repository (fake game "emmy-hustle", the real build code) whose portal also holds a copy of the
// REAL portal/_headers, exactly as the real repository's portal does.
async function buildWithRealHeaders({ published }) {
  const fixture = await makeFixture({ games: [{ slug: 'emmy-hustle' }], published });
  await write(path.join(fixture.root, 'portal', '_headers'), text);
  const result = await build(fixture);
  return { fixture, result };
}

test('frame headers: the build does not treat _headers as a hidden or junk file to drop', () => {
  assert.equal(isExcludedName('_headers'), false);
});

test('frame headers: the root build copies _headers, unchanged, to the ROOT of dist/ (game published)', async () => {
  const { fixture, result } = await buildWithRealHeaders({ published: ['emmy-hustle'] });
  try {
    assert.equal(result.ok, true, result.log);
    assert.deepEqual(result.selected, ['emmy-hustle']);
    assert.equal(await fs.readFile(path.join(fixture.dist, '_headers'), 'utf8'), text, 'dist/_headers is byte-for-byte the real file');
    assert.equal(await exists(path.join(fixture.dist, 'emmy-hustle', '_headers')), false, 'and nothing is buried in the game folder');
    assert.match(await fs.readFile(path.join(fixture.dist, 'emmy-hustle', 'index.html'), 'utf8'), /game emmy-hustle/, 'the game itself is published');
    // the only _headers anywhere in dist/ is the one at the root
    const found = [];
    const walk = async (dir, rel = '') => {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) await walk(path.join(dir, entry.name), childRel);
        else if (entry.name === '_headers') found.push(childRel);
      }
    };
    await walk(fixture.dist);
    assert.deepEqual(found, ['_headers']);
  } finally {
    await cleanup(fixture);
  }
});

test('frame headers: the same holds while the game is NOT published (the placeholder page): still dist/_headers at the root', async () => {
  const { fixture, result } = await buildWithRealHeaders({ published: [] });
  try {
    assert.equal(result.ok, true, result.log);
    assert.equal(await fs.readFile(path.join(fixture.dist, '_headers'), 'utf8'), text);
    assert.equal(await exists(path.join(fixture.dist, 'emmy-hustle', '_headers')), false);
  } finally {
    await cleanup(fixture);
  }
});
