// src/startup/introLayout.js: arrangement choice and mascot fitting for the intro screen.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { INTRO_LAYOUT, fitMascotInSlot, getIntroArrangement } from '../src/startup/introLayout.js';
import { CHARACTER } from '../src/config.js';

const near = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-9, `${message ?? ''} ${actual} vs ${expected}`);

describe('arrangement', () => {
  test('portrait phone: stacked', () => assert.equal(getIntroArrangement({ width: 412, height: 915 }), 'stacked'));
  test('landscape phone: side by side', () => assert.equal(getIntroArrangement({ width: 915, height: 412 }), 'side'));
  test('small landscape phone: side by side', () => assert.equal(getIntroArrangement({ width: 740, height: 360 }), 'side'));
  test('desktop window: stacked', () => assert.equal(getIntroArrangement({ width: 1366, height: 768 }), 'stacked'));
  test('tablet portrait and landscape: stacked', () => {
    assert.equal(getIntroArrangement({ width: 820, height: 1180 }), 'stacked');
    assert.equal(getIntroArrangement({ width: 1180, height: 820 }), 'stacked');
  });
  test('square: stacked', () => assert.equal(getIntroArrangement({ width: 500, height: 500 }), 'stacked'));

  test('the 480px boundary matches the existing short-landscape rule in style.css', () => {
    assert.equal(INTRO_LAYOUT.sideMaxHeight, 480);
    assert.equal(getIntroArrangement({ width: 900, height: 480 }), 'side');
    assert.equal(getIntroArrangement({ width: 900, height: 481 }), 'stacked');
  });

  test('unusable sizes fall back to stacked', () => {
    for (const size of [undefined, {}, { width: 0, height: 0 }, { width: -5, height: 300 }, { width: NaN, height: 300 }, { width: 800, height: Infinity }]) {
      assert.equal(getIntroArrangement(size), 'stacked');
    }
  });
});

describe('fitMascotInSlot', () => {
  test('the defaults describe the real mascot art', () => {
    const fit = fitMascotInSlot({ slotWidth: 128, slotHeight: 128, devicePixelRatio: 1 });
    near(fit.scale, 1);
    // The default feet anchor must be the real one from the game's config.
    near(fit.feetX, CHARACTER.feet.x);
    near(fit.feetY, CHARACTER.feet.y);
    near(fit.displayWidth, CHARACTER.frameSize);
  });

  test('fits the smaller side of the slot and never distorts', () => {
    const wide = fitMascotInSlot({ slotWidth: 400, slotHeight: 128, devicePixelRatio: 1 });
    near(wide.scale, 1);
    assert.equal(wide.displayWidth, wide.displayHeight);
    const tall = fitMascotInSlot({ slotWidth: 128, slotHeight: 600, devicePixelRatio: 1 });
    near(tall.scale, 1);
  });

  test('is centred inside the slot', () => {
    const fit = fitMascotInSlot({ slotWidth: 300, slotHeight: 200, devicePixelRatio: 1 });
    near(fit.left, (300 - fit.displayWidth) / 2);
    near(fit.top, (200 - fit.displayHeight) / 2);
    near(fit.left + fit.displayWidth / 2, 150, 'horizontal centre');
    near(fit.feetX, 150, 'his feet sit on the vertical centre line');
  });

  test('the feet anchor moves with the scale', () => {
    const fit = fitMascotInSlot({ slotWidth: 192, slotHeight: 192, devicePixelRatio: 1 });
    near(fit.scale, 1.5);
    near(fit.feetY, fit.top + 122 * 1.5);
  });

  test('on a sharp phone screen the mascot is not blown up past the quality limit', () => {
    const fit = fitMascotInSlot({ slotWidth: 300, slotHeight: 300, devicePixelRatio: 2.6 });
    assert.equal(fit.clamped, true);
    near(fit.deviceUpscale, INTRO_LAYOUT.maxDeviceUpscale);
    near(fit.scale, INTRO_LAYOUT.maxDeviceUpscale / 2.6);
    assert.ok(fit.displayWidth < 300);
    near(fit.left, (300 - fit.displayWidth) / 2, 'still centred when limited');
  });

  test('not limited when it already looks fine', () => {
    const fit = fitMascotInSlot({ slotWidth: 160, slotHeight: 160, devicePixelRatio: 2 });
    assert.equal(fit.clamped, false);
    assert.ok(fit.deviceUpscale <= INTRO_LAYOUT.maxDeviceUpscale);
  });

  test('the fill option leaves a margin', () => {
    const full = fitMascotInSlot({ slotWidth: 200, slotHeight: 200, devicePixelRatio: 1, fill: 1 });
    const part = fitMascotInSlot({ slotWidth: 200, slotHeight: 200, devicePixelRatio: 1, fill: 0.5 });
    near(part.scale, full.scale / 2);
  });

  test('a bad fill or pixel ratio falls back to safe defaults', () => {
    const base = fitMascotInSlot({ slotWidth: 128, slotHeight: 128 });
    for (const bad of [0, -1, 2, NaN]) near(fitMascotInSlot({ slotWidth: 128, slotHeight: 128, fill: bad }).scale, base.scale, `fill ${bad}`);
    for (const bad of [0, -1, NaN]) near(fitMascotInSlot({ slotWidth: 128, slotHeight: 128, devicePixelRatio: bad }).scale, base.scale, `dpr ${bad}`);
  });

  test('unusable slots return null instead of garbage', () => {
    for (const slot of [{}, { slotWidth: 0, slotHeight: 100 }, { slotWidth: 100, slotHeight: -1 }, { slotWidth: NaN, slotHeight: 100 }, { slotWidth: 100, slotHeight: Infinity }, { slotWidth: '100', slotHeight: 100 }]) {
      assert.equal(fitMascotInSlot(slot), null);
    }
    assert.equal(fitMascotInSlot(), null);
  });

  test('the result is the same every time for the same input', () => {
    const args = { slotWidth: 321, slotHeight: 245, devicePixelRatio: 2.6 };
    assert.deepEqual(fitMascotInSlot(args), fitMascotInSlot(args));
  });
});
