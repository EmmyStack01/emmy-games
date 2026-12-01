// src/startup/saveNotice.js: what the player is told about saving. The important cases are
// checked against the REAL SaveManager (with fake storage), so the wording can never drift
// away from what the save system actually does.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import SaveManager from '../src/state/SaveManager.js';
import { SAVE_KEYS, SAVE_VERSION, createDefaultSave } from '../src/state/saveSchema.js';
import { MemoryStorage } from './support/memoryStorage.js';
import { SAVE_NOTICE, describeSaveStatus } from '../src/startup/saveNotice.js';
import { SAVE_NOTICE_TEXT } from '../src/startup/startupText.js';

const CONTEXT = { coinIds: ['c01', 'c02', 'c03'], missionIds: ['firstDelivery'] };
const good = (overrides = {}) => JSON.stringify({ ...createDefaultSave(500, CONTEXT.missionIds), savedAt: 1000, ...overrides });
const BAD = '{ this is not json';

function statusFor(initial = {}, storageOptions = {}, { noStorage = false } = {}) {
  const storage = new MemoryStorage(initial, storageOptions);
  const manager = new SaveManager({
    storage: noStorage ? null : storage,
    context: CONTEXT,
    startMoney: 500,
    now: () => 5000,
    schedule: () => {},
    log: { warn: () => {} },
  });
  return { status: manager.load(), storage };
}

describe('statuses produced by the real SaveManager', () => {
  test('a brand-new game: nothing to say', () => {
    assert.equal(describeSaveStatus(statusFor().status), null);
  });

  test('a healthy existing save: nothing to say', () => {
    assert.equal(describeSaveStatus(statusFor({ [SAVE_KEYS.main]: good({ money: 900 }) }).status), null);
  });

  test('harmless repairs (warnings only) are not worth mentioning', () => {
    const { status } = statusFor({ [SAVE_KEYS.main]: good({ money: 900, somethingUnknown: 1 }) });
    assert.equal(describeSaveStatus(status), null);
  });

  test('damaged main save + good backup: tells the player it was restored', () => {
    const { status } = statusFor({ [SAVE_KEYS.main]: BAD, [SAVE_KEYS.backup]: good({ money: 800 }) });
    const result = describeSaveStatus(status);
    assert.equal(result.kind, SAVE_NOTICE.RESTORED);
    assert.equal(result.tone, 'info');
    assert.equal(result.text, SAVE_NOTICE_TEXT['restored-backup']);
  });

  test('main missing but a backup exists: also reported as restored from backup', () => {
    const { status } = statusFor({ [SAVE_KEYS.backup]: good({ money: 800 }) });
    assert.equal(describeSaveStatus(status).kind, SAVE_NOTICE.RESTORED);
  });

  test('damaged save and no backup: tells the player they are starting fresh', () => {
    const { status } = statusFor({ [SAVE_KEYS.main]: BAD });
    const result = describeSaveStatus(status);
    assert.equal(result.kind, SAVE_NOTICE.FRESH);
    assert.equal(result.tone, 'warning');
  });

  test('both copies damaged: starting fresh', () => {
    const { status } = statusFor({ [SAVE_KEYS.main]: BAD, [SAVE_KEYS.backup]: '{ also bad' });
    assert.equal(describeSaveStatus(status).kind, SAVE_NOTICE.FRESH);
  });

  test('a save from a newer game version: saving is paused to protect it', () => {
    const newer = JSON.stringify({ v: SAVE_VERSION + 1, money: 99999 });
    const result = describeSaveStatus(statusFor({ [SAVE_KEYS.main]: newer }).status);
    assert.equal(result.kind, SAVE_NOTICE.PAUSED);
  });

  test('no browser storage at all: saving is unavailable', () => {
    const result = describeSaveStatus(statusFor({}, {}, { noStorage: true }).status);
    assert.equal(result.kind, SAVE_NOTICE.UNAVAILABLE);
    assert.equal(result.tone, 'warning');
  });

  test('browser storage that refuses to be read: saving is unavailable', () => {
    const result = describeSaveStatus(statusFor({}, { failGet: '*' }).status);
    assert.equal(result.kind, SAVE_NOTICE.UNAVAILABLE);
  });

  test('damaged data that cannot even be set aside: saving is paused to protect it', () => {
    const { status } = statusFor({ [SAVE_KEYS.main]: BAD }, { failSet: [SAVE_KEYS.corrupt] });
    assert.equal(status.readOnly, true);
    assert.equal(status.readOnlyReason, 'could-not-preserve');
    assert.equal(describeSaveStatus(status).kind, SAVE_NOTICE.PAUSED);
  });

  test('reading the status for a notice never touches storage', () => {
    const { status, storage } = statusFor({ [SAVE_KEYS.main]: BAD });
    const before = storage.calls.length;
    describeSaveStatus(status);
    describeSaveStatus(status);
    assert.equal(storage.calls.length, before);
  });
});

describe('statuses that are not a normal status', () => {
  test('no save system (null / undefined): saving is unavailable', () => {
    assert.equal(describeSaveStatus(null).kind, SAVE_NOTICE.UNAVAILABLE);
    assert.equal(describeSaveStatus(undefined).kind, SAVE_NOTICE.UNAVAILABLE);
  });

  test('something that is not an object is treated as no save system', () => {
    for (const odd of ['ok', 42, true]) assert.equal(describeSaveStatus(odd).kind, SAVE_NOTICE.UNAVAILABLE);
  });

  test('an empty object says nothing (no evidence of any problem)', () => {
    assert.equal(describeSaveStatus({}), null);
  });

  test('read-only with an unknown reason: still a safe, generic "paused" message', () => {
    assert.equal(describeSaveStatus({ readOnly: true, readOnlyReason: 'something-new' }).kind, SAVE_NOTICE.PAUSED);
    assert.equal(describeSaveStatus({ readOnly: true }).kind, SAVE_NOTICE.PAUSED);
  });

  test('read-only wins over a recovered backup (the more important thing to say)', () => {
    const result = describeSaveStatus({ source: 'backup', readOnly: true, readOnlyReason: 'newer-version' });
    assert.equal(result.kind, SAVE_NOTICE.PAUSED);
  });

  test('a new game with nothing set aside says nothing; with data set aside it says so', () => {
    assert.equal(describeSaveStatus({ source: 'new', readOnly: false, preserved: [] }), null);
    assert.equal(describeSaveStatus({ source: 'new', readOnly: false, preserved: [{ key: 'main' }] }).kind, SAVE_NOTICE.FRESH);
  });
});

test('a notice is frozen and contains only kind, tone and text', () => {
  const result = describeSaveStatus(null);
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(Object.keys(result).sort(), ['kind', 'text', 'tone']);
  assert.ok(['warning', 'info'].includes(result.tone));
});
