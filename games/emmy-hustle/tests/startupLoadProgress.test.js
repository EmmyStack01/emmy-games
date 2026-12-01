// src/startup/loadProgress.js: genuine progress, 8-second stall detection, retry / play anyway,
// failure handling, and "never wait longer than necessary".

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ACTION, LoadTracker, PHASE, STALL_MS } from '../src/startup/loadProgress.js';
import { BOOT_TEXT } from '../src/startup/startupText.js';

const SHEET = { id: 'emmy_sheet', optional: true };
const REQUIRED = { id: 'must_have', optional: false };
const tracker = (files = [SHEET], extra = {}) => new LoadTracker({ files, now: 0, ...extra });

describe('construction', () => {
  test('the stall threshold is 8 seconds by default', () => {
    assert.equal(STALL_MS, 8000);
    assert.equal(tracker().stallMs, 8000);
  });

  test('rejects unusable setup instead of failing silently later', () => {
    assert.throws(() => new LoadTracker({ files: 'nope' }), TypeError);
    assert.throws(() => new LoadTracker({ files: [{}] }), TypeError);
    assert.throws(() => new LoadTracker({ files: [{ id: '' }] }), TypeError);
    assert.throws(() => new LoadTracker({ files: [{ id: 'a' }, { id: 'a' }] }), /duplicate/);
    assert.throws(() => new LoadTracker({ files: [], stallMs: 0 }), RangeError);
    assert.throws(() => new LoadTracker({ files: [], stallMs: NaN }), RangeError);
  });

  test('nothing to load: straight to preparing at 100%, no waiting', () => {
    const t = tracker([]);
    assert.equal(t.phase, PHASE.PREPARING);
    const view = t.getView();
    assert.equal(view.percent, 100);
    assert.equal(view.label, BOOT_TEXT.preparing);
  });

  test('files are required unless marked optional', () => {
    const t = tracker([{ id: 'a' }]);
    t.fileFailed('a', 10);
    assert.equal(t.phase, PHASE.FATAL);
  });
});

describe('genuine progress', () => {
  test('starts at 0% and says "Loading…"', () => {
    const view = tracker().getView();
    assert.equal(view.phase, PHASE.LOADING);
    assert.equal(view.percent, 0);
    assert.equal(view.label, BOOT_TEXT.loading);
    assert.deepEqual([...view.actions], []);
  });

  test('follows the real download of a single file', () => {
    const t = tracker();
    t.fileProgress('emmy_sheet', 0.25, 100);
    assert.equal(t.getView().percent, 25);
    t.fileProgress('emmy_sheet', 0.6, 200);
    assert.equal(t.getView().percent, 60);
  });

  test('100% is reserved for "finished": an in-flight file tops out at 99%', () => {
    const t = tracker();
    t.fileProgress('emmy_sheet', 1, 100);
    assert.equal(t.getView().percent, 99);
    assert.equal(t.phase, PHASE.LOADING);
    t.fileComplete('emmy_sheet', 120);
    assert.equal(t.getView().percent, 100);
  });

  test('several files: finished files count fully, in-flight files count partly', () => {
    const t = tracker([{ id: 'a' }, { id: 'b' }]);
    t.fileComplete('a', 10);
    t.fileProgress('b', 0.5, 20);
    assert.equal(t.getView().percent, 75);
    t.fileComplete('b', 30);
    assert.equal(t.getView().percent, 100);
  });

  test('the shown progress never goes backwards', () => {
    const t = tracker();
    t.fileProgress('emmy_sheet', 0.7, 100);
    t.fileProgress('emmy_sheet', 0.3, 200); // a stray lower number
    assert.equal(t.getView().percent, 70);
  });

  test('nonsense input is ignored', () => {
    const t = tracker();
    for (const bad of [NaN, Infinity, -Infinity, '0.5', null, undefined, {}]) t.fileProgress('emmy_sheet', bad, 10);
    t.fileProgress('no_such_file', 0.9, 10);
    t.fileProgress('emmy_sheet', -3, 10);
    assert.equal(t.getView().percent, 0);
    t.fileProgress('emmy_sheet', 9, 20); // above 1 is clamped, not trusted
    assert.equal(t.getView().percent, 99);
    t.fileComplete('no_such_file', 30);
    t.fileFailed('no_such_file', 30);
    assert.equal(t.phase, PHASE.LOADING);
  });

  test('a bad clock value does not break anything', () => {
    const t = tracker();
    t.fileProgress('emmy_sheet', 0.4, NaN);
    t.tick(undefined);
    assert.equal(t.getView().percent, 40);
  });
});

