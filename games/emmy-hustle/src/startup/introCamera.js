// Camera maths for the intro screen's live view of Orisun Close. PURE: numbers in, numbers out.
// No clock, no browser, no Phaser: the caller passes the time, the screen size, whether the
// player prefers reduced motion, and the world / camera settings (from config.js).
//
// The intro never moves a player or reads input; it only places the camera. The view drifts
// very slowly around a focus point (e.g. the plaza and fountain) so the scene feels alive
// without pulling attention away from the title and the Play button. With reduced motion
// the camera does not drift at all.

export const INTRO_CAMERA = Object.freeze({
  // 1 = the same zoom rules as the game. Tune here to make the title view a little closer/wider.
  zoomFactor: 1,

  // How far the view wanders from its focus, in world units. Small on purpose.
  driftAmplitudeX: 70,
  driftAmplitudeY: 36,

  // A full there-and-back takes about a minute (different periods so it never feels like a loop).
  driftPeriodXMs: 64000,
  driftPeriodYMs: 88000,
});

function positive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function finite(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

/**
 * Camera zoom for a screen: roughly the same amount of world visible on a phone, tablet or
 * desktop, and never so far out that the view is larger than the world.
 * (Same rules as GameScene.applyZoom, scaled by INTRO_CAMERA.zoomFactor.)
 *
 * @param {object} args
 * @param {number} args.width   screen width (CSS pixels)
 * @param {number} args.height  screen height (CSS pixels)
 * @param {{width:number,height:number}} args.world
 * @param {{targetShortSide:number,minZoom:number,maxZoom:number}} args.camera
 */
export function computeIntroZoom({ width, height, world, camera, zoomFactor = INTRO_CAMERA.zoomFactor }) {
  if (!positive(width) || !positive(height)) return camera.minZoom; // not measured yet: a safe, wide view
  const factor = positive(zoomFactor) ? zoomFactor : 1;
  const wanted = clamp((Math.min(width, height) / camera.targetShortSide) * factor, camera.minZoom, camera.maxZoom);
  const mustFit = Math.max(width / world.width, height / world.height);
  return Math.max(wanted, mustFit);
}

/**
 * How far the view has drifted from its focus at a given moment, in world units.
 * Starts at (0, 0), stays within the amplitudes, and is exactly (0, 0) for reduced motion.
 */
export function computeDriftOffset({ timeMs = 0, reducedMotion = false, config = INTRO_CAMERA } = {}) {
  if (reducedMotion === true) return { x: 0, y: 0 };
  const t = finite(timeMs) < 0 ? 0 : finite(timeMs);
  const tau = Math.PI * 2;
  return {
    x: config.driftAmplitudeX * Math.sin((tau * t) / config.driftPeriodXMs),
    y: config.driftAmplitudeY * Math.sin((tau * t) / config.driftPeriodYMs),
  };
}

/** The fastest the drift ever moves, in world units per second (a way to prove it is subtle). */
export function maxDriftSpeed(config = INTRO_CAMERA) {
  const tau = Math.PI * 2;
  const x = (config.driftAmplitudeX * tau) / (config.driftPeriodXMs / 1000);
  const y = (config.driftAmplitudeY * tau) / (config.driftPeriodYMs / 1000);
  return Math.hypot(x, y);
}

/**
 * Moves a wanted camera centre so the whole view stays inside the world.
 * `width`/`height` are the screen size; the view covers width/zoom by height/zoom world units.
 */
export function clampCameraCenter({ x, y, width, height, zoom, world }) {
  const halfW = width / zoom / 2;
  const halfH = height / zoom / 2;
  return {
    x: halfW * 2 >= world.width ? world.width / 2 : clamp(x, halfW, world.width - halfW),
    y: halfH * 2 >= world.height ? world.height / 2 : clamp(y, halfH, world.height - halfH),
  };
}

/**
 * Everything the scene needs for one frame: the zoom and where the camera should be centred.
 *
 * @param {object} args
 * @param {number} args.width
 * @param {number} args.height
 * @param {number} [args.timeMs]         time since the intro started
 * @param {boolean} [args.reducedMotion] true = no drift
 * @param {{x:number,y:number}} args.focus  the world point the view circles around
 * @param {{width:number,height:number}} args.world
 * @param {{targetShortSide:number,minZoom:number,maxZoom:number}} args.camera
 * @returns {{ zoom:number, centerX:number, centerY:number, drift:{x:number,y:number} }}
 */
export function computeIntroCamera({ width, height, timeMs = 0, reducedMotion = false, focus, world, camera }) {
  const zoom = computeIntroZoom({ width, height, world, camera });
  const drift = computeDriftOffset({ timeMs, reducedMotion });
  const wantedX = finite(focus?.x, world.width / 2) + drift.x;
  const wantedY = finite(focus?.y, world.height / 2) + drift.y;
  const safeWidth = positive(width) ? width : world.width * zoom;
  const safeHeight = positive(height) ? height : world.height * zoom;
  const center = clampCameraCenter({ x: wantedX, y: wantedY, width: safeWidth, height: safeHeight, zoom, world });
  return { zoom, centerX: center.x, centerY: center.y, drift };
}
