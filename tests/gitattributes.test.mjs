// The line endings some game tests require (CRLF in index.html, style.css and main.js; LF in
// BootScene.js) are pinned in the repository's .gitattributes, so a checkout on any machine (a Windows
// PC, a Mac, Cloudflare's Linux build) writes the same bytes.
//
// Real: the repository's .gitattributes and the real files on disk; where this folder is a Git
// checkout, Git itself is asked what it will do with each file. Nothing is faked.
//
// If this fails on Cloudflare but the game tests pass on your PC, the checkout did not apply the rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Each file whose line endings a game test checks, and the ending that test requires.
const REQUIRED = [
  { file: 'games/emmy-hustle/index.html', eol: 'crlf', test: 'bootScreenMarkup.test.js' },
  { file: 'games/emmy-hustle/src/style.css', eol: 'crlf', test: 'bootScreenMarkup.test.js, introStyles.test.js' },
  { file: 'games/emmy-hustle/src/main.js', eol: 'crlf', test: 'audioWiring.test.js' },
  { file: 'games/emmy-hustle/src/scenes/BootScene.js', eol: 'lf', test: 'bootScreenMarkup.test.js' },
];

const rules = new Map(); // exact path -> array of attribute tokens
for (const line of (await fs.readFile(path.join(ROOT, '.gitattributes'), 'utf8')).split(/\r?\n/)) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) continue;
  const [pattern, ...attrs] = trimmed.split(/\s+/);
  rules.set(pattern, [...(rules.get(pattern) ?? []), ...attrs]);
}

test('gitattributes: every file a game test requires a line ending for has an exact-path "text eol=..." rule', () => {
  for (const { file, eol, test: who } of REQUIRED) {
    const attrs = rules.get(file);
    assert.ok(attrs, `${file} (needed by ${who}) has no rule in .gitattributes`);
    assert.ok(attrs.includes('text'), `${file}: must be marked "text"`);
    assert.ok(attrs.includes(`eol=${eol}`), `${file}: must say eol=${eol}`);
    for (const bad of ['-text', 'binary', '-eol', '!eol', '!text']) assert.ok(!attrs.includes(bad), `${file}: must not use ${bad}`);
    assert.equal(attrs.filter((a) => a.startsWith('eol=')).length, 1, `${file}: exactly one eol rule`);
  }
});

test('gitattributes: the rules name real files (a typo in a path would silently protect nothing)', async () => {
  for (const { file } of REQUIRED) await fs.access(path.join(ROOT, file));
  for (const pattern of rules.keys()) assert.ok(!/[*?[]/.test(pattern), `${pattern}: rules are exact paths, so each one can be checked`);
});

test('gitattributes: the files in this checkout really have the required line endings', async () => {
  for (const { file, eol } of REQUIRED) {
    const raw = await fs.readFile(path.join(ROOT, file), 'utf8');
    const lf = (raw.match(/\n/g) ?? []).length;
    const crlf = (raw.match(/\r\n/g) ?? []).length;
    const strayCr = raw.replace(/\r\n/g, '').includes('\r');
    assert.ok(lf > 0, `${file} has lines`);
    assert.equal(strayCr, false, `${file}: stray carriage returns`);
    if (eol === 'crlf') assert.equal(crlf, lf, `${file} must be CRLF throughout, but ${lf - crlf} of ${lf} lines end in LF only: this checkout did not apply .gitattributes`);
    else assert.equal(crlf, 0, `${file} must be LF, but ${crlf} lines end in CRLF: this checkout did not apply .gitattributes`);
  }
});

// Ask Git itself, when this folder is the top of a Git checkout and git is installed.
async function gitTopLevel() {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return (await fs.realpath(top)) === (await fs.realpath(ROOT)) ? top : null;
  } catch {
    return null;
  }
}
const inGit = await gitTopLevel();

test('gitattributes: Git itself resolves text + the right eol for each file', { skip: !inGit && 'not a Git checkout of this repository' }, () => {
  const out = execFileSync('git', ['check-attr', 'text', 'eol', '--', ...REQUIRED.map((r) => r.file)], { cwd: ROOT, encoding: 'utf8' });
  const got = new Map();
  for (const line of out.split(/\r?\n/).filter(Boolean)) {
    const [, file, name, value] = /^(.*): (text|eol): (.*)$/.exec(line) ?? [];
    got.set(`${file}|${name}`, value);
  }
  for (const { file, eol } of REQUIRED) {
    assert.equal(got.get(`${file}|text`), 'set', `${file}: git sees text`);
    assert.equal(got.get(`${file}|eol`), eol, `${file}: git sees eol=${eol}`);
  }
});