describe('no artificial delay', () => {
  test('the instant the last file completes the phase is "preparing" (no tick, no timer needed)', () => {
    const t = tracker();
    t.fileComplete('emmy_sheet', 5);
    assert.equal(t.phase, PHASE.PREPARING);
    assert.equal(t.getView().label, BOOT_TEXT.preparing);
  });

  test('ready follows immediately once preparing is done', () => {
    const t = tracker();
    t.fileComplete('emmy_sheet', 5);
    assert.equal(t.markReady(), true);
    assert.equal(t.phase, PHASE.READY);
    assert.equal(t.getView().percent, 100);
  });

  test('markReady only works from "preparing"', () => {
    const t = tracker();
    assert.equal(t.markReady(), false);
    assert.equal(t.phase, PHASE.LOADING);
  });

  test('time passing after everything loaded never causes a stall', () => {
    const t = tracker();
    t.fileComplete('emmy_sheet', 5);
    assert.equal(t.tick(1_000_000), PHASE.PREPARING);
  });
});

describe('stall detection (8 seconds without progress)', () => {
  test('not stalled at 7.999 s, stalled at exactly 8 s', () => {
    const t = tracker();
    assert.equal(t.tick(7999), PHASE.LOADING);
    assert.equal(t.tick(8000), PHASE.STALLED);
  });

  test('forward progress restarts the 8-second clock', () => {
    const t = tracker();
    t.fileProgress('emmy_sheet', 0.1, 5000);
    assert.equal(t.tick(12999), PHASE.LOADING);
    assert.equal(t.tick(13000), PHASE.STALLED);
  });

  test('a repeated, unchanged progress report is NOT activity', () => {
    const t = tracker();
    t.fileProgress('emmy_sheet', 0.4, 1000);
    t.fileProgress('emmy_sheet', 0.4, 6000);
    t.fileProgress('emmy_sheet', 0.4, 7000);
    assert.equal(t.tick(9000), PHASE.STALLED); // 8000 ms since the last real progress at 1000
  });

  test('a custom threshold is honoured', () => {
    const t = tracker([SHEET], { stallMs: 2000 });
    assert.equal(t.tick(1999), PHASE.LOADING);
    assert.equal(t.tick(2000), PHASE.STALLED);
  });

  test('when stalled with only optional files left: offers Retry and Play anyway', () => {
    const t = tracker();
    t.tick(8000);
    const view = t.getView();
    assert.equal(view.phase, PHASE.STALLED);
    assert.deepEqual([...view.actions], [ACTION.RETRY, ACTION.PLAY_ANYWAY]);
    assert.equal(view.label, BOOT_TEXT.stalledLabel);
    assert.equal(view.detail, BOOT_TEXT.stalledDetail);
  });

  test('when a REQUIRED file is stuck: Retry only (the game cannot run without it)', () => {
    const t = tracker([REQUIRED, SHEET]);
    t.fileComplete('emmy_sheet', 100);
    t.tick(8100);
    assert.deepEqual([...t.getView().actions], [ACTION.RETRY]);
    assert.equal(t.playAnyway(8200), false);
    assert.equal(t.phase, PHASE.STALLED);
  });

  test('if progress resumes by itself the stalled message goes away', () => {
    const t = tracker();
    t.tick(8000);
    assert.equal(t.phase, PHASE.STALLED);
    t.fileProgress('emmy_sheet', 0.2, 9000);
    assert.equal(t.phase, PHASE.LOADING);
    assert.deepEqual([...t.getView().actions], []);
  });

  test('a stalled load that then finishes just carries on', () => {
    const t = tracker();
    t.tick(8000);
    t.fileComplete('emmy_sheet', 9000);
    assert.equal(t.phase, PHASE.PREPARING);
  });

  test('the progress stays on screen while stalled', () => {
    const t = tracker();
    t.fileProgress('emmy_sheet', 0.35, 100);
    t.tick(9000);
    assert.equal(t.getView().percent, 35);
  });
});

