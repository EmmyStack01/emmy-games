// Makes sure "Play" can only enter the game once, however fast or often it is pressed
// (double-taps, tap + Enter key, a held key repeating).
//
// PURE and synchronous on purpose: the real action (starting the game scene) must run
// directly inside the player's tap, which later also lets the browser start sound.

/**
 * @param {() => void} enter  does the actual entering. Must be synchronous.
 * @returns {{ press(): boolean, readonly entered: boolean }}
 *   press() returns true the one time it entered, false for every other press.
 *   If `enter` throws, the gate re-opens (so the player is never locked out) and the error is rethrown.
 */
export function createPlayGate(enter) {
  if (typeof enter !== 'function') throw new TypeError('createPlayGate needs a function');
  let entered = false;
  return {
    press() {
      if (entered) return false;
      entered = true; // set first, so a press made from inside `enter` is also ignored
      try {
        enter();
      } catch (error) {
        entered = false;
        throw error;
      }
      return true;
    },
    get entered() {
      return entered;
    },
  };
}
