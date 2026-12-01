// src/startup/playGate.js: "Play" enters the game exactly once.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPlayGate } from '../src/startup/playGate.js';

test('the first press enters, every later press is ignored', () => {
  let entries = 0;
  const gate = createPlayGate(() => { entries += 1; });
  assert.equal(gate.entered, false);
  assert.equal(gate.press(), true);
  assert.equal(gate.press(), false);
  assert.equal(gate.press(), false);
  assert.equal(entries, 1);
  assert.equal(gate.entered, true);
});

test('a double-tap and a key repeat cannot start the game twice', () => {
  let entries = 0;
  const gate = createPlayGate(() => { entries += 1; });
  for (let i = 0; i < 25; i += 1) gate.press();
  assert.equal(entries, 1);
});

test('a press made from inside the entering action is ignored too', () => {
  let entries = 0;
  const gate = createPlayGate(() => { entries += 1; gate.press(); });
  gate.press();
  assert.equal(entries, 1);
});

test('the action runs synchronously inside press() (so it stays inside the player\'s tap)', () => {
  let ran = false;
  const gate = createPlayGate(() => { ran = true; });
  gate.press();
  assert.equal(ran, true);
});

test('if entering fails the gate re-opens, so the player is never locked out', () => {
  let attempts = 0;
  const gate = createPlayGate(() => {
    attempts += 1;
    if (attempts === 1) throw new Error('could not start');
  });
  assert.throws(() => gate.press(), /could not start/);
  assert.equal(gate.entered, false);
  assert.equal(gate.press(), true);
  assert.equal(attempts, 2);
  assert.equal(gate.press(), false);
});

test('two gates do not affect each other', () => {
  const a = createPlayGate(() => {});
  const b = createPlayGate(() => {});
  a.press();
  assert.equal(a.entered, true);
  assert.equal(b.entered, false);
});

test('needs a function', () => {
  for (const bad of [undefined, null, 'go', 5, {}]) assert.throws(() => createPlayGate(bad), TypeError);
});
