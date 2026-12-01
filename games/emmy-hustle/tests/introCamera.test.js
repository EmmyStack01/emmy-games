// src/startup/introCamera.js: the intro's camera maths (zoom, subtle drift, keeping the view inside the world).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WORLD, CAMERA } from '../src/config.js';
import { PLAZA, FOUNTAIN } from '../src/data/neighbourhood.js';
import {
  INTRO_CAMERA,
  clampCameraCenter,
  computeDriftOffset,
  computeIntroCamera,
  computeIntroZoom,
  maxDriftSpeed,
} from '../src/startup/introCamera.js';

const FOCUS = { x: PLAZA.x + PLAZA.w / 2, y: PLAZA.y + PLAZA.h / 2 };
const SCREENS = [
  { name: 'phone portrait', width: 393, height: 800 },
  { name: 'phone landscape', width: 800, height: 360 },
  { name: 'small phone', width: 320, height: 568 },
  { name: 'tablet', width: 820, height: 1180 },
  { name: 'desktop', width: 1280, height: 720 },
  { name: 'wide desktop', width: 1920, height: 1080 },
  { name: 'huge window', width: 4000, height: 3000 },
];

// The game's own rule (GameScene.applyZoom), written out here so the two cannot silently drift apart.
function gameZoom({ width, height }) {
  const wanted = Math.min(Math.max(Math.min(width, height) / CAMERA.targetShortSide, CAMERA.minZoom), CAMERA.maxZoom);
  const mustFit = Math.max(width / WORLD.width, height / WORLD.height);
  return Math.max(wanted, mustFit);
}

/* ------------------------------------------------------------------ zoom */

test('zoom follows the same rules as the game on every screen size', () => {
  for (const screen of SCREENS) {
    assert.equal(computeIntroZoom({ ...screen, world: WORLD, camera: CAMERA }), gameZoom(screen), screen.name);
  }
});

test('zoom stays within the camera limits, or is raised only so the view never exceeds the world', () => {
  for (const screen of SCREENS) {
    const zoom = computeIntroZoom({ ...screen, world: WORLD, camera: CAMERA });
    const mustFit = Math.max(screen.width / WORLD.width, screen.height / WORLD.height);
    assert.ok(zoom >= CAMERA.minZoom - 1e-9, screen.name);
    assert.ok(zoom <= Math.max(CAMERA.maxZoom, mustFit) + 1e-9, screen.name);
    assert.ok(screen.width / zoom <= WORLD.width + 1e-6, `${screen.name}: view wider than the world`);
    assert.ok(screen.height / zoom <= WORLD.height + 1e-6, `${screen.name}: view taller than the world`);
  }
});

test('zoom with unusable sizes falls back to the widest normal view', () => {
  for (const bad of [{}, { width: 0, height: 0 }, { width: -5, height: 300 }, { width: NaN, height: 300 }, { width: 300, height: Infinity }, { width: '300', height: 300 }]) {
    assert.equal(computeIntroZoom({ ...bad, world: WORLD, camera: CAMERA }), CAMERA.minZoom);
  }
});

test('the zoom factor scales the view but never breaks the limits', () => {
  const base = computeIntroZoom({ width: 393, height: 800, world: WORLD, camera: CAMERA, zoomFactor: 1 });
  const closer = computeIntroZoom({ width: 393, height: 800, world: WORLD, camera: CAMERA, zoomFactor: 1.2 });
  assert.ok(closer >= base);
  assert.ok(computeIntroZoom({ width: 393, height: 800, world: WORLD, camera: CAMERA, zoomFactor: 50 }) <= CAMERA.maxZoom);
  assert.equal(computeIntroZoom({ width: 393, height: 800, world: WORLD, camera: CAMERA, zoomFactor: -1 }), base); // nonsense = 1
});

/* ----------------------------------------------------------------- drift */

test('drift starts at the focus (no jump) and is deterministic', () => {
  assert.deepEqual(computeDriftOffset({ timeMs: 0 }), { x: 0, y: 0 });
  assert.deepEqual(computeDriftOffset({ timeMs: 12345 }), computeDriftOffset({ timeMs: 12345 }));
});

test('drift never leaves its small amplitude, at any moment', () => {
  for (let t = 0; t < 400000; t += 997) {
    const d = computeDriftOffset({ timeMs: t });
    assert.ok(Math.abs(d.x) <= INTRO_CAMERA.driftAmplitudeX + 1e-9);
    assert.ok(Math.abs(d.y) <= INTRO_CAMERA.driftAmplitudeY + 1e-9);
  }
});

test('drift really moves (it is not frozen) and repeats smoothly', () => {
  const a = computeDriftOffset({ timeMs: 10000 });
  assert.notDeepEqual(a, { x: 0, y: 0 });
  const period = INTRO_CAMERA.driftPeriodXMs;
  assert.ok(Math.abs(computeDriftOffset({ timeMs: period }).x) < 1e-6);
  // smooth: tiny time steps never jump
  let previous = computeDriftOffset({ timeMs: 0 });
  for (let t = 16; t < 20000; t += 16) {
    const next = computeDriftOffset({ timeMs: t });
    assert.ok(Math.hypot(next.x - previous.x, next.y - previous.y) < 0.2, `jump at ${t} ms`);
    previous = next;
  }
});