describe('Retry', () => {
  test('returns the unfinished files to request again and restarts the stall clock', () => {
    const t = tracker([SHEET, { id: 'other', optional: true }]);
    t.fileComplete('other', 50);
    t.tick(8050);
    const ids = t.retry(8100);
    assert.deepEqual(ids, ['emmy_sheet']);
    assert.equal(t.phase, PHASE.LOADING);
    assert.equal(t.tick(16099), PHASE.LOADING);
    assert.equal(t.tick(16100), PHASE.STALLED); // stalls again after another 8 s
  });

  test('the bar does not jump backwards after a retry', () => {
    const t = tracker();
    t.fileProgress('emmy_sheet', 0.6, 100);
    t.tick(8100);
    t.retry(8200);
    assert.equal(t.getView().percent, 60);
    t.fileProgress('emmy_sheet', 0.1, 8300); // the new request is early on
    assert.equal(t.getView().percent, 60);
    t.fileProgress('emmy_sheet', 0.8, 8400);
    assert.equal(t.getView().percent, 80);
  });

  test('does nothing when not stalled', () => {
    const t = tracker();
    assert.deepEqual(t.retry(100), []);
    assert.equal(t.phase, PHASE.LOADING);
    t.fileComplete('emmy_sheet', 200);
    assert.deepEqual(t.retry(300), []);
    assert.equal(t.phase, PHASE.PREPARING);
  });

  test('can be used repeatedly', () => {
    const t = tracker();
    for (let round = 1; round <= 3; round += 1) {
      t.tick(round * 10_000);
      assert.equal(t.phase, PHASE.STALLED);
      assert.deepEqual(t.retry(round * 10_000 + 1), ['emmy_sheet']);
    }
  });
});

describe('Play anyway', () => {
  test('skips the stuck optional file and moves straight on, flagged as using the fallback', () => {
    const t = tracker();
    t.tick(8000);
    assert.equal(t.canPlayAnyway(), true);
    assert.equal(t.playAnyway(8001), true);
    assert.equal(t.phase, PHASE.PREPARING);
    assert.equal(t.usedFallback, true);
    assert.deepEqual(t.fallbackIds, ['emmy_sheet']);
    assert.equal(t.getView().percent, 100);
  });

  test('is not available before the stall', () => {
    const t = tracker();
    assert.equal(t.canPlayAnyway(), false);
    assert.equal(t.playAnyway(100), false);
    assert.equal(t.phase, PHASE.LOADING);
  });

  test('a file that finishes late is ignored, so nothing changes after the player moved on', () => {
    const t = tracker();
    t.tick(8000);
    t.playAnyway(8001);
    t.fileComplete('emmy_sheet', 9000);
    t.fileProgress('emmy_sheet', 0.5, 9001);
    t.fileFailed('emmy_sheet', 9002);
    assert.equal(t.phase, PHASE.PREPARING);
    assert.deepEqual(t.fallbackIds, ['emmy_sheet']);
  });
});

