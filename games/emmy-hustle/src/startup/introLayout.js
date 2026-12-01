// Layout rules for the intro screen. PURE: numbers in, numbers out.
//
// The intro is laid out with CSS. The mascot is a sprite that must sit exactly inside an
// empty "slot" element that CSS positions; these helpers decide the arrangement and how
// big the mascot may be drawn inside that slot.

export const INTRO_LAYOUT = Object.freeze({
  // Landscape screens at most this tall (phones held sideways) put the mascot beside the
  // title. This mirrors the "max-height: 480px" landscape rule already used in style.css;
  // the stylesheet for the intro must use the same number.
  sideMaxHeight: 480,

  // The mascot art is 128px frames. Showing it larger than this many screen pixels per art
  // pixel looks soft, so it is not enlarged past that (it is centred in its slot instead).
  maxDeviceUpscale: 3,
});

function positive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * 'side'    mascot beside the title (landscape phones)
 * 'stacked' mascot above the title (portrait phones, tablets and desktop windows)
 */
export function getIntroArrangement({ width, height } = {}) {
  if (!positive(width) || !positive(height)) return 'stacked';
  return width > height && height <= INTRO_LAYOUT.sideMaxHeight ? 'side' : 'stacked';
}

/**
 * Fits one mascot frame inside a slot, centred, never distorted, never enlarged beyond
 * `maxDeviceUpscale` screen pixels per art pixel.
 *
 * @param {object} args
 * @param {number} args.slotWidth   CSS pixels
 * @param {number} args.slotHeight  CSS pixels
 * @param {number} [args.devicePixelRatio]  screen pixels per CSS pixel (default 1)
 * @param {number} [args.frameSize]  size of one square art frame (default 128)
 * @param {number} [args.feetX]      where his feet are inside the frame, in art pixels (default 64)
 * @param {number} [args.feetY]      (default 122)
 * @param {number} [args.fill]       0..1 share of the slot to use (default 1)
 * @param {number} [args.maxDeviceUpscale]
 * @returns {null | {scale, displayWidth, displayHeight, left, top, feetX, feetY, deviceUpscale, clamped}}
 *   positions are in CSS pixels relative to the slot's top-left corner; null if the input is unusable.
 */
export function fitMascotInSlot({
  slotWidth,
  slotHeight,
  devicePixelRatio = 1,
  frameSize = 128,
  feetX = 64,
  feetY = 122,
  fill = 1,
  maxDeviceUpscale = INTRO_LAYOUT.maxDeviceUpscale,
} = {}) {
  if (!positive(slotWidth) || !positive(slotHeight) || !positive(frameSize)) return null;
  const dpr = positive(devicePixelRatio) ? devicePixelRatio : 1;
  const share = positive(fill) && fill <= 1 ? fill : 1;

  const wanted = (Math.min(slotWidth, slotHeight) * share) / frameSize;
  const limit = maxDeviceUpscale / dpr;
  const clamped = wanted > limit;
  const scale = clamped ? limit : wanted;

  const displayWidth = frameSize * scale;
  const displayHeight = frameSize * scale;
  const left = (slotWidth - displayWidth) / 2;
  const top = (slotHeight - displayHeight) / 2;

  return {
    scale,
    displayWidth,
    displayHeight,
    left,
    top,
    feetX: left + feetX * scale, // where to place a sprite whose origin is at his feet
    feetY: top + feetY * scale,
    deviceUpscale: scale * dpr,
    clamped,
  };
}
