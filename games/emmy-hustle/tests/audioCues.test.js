// src/audio/cues.js: the cue table and its checks. Stage 4: the real table is empty, so nothing can play.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHANNELS, CUES, CUE_DEFAULTS, completeCue, normaliseCues, validateCue } from '../src/audio/cues.js';

test('the real cue table is frozen, valid, and holds the Stage 5 cues', () => {
  assert.deepEqual(Object.keys(CUES), ['emmy-hustle-theme', 'coin-a', 'coin-b', 'coin-c', 'offer-open', 'mission-accept', 'mission-pickup', 'mission-complete', 'ui-tap']);
  assert.ok(Object.isFrozen(CUES));
  assert.deepEqual(normaliseCues(CUES).problems, []);
  assert.equal(normaliseCues(CUES).cues.size, 9);
});

test('every cue in the real table is valid (this protects Stage 5 additions)', () => {
  for (const [id, cue] of Object.entries(CUES)) assert.deepEqual(validateCue(id, cue), [], id);
});

test('channels are exactly music and sfx', () => {
  assert.deepEqual(CHANNELS, { MUSIC: 'music', SFX: 'sfx' });
  assert.ok(Object.isFrozen(CHANNELS));
});

test('defaults: full volume, one copy at a time, no cooldown', () => {
  assert.deepEqual(CUE_DEFAULTS, { volume: 1, maxConcurrent: 1, cooldownMs: 0 });
  assert.ok(Object.isFrozen(CUE_DEFAULTS));
});

test('a minimal valid cue is accepted and completed with defaults; music loops by default, effects do not', () => {
  assert.deepEqual(validateCue('coin', { channel: 'sfx', key: 'coin-pling' }), []);
  assert.deepEqual(completeCue({ channel: 'sfx', key: 'coin-pling' }), { channel: 'sfx', key: 'coin-pling', volume: 1, loop: false, maxConcurrent: 1, cooldownMs: 0 });
  assert.deepEqual(completeCue({ channel: 'music', key: 'theme' }), { channel: 'music', key: 'theme', volume: 1, loop: true, maxConcurrent: 1, cooldownMs: 0 });
  assert.equal(completeCue({ channel: 'music', key: 'theme', loop: false }).loop, false);
  assert.ok(Object.isFrozen(completeCue({ channel: 'sfx', key: 'a' })));
});

test('explicit settings are kept', () => {
  const full = completeCue({ channel: 'sfx', key: 'tap', volume: 0.4, maxConcurrent: 3, cooldownMs: 120 });
  assert.deepEqual(full, { channel: 'sfx', key: 'tap', volume: 0.4, loop: false, maxConcurrent: 3, cooldownMs: 120 });
  assert.deepEqual(validateCue('silent', { channel: 'sfx', key: 'x', volume: 0 }), [], 'volume 0 is allowed');
});

test('bad cues are described in plain English', () => {
  const bad = [
    [null, 'must be an object'], [[], 'must be an object'], ['text', 'must be an object'],
    [{ key: 'a' }, 'channel must be'], [{ channel: 'voice', key: 'a' }, 'channel must be'],
    [{ channel: 'sfx' }, 'key must be'], [{ channel: 'sfx', key: '' }, 'key must be'], [{ channel: 'sfx', key: 5 }, 'key must be'],
    [{ channel: 'sfx', key: 'a', volume: 2 }, 'volume must be'], [{ channel: 'sfx', key: 'a', volume: -1 }, 'volume must be'], [{ channel: 'sfx', key: 'a', volume: '0.5' }, 'volume must be'], [{ channel: 'sfx', key: 'a', volume: NaN }, 'volume must be'],
    [{ channel: 'sfx', key: 'a', loop: 'yes' }, 'loop must be'],
    [{ channel: 'sfx', key: 'a', maxConcurrent: 0 }, 'maxConcurrent'], [{ channel: 'sfx', key: 'a', maxConcurrent: 1.5 }, 'maxConcurrent'], [{ channel: 'sfx', key: 'a', maxConcurrent: Infinity }, 'maxConcurrent'],
    [{ channel: 'sfx', key: 'a', cooldownMs: -1 }, 'cooldownMs'], [{ channel: 'sfx', key: 'a', cooldownMs: Infinity }, 'cooldownMs'],
  ];
  for (const [cue, expected] of bad) {
    const problems = validateCue('c', cue);
    assert.ok(problems.length > 0 && problems.some((p) => p.includes(expected)), `${JSON.stringify(cue)} -> ${problems}`);
  }
  assert.ok(validateCue('', { channel: 'sfx', key: 'a' }).length > 0, 'empty name');
});

test('normaliseCues keeps the good cues, reports the bad ones, and never throws', () => {
  const { cues, problems } = normaliseCues({ good: { channel: 'sfx', key: 'a' }, bad: { channel: 'voice' }, worse: null });
  assert.deepEqual([...cues.keys()], ['good']);
  assert.ok(problems.length >= 2);
  for (const nonTable of [undefined, null, 5, 'x', []]) assert.doesNotThrow(() => normaliseCues(nonTable));
  assert.equal(normaliseCues(undefined).cues.size, 0);
});

test('the cue module is plain data: no Phaser, browser or game imports', async () => {
  const fs = await import('node:fs');
  const source = fs.readFileSync(new URL('../src/audio/cues.js', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(source, /^\s*import\s/m);
  assert.doesNotMatch(source, /phaser|window|document|AudioContext/i);
});