describe('failures never leave the player stuck', () => {
  test('an optional file that fails: carry on at once with the fallback', () => {
    const t = tracker();
    t.fileFailed('emmy_sheet', 100);
    assert.equal(t.phase, PHASE.PREPARING);
    assert.equal(t.usedFallback, true);
    assert.deepEqual([...t.getView().fallbackIds], ['emmy_sheet']);
  });

  test('one optional file failing does not stop the others', () => {
    const t = tracker([SHEET, { id: 'b', optional: true }]);
    t.fileFailed('emmy_sheet', 10);
    assert.equal(t.phase, PHASE.LOADING);
    t.fileComplete('b', 20);
    assert.equal(t.phase, PHASE.PREPARING);
    assert.deepEqual(t.fallbackIds, ['emmy_sheet']);
  });

  test('a required file that fails is fatal and offers only Reload', () => {
    const t = tracker([REQUIRED]);
    t.fileFailed('must_have', 10);
    const view = t.getView();
    assert.equal(view.phase, PHASE.FATAL);
    assert.deepEqual([...view.actions], [ACTION.RELOAD]);
    assert.equal(view.label, BOOT_TEXT.fatalLabel);
    assert.equal(view.detail, BOOT_TEXT.fatalDetail);
  });

  test('the technical reason is kept for developers but never put in the player-facing view', () => {
    const t = tracker([REQUIRED]);
    t.fileFailed('must_have', 10);
    assert.match(t.debugReason, /must_have/);
    assert.ok(!JSON.stringify(t.getView()).includes('must_have'));
  });

  test('loadComplete with unfinished optional files: treated as failed, move on', () => {
    const t = tracker();
    t.loadComplete(500);
    assert.equal(t.phase, PHASE.PREPARING);
    assert.deepEqual(t.fallbackIds, ['emmy_sheet']);
  });

  test('loadComplete with an unfinished required file is fatal', () => {
    const t = tracker([REQUIRED, SHEET]);
    t.fileComplete('emmy_sheet', 100);
    t.loadComplete(200);
    assert.equal(t.phase, PHASE.FATAL);
  });

  test('loadComplete after normal completion changes nothing', () => {
    const t = tracker();
    t.fileComplete('emmy_sheet', 100);
    t.loadComplete(110);
    assert.equal(t.phase, PHASE.PREPARING);
    assert.equal(t.usedFallback, false);
  });

  test('loadComplete also resolves a stalled load', () => {
    const t = tracker();
    t.tick(8000);
    t.loadComplete(8100);
    assert.equal(t.phase, PHASE.PREPARING);
  });
});

describe('fatal()', () => {
  test('can be raised while loading, stalled or preparing (e.g. building the textures failed)', () => {
    for (const setup of [(t) => {}, (t) => t.tick(8000), (t) => t.fileComplete('emmy_sheet', 1)]) {
      const t = tracker();
      setup(t);
      assert.equal(t.fatal(new Error('texture generation failed')), true);
      assert.equal(t.phase, PHASE.FATAL);
      assert.deepEqual([...t.getView().actions], [ACTION.RELOAD]);
      assert.match(t.debugReason, /texture generation failed/);
    }
  });

  test('is ignored once the intro is ready or it already failed', () => {
    const t = tracker();
    t.fileComplete('emmy_sheet', 1);
    t.markReady();
    assert.equal(t.fatal('late problem'), false);
    assert.equal(t.phase, PHASE.READY);

    const u = tracker();
    assert.equal(u.fatal('first'), true);
    assert.equal(u.fatal('second'), false);
    assert.match(u.debugReason, /first/);
  });

  test('after a fatal error all further events are ignored', () => {
    const t = tracker();
    t.fatal('boom');
    t.fileComplete('emmy_sheet', 10);
    t.fileProgress('emmy_sheet', 0.5, 11);
    t.tick(1_000_000);
    assert.equal(t.phase, PHASE.FATAL);
    assert.equal(t.markReady(), false);
    assert.deepEqual(t.retry(5), []);
  });
});

describe('the view object', () => {
  test('is frozen and fully describes what to draw', () => {
    const view = tracker().getView();
    assert.ok(Object.isFrozen(view));
    assert.ok(Object.isFrozen(view.actions));
    for (const key of ['phase', 'progress', 'percent', 'label', 'detail', 'actions', 'usedFallback', 'fallbackIds']) {
      assert.ok(key in view, key);
    }
  });

  test('percent is always a whole number from 0 to 100', () => {
    const t = tracker();
    for (const f of [0, 0.001, 0.333, 0.5, 0.987, 0.99]) {
      t.fileProgress('emmy_sheet', f, 1);
      const { percent } = t.getView();
      assert.ok(Number.isInteger(percent) && percent >= 0 && percent <= 100, String(percent));
    }
  });
});
