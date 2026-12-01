// Stage 5: the audio asset register and the command-line audio tool (tools/audio-tool.mjs).
//
// The register part checks the REAL project: every audio file that exists must be an expected game
// file, be OGG Vorbis, and be recorded with its licence. The tool part runs the real tool against a
// temporary project with synthetic sounds; the import tests need ffmpeg and are skipped (and
// reported as skipped) on a machine that does not have it.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { audioAssets } from '../src/audio/cues.js';
import {
  parseArgs, readRegister, checkAssets, importAsset, approveAsset, isOggVorbis, ffmpegAvailable,
  REQUIRED_FIELDS, LEGAL_FIELDS, STATUSES, KENNEY_PACKS,
} from '../tools/audio-tool.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const assets = audioAssets();
const HAVE_FFMPEG = ffmpegAvailable();
const isTodo = (v) => v === undefined || v === null || String(v).trim() === '' || /^todo/i.test(String(v));
const walk = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)])) : []);

/* ------------------------------------------------------ the real project's register */

describe('the project register', () => {
  const register = readRegister(ROOT);

  test('has exactly one entry per game audio key, with a valid status', () => {
    assert.equal(register.version, 1);
    assert.deepEqual(Object.keys(register.entries).sort(), assets.map((a) => a.key).sort());
    for (const [key, entry] of Object.entries(register.entries)) {
      assert.equal(entry.key, key);
      assert.ok(STATUSES.includes(entry.status), `${key}: status ${entry.status}`);
    }
  });

  test('every audio file in the project is an expected game file, is OGG Vorbis, and is registered with its licence', () => {
    const files = walk(path.join(ROOT, 'public', 'assets', 'audio')).filter((f) => !f.endsWith('.gitkeep'));
    const expected = new Map(assets.map((a) => [path.join(ROOT, 'public', a.path), a]));
    for (const file of files) {
      const rel = path.relative(ROOT, file);
      const asset = expected.get(file);
      assert.ok(asset, `${rel} is not one of the game's audio files (names are fixed by the cue table)`);
      assert.ok(isOggVorbis(file), `${rel} is not OGG Vorbis`);
      const entry = register.entries[asset.key];
      assert.ok(['candidate', 'approved'].includes(entry.status), `${rel} is in the project but its register status is '${entry.status}'`);
      assert.equal(entry.file, asset.path);
      for (const field of ['assetName', 'creator', 'sourceUrl', 'licenceName']) assert.ok(!isTodo(entry[field]), `${asset.key}: ${field} is missing`);
    }
  });

  test('an approved entry has every licence field filled in, its legal questions answered separately, and its evidence on disk', () => {
    for (const entry of Object.values(register.entries).filter((e) => e.status === 'approved')) {
      for (const f of REQUIRED_FIELDS) assert.ok(!isTodo(entry[f]), `${entry.key}: ${f}`);
      for (const f of LEGAL_FIELDS) assert.ok(!isTodo(entry.legal?.[f]), `${entry.key}: legal.${f}`);
      assert.ok(!isTodo(entry.approvedBy) && !isTodo(entry.approvedOn));
      assert.ok(fs.existsSync(path.join(ROOT, entry.licenceEvidence)), `${entry.key}: evidence file missing`);
      assert.ok(fs.existsSync(path.join(ROOT, 'public', entry.file)), `${entry.key}: file missing`);
    }
  });

  test('anything awaiting a file says so, and nothing awaiting has a file', () => {
    for (const entry of Object.values(register.entries).filter((e) => e.status === 'awaiting')) {
      assert.equal(entry.file, null);
      assert.ok(!fs.existsSync(path.join(ROOT, 'public', assets.find((a) => a.key === entry.key).path)), `${entry.key} has a file but is still marked awaiting`);
    }
  });

  test('no placeholder or stand-in sound is in the project', () => {
    const names = walk(ROOT).filter((f) => !f.includes('node_modules') && !f.includes(`${path.sep}dist${path.sep}`) && /\.(ogg|mp3|wav|m4a)$/i.test(f)).map((f) => path.basename(f));
    for (const name of names) assert.doesNotMatch(name, /placeholder|temp|test|dummy|fake/i, name);
  });
});

/* --------------------------------------------------------------------- the tool */

function tempProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'emmy-audio-'));
  fs.mkdirSync(path.join(root, 'audio-register'), { recursive: true });
  // A fresh project: the real register's keys, every one still awaiting (the real register now holds imported files).
  const real = readRegister(ROOT);
  const fresh = { ...real, entries: Object.fromEntries(Object.keys(real.entries).map((key) => [key, { key, file: null, status: 'awaiting' }])) };
  fs.writeFileSync(path.join(root, 'audio-register', 'audio-register.json'), `${JSON.stringify(fresh, null, 2)}\n`);
  return root;
}
// A minimal mono 16-bit 48 kHz WAV: silence, a decaying 1.3 kHz blip, silence.
function blipWav(file, { leadSeconds = 0.12, blipSeconds = 0.3, amplitude = 0.35, channels = 1, seconds } = {}) {
  const rate = 48000;
  const total = Math.round((seconds ?? leadSeconds + blipSeconds + 0.2) * rate);
  const lead = Math.round(leadSeconds * rate);
  const data = Buffer.alloc(total * channels * 2);
  for (let i = 0; i < total; i += 1) {
    const t = (i - lead) / rate;
    const v = seconds ? amplitude * Math.sin(2 * Math.PI * 330 * i / rate) : (i >= lead && t < blipSeconds ? amplitude * Math.sin(2 * Math.PI * 1318 * t) * Math.exp(-t * 14) : 0);
    for (let c = 0; c < channels; c += 1) data.writeInt16LE(Math.round(v * 32767), (i * channels + c) * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * channels * 2, 28); header.writeUInt16LE(channels * 2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([header, data]));
}
function peak(file) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
  return Number(/max_volume:\s*(-?[\d.]+) dB/.exec(r.stderr)[1]);
}

