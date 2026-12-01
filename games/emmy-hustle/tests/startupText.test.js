// src/startup/startupText.js: wording rules. Start-up messages must be short, friendly and
// must never expose technical detail to players.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BOOT_TEXT, SAVE_NOTICE_TEXT } from '../src/startup/startupText.js';
import { SAVE_NOTICE } from '../src/startup/saveNotice.js';
import { ACTION } from '../src/startup/loadProgress.js';

const JARGON = /\b(local\s?storage|storage|error|exception|undefined|null|nan|json|schema|corrupt(ed)?|stack|trace|http|xhr|fetch|404|500|cors|parse|payload|api)\b/i;

const allStrings = [...Object.values(BOOT_TEXT), ...Object.values(SAVE_NOTICE_TEXT)];

test('every string is non-empty text', () => {
  for (const text of allStrings) {
    assert.equal(typeof text, 'string');
    assert.ok(text.trim().length > 0);
    assert.equal(text, text.trim());
    assert.ok(!/[\r\n]/.test(text));
  }
});

test('no string contains technical language', () => {
  for (const text of allStrings) assert.doesNotMatch(text, JARGON, text);
});

test('the main button is always labelled "Play"', () => {
  assert.equal(BOOT_TEXT.play, 'Play');
});

test('the title and brand line are exactly as approved', () => {
  assert.equal(BOOT_TEXT.title, "Emmy's Hustle");
  assert.equal(BOOT_TEXT.brandLine, 'A game by Emmy STACK01');
});

test('labels are short enough for a phone screen; sentences are kept brief', () => {
  for (const key of ['loading', 'preparing', 'ready', 'stalledLabel', 'fatalLabel', 'play', 'settings', 'retry', 'playAnyway', 'reload']) {
    assert.ok(BOOT_TEXT[key].length <= 24, `${key}: ${BOOT_TEXT[key]}`);
  }
  for (const text of [BOOT_TEXT.stalledDetail, BOOT_TEXT.fatalDetail, ...Object.values(SAVE_NOTICE_TEXT)]) {
    assert.ok(text.length <= 130, `too long (${text.length}): ${text}`);
    assert.match(text, /[.!]$/, `should end like a sentence: ${text}`);
  }
});

test('every action the loader can offer has a button label', () => {
  assert.equal(BOOT_TEXT[ACTION.RETRY], 'Retry');
  assert.equal(BOOT_TEXT[ACTION.PLAY_ANYWAY], 'Play anyway');
  assert.equal(BOOT_TEXT[ACTION.RELOAD], 'Reload');
});

test('every save notice kind has wording, and nothing extra', () => {
  assert.deepEqual(Object.keys(SAVE_NOTICE_TEXT).sort(), Object.values(SAVE_NOTICE).sort());
});

test('notices that stop saving tell the player they can still play', () => {
  assert.match(SAVE_NOTICE_TEXT[SAVE_NOTICE.UNAVAILABLE], /still play/i);
  assert.match(SAVE_NOTICE_TEXT[SAVE_NOTICE.PAUSED], /still play/i);
});