test('drift is subtle: slow, and small next to the world', () => {
  assert.ok(maxDriftSpeed() < 10, `fastest drift is ${maxDriftSpeed().toFixed(1)} world units per second`);
  assert.ok(INTRO_CAMERA.driftAmplitudeX <= WORLD.width * 0.05);
  assert.ok(INTRO_CAMERA.driftAmplitudeY <= WORLD.height * 0.05);
  assert.ok(INTRO_CAMERA.driftPeriodXMs >= 30000 && INTRO_CAMERA.driftPeriodYMs >= 30000);
});

test('reduced motion: no drift at any time, exactly zero', () => {
  for (const timeMs of [0, 1, 999, 10000, 123456, 9e9]) {
    assert.deepEqual(computeDriftOffset({ timeMs, reducedMotion: true }), { x: 0, y: 0 });
  }
  const still = [0, 5000, 30000, 77777].map((timeMs) => computeIntroCamera({ width: 393, height: 800, timeMs, reducedMotion: true, focus: FOCUS, world: WORLD, camera: CAMERA }));
  for (const frame of still) assert.deepEqual(frame, still[0]);
});

test('strange times are treated as the start, never as NaN', () => {
  for (const timeMs of [-1, -1e9, NaN, Infinity, undefined, 'x']) {
    const d = computeDriftOffset({ timeMs });
    assert.ok(Number.isFinite(d.x) && Number.isFinite(d.y));
  }
});

/* ------------------------------------------------------------ boundaries */

test('the camera centre is clamped so the whole view stays inside the world', () => {
  const zoom = 1;
  const view = { width: 400, height: 300, zoom, world: WORLD };
  assert.deepEqual(clampCameraCenter({ x: -500, y: -500, ...view }), { x: 200, y: 150 });
  assert.deepEqual(clampCameraCenter({ x: 99999, y: 99999, ...view }), { x: WORLD.width - 200, y: WORLD.height - 150 });
  assert.deepEqual(clampCameraCenter({ x: 1200, y: 900, ...view }), { x: 1200, y: 900 }); // already inside: untouched
});

test('a view as big as the world is centred', () => {
  assert.deepEqual(clampCameraCenter({ x: 5, y: 5, width: WORLD.width, height: WORLD.height, zoom: 1, world: WORLD }), { x: WORLD.width / 2, y: WORLD.height / 2 });
});

test('for every screen and moment, the finished camera never shows outside the world', () => {
  for (const screen of SCREENS) {
    for (const focus of [FOCUS, { x: 0, y: 0 }, { x: WORLD.width, y: WORLD.height }, { x: FOUNTAIN.x, y: FOUNTAIN.base }]) {
      for (let timeMs = 0; timeMs < 200000; timeMs += 7919) {
        const cam = computeIntroCamera({ ...screen, timeMs, focus, world: WORLD, camera: CAMERA });
        const halfW = screen.width / cam.zoom / 2;
        const halfH = screen.height / cam.zoom / 2;
        assert.ok(cam.centerX - halfW >= -1e-6 && cam.centerX + halfW <= WORLD.width + 1e-6, `${screen.name} x`);
        assert.ok(cam.centerY - halfH >= -1e-6 && cam.centerY + halfH <= WORLD.height + 1e-6, `${screen.name} y`);
      }
    }
  }
});

test('on a typical phone the view is centred on the plaza focus plus the drift', () => {
  const cam = computeIntroCamera({ width: 393, height: 800, timeMs: 20000, focus: FOCUS, world: WORLD, camera: CAMERA });
  assert.ok(Math.abs(cam.centerX - (FOCUS.x + cam.drift.x)) < 1e-9);
  assert.ok(Math.abs(cam.centerY - (FOCUS.y + cam.drift.y)) < 1e-9);
});

test('a missing or broken focus falls back to the middle of the world', () => {
  for (const focus of [undefined, null, {}, { x: NaN, y: 'a' }]) {
    const cam = computeIntroCamera({ width: 1280, height: 720, reducedMotion: true, focus, world: WORLD, camera: CAMERA });
    assert.equal(cam.centerX, WORLD.width / 2);
    assert.equal(cam.centerY, WORLD.height / 2);
  }
});

test('unmeasured screens still give a finite, valid camera', () => {
  const cam = computeIntroCamera({ width: 0, height: 0, focus: FOCUS, world: WORLD, camera: CAMERA });
  for (const value of [cam.zoom, cam.centerX, cam.centerY]) assert.ok(Number.isFinite(value));
});

test('the maths does not change what it is given and the settings are frozen', () => {
  const args = { width: 393, height: 800, timeMs: 5000, focus: { ...FOCUS }, world: { ...WORLD }, camera: { ...CAMERA } };
  const copy = JSON.parse(JSON.stringify(args));
  computeIntroCamera(args);
  assert.deepEqual(JSON.parse(JSON.stringify(args)), copy);
  assert.ok(Object.isFrozen(INTRO_CAMERA));
});