describe('the audio tool', () => {
  test('parses flags and values', () => {
    assert.deepEqual(parseArgs(['--key', 'sfx-ui-tap', '--strict', '--by', 'A B', 'extra']), { _: ['extra'], key: 'sfx-ui-tap', strict: true, by: 'A B' });
  });

  test('check reports what is awaiting, what is unregistered and what is not OGG, and strict fails on anything not approved', () => {
    const root = tempProject();
    const reg = readRegister(root);
    let result = checkAssets(assets, { root });
    assert.equal(result.awaiting.length, 9);
    assert.equal(result.ok, true, 'nothing present is not a problem in normal mode');
    assert.equal(checkAssets(assets, { root, strict: true }).ok, false, 'strict needs every file approved');

    const tap = assets.find((a) => a.key === 'sfx-ui-tap');
    fs.mkdirSync(path.dirname(path.join(root, 'public', tap.path)), { recursive: true });
    fs.writeFileSync(path.join(root, 'public', tap.path), 'not audio at all');
    result = checkAssets(assets, { root });
    assert.equal(result.rows.find((r) => r.key === 'sfx-ui-tap').state, 'NOT OGG VORBIS');
    assert.equal(result.ok, false);

    fs.writeFileSync(path.join(root, 'public', tap.path), Buffer.concat([Buffer.from('OggS'), Buffer.alloc(24), Buffer.from('\x01vorbis', 'latin1'), Buffer.alloc(20)]));
    result = checkAssets(assets, { root });
    assert.equal(result.rows.find((r) => r.key === 'sfx-ui-tap').state, 'file present, NOT REGISTERED');
    assert.equal(result.ok, false);

    reg.entries['sfx-ui-tap'].status = 'candidate';
    fs.writeFileSync(path.join(root, 'audio-register', 'audio-register.json'), JSON.stringify(reg));
    assert.equal(checkAssets(assets, { root }).rows.find((r) => r.key === 'sfx-ui-tap').state, 'candidate');
    assert.equal(checkAssets(assets, { root }).ok, true);
  });

  test('uses no network and no packages, and is wired up as three npm scripts', () => {
    const source = fs.readFileSync(path.join(ROOT, 'tools', 'audio-tool.mjs'), 'utf8');
    const imports = [...source.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
    for (const spec of imports) assert.match(spec, /^node:/, `only built-in modules: ${spec}`);
    assert.doesNotMatch(source, /fetch\(|https?\.request|XMLHttpRequest|require\(/);
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.deepEqual([pkg.scripts['audio:check'], pkg.scripts['audio:import'], pkg.scripts['audio:approve']], ['node tools/audio-tool.mjs check', 'node tools/audio-tool.mjs import', 'node tools/audio-tool.mjs approve']);
    assert.deepEqual(Object.keys(pkg.dependencies), ['phaser']);
    assert.deepEqual(Object.keys(pkg.devDependencies), ['vite']);
  });

  test('imports and approvals refuse bad input before touching anything', () => {
    const root = tempProject();
    assert.throws(() => importAsset(assets, { key: 'sfx-nope', from: __filename0(), root }), /not a game audio key/);
    assert.throws(() => importAsset(assets, { key: 'sfx-ui-tap', from: path.join(root, 'missing.wav'), root }), /Source file not found/);
    assert.throws(() => approveAsset(assets, { key: 'sfx-ui-tap', by: 'A', root }), /no file registered yet/);
    assert.throws(() => approveAsset(assets, { key: 'sfx-ui-tap', by: '', root }), /Say who is approving/);
    assert.ok(Object.keys(KENNEY_PACKS).includes('ui-audio'));
  });

  const skip = HAVE_FFMPEG ? false : 'ffmpeg is not installed on this machine';

  test('imports a Kenney effect: trimmed, mono, near -3 dBFS, OGG Vorbis, registered as a candidate with the CC0 facts', { skip }, () => {
    const root = tempProject();
    const src = path.join(root, 'click_001.wav');
    blipWav(src);
    const evidence = path.join(root, 'ui-audio-page.png');
    fs.writeFileSync(evidence, 'screenshot bytes');
    const r = importAsset(assets, { key: 'sfx-ui-tap', from: src, kenney: 'ui-audio', evidence, root });
    assert.ok(isOggVorbis(r.out));
    assert.equal(r.info.channels, 1);
    assert.ok(r.info.seconds < 0.5, `trimmed to ${r.info.seconds}s`);
    assert.ok(r.sizeKb < 30);
    const p = peak(r.out);
    assert.ok(p > -3.6 && p < -2.4, `peak ${p} dBFS`);
    assert.equal(r.entry.status, 'candidate');
    assert.equal(r.entry.creator, 'Kenney (kenney.nl)');
    assert.equal(r.entry.sourceUrl, 'https://kenney.nl/assets/ui-audio');
    assert.match(r.entry.licenceName, /CC0 1\.0/);
    assert.equal(r.entry.attribution, 'none required');
    assert.equal(r.entry.aiGenerated, false);
    assert.ok(fs.existsSync(path.join(root, r.entry.licenceEvidence)));
    assert.ok(fs.existsSync(path.join(root, 'audio-register', 'evidence', 'sfx-ui-tap', 'original-click_001.wav')), 'the untouched original is kept');
    assert.equal(fs.readdirSync(path.join(root, 'audio-register')).filter((n) => n.startsWith('.work-')).length, 0, 'no temp files left');
    assert.equal(checkAssets(assets, { root }).rows.find((x) => x.key === 'sfx-ui-tap').state, 'candidate');

    assert.throws(() => approveAsset(assets, { key: 'sfx-ui-tap', root }), /Say who is approving/);
    const approved = approveAsset(assets, { key: 'sfx-ui-tap', by: 'The Developer', root, today: '2026-12-01' });
    assert.deepEqual([approved.status, approved.approvedBy, approved.approvedOn], ['approved', 'The Developer', '2026-12-01']);
    assert.equal(readRegister(root).entries['sfx-ui-tap'].status, 'approved');
  });

  test('without licence evidence an import stays a candidate and cannot be approved', { skip }, () => {
    const root = tempProject();
    const src = path.join(root, 'a.wav');
    blipWav(src);
    importAsset(assets, { key: 'sfx-coin-01', from: src, kenney: 'rpg-audio', root });
    assert.throws(() => approveAsset(assets, { key: 'sfx-coin-01', by: 'A', root }), /licenceEvidence/);
    assert.equal(readRegister(root).entries['sfx-coin-01'].status, 'candidate');
  });

  test('a pack whose licence was not checked is refused, and a manual import has to be filled in before approval', { skip }, () => {
    const root = tempProject();
    const src = path.join(root, 'a.wav');
    blipWav(src);
    assert.throws(() => importAsset(assets, { key: 'sfx-coin-02', from: src, kenney: 'some-other-pack', root }), /not a pack whose CC0 licence has been checked/);
    importAsset(assets, { key: 'sfx-coin-02', from: src, root });
    assert.throws(() => approveAsset(assets, { key: 'sfx-coin-02', by: 'A', root }), /creator.*sourceUrl.*licenceName/s);
  });

  test('an AI-generated import must have its separate legal questions answered before approval', { skip }, () => {
    const root = tempProject();
    const src = path.join(root, 'a.wav');
    blipWav(src);
    const evidence = path.join(root, 'plan.png');
    fs.writeFileSync(evidence, 'x');
    importAsset(assets, { key: 'sfx-mission-complete', from: src, ai: true, creator: 'Stable Audio', source: 'https://stableaudio.com/', licence: 'Terms of Service effective 2026-09-30', 'licence-url': 'https://stability.ai/terms-of-service', 'commercial-use': 'yes, per licensing article', attribution: 'none stated', restrictions: 'no implying human-made; do not remove provenance markings', modification: 'not restricted', 'account-tier': 'Free plan', evidence, root });
    assert.throws(() => approveAsset(assets, { key: 'sfx-mission-complete', by: 'A', root }), /legal\.platformLicence.*legal\.ownershipAssignment/s);
    const reg = readRegister(root);
    const e = reg.entries['sfx-mission-complete'];
    assert.equal(e.aiGenerated, true);
    assert.equal(e.legal.copyrightProtection, 'not assessed', 'protection is never assumed');
    assert.match(e.legal.exclusivity, /none expected/);
  });

  test('imports music: stereo or mono source, levelled, OGG Vorbis, and warns when it is not 45 to 75 seconds', { skip }, () => {
    const root = tempProject();
    const src = path.join(root, 'track.wav');
    blipWav(src, { channels: 2, seconds: 4, amplitude: 0.2 });
    const r = importAsset(assets, { key: 'music-emmy-hustle-theme', from: src, ai: true, root });
    assert.ok(isOggVorbis(r.out));
    assert.equal(r.info.channels, 2);
    assert.ok(r.warnings.some((w) => /45 to 75 s/.test(w)));
    assert.ok(r.steps.some((s) => /loudnorm two-pass/.test(s)));
    assert.equal(r.entry.status, 'candidate');
  });
});

function __filename0() {
  return fileURLToPath(import.meta.url);
}
