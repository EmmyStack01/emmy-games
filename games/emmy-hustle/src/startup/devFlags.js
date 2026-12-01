// Development-only switches. PURE: the caller passes in the URL query string and whether this
// is a development build (Vite's import.meta.env.DEV), so production behaviour is provable.
//
//   ?skipintro   go straight from loading into the game (development only)
//
// In a production build isDev is false, so the answer is ALWAYS false, whatever the URL says.

const OFF_VALUES = new Set(['0', 'false', 'off', 'no']);

/**
 * @param {object} args
 * @param {string} args.search  e.g. window.location.search
 * @param {boolean} args.isDev  must be exactly `true` (import.meta.env.DEV) or the shortcut is off
 */
export function isSkipIntroEnabled({ search = '', isDev = false } = {}) {
  if (isDev !== true) return false; // strict: truthy values such as 'true' or 1 do not count
  if (typeof search !== 'string') return false;
  const params = new URLSearchParams(search);
  if (!params.has('skipintro')) return false;
  return !OFF_VALUES.has(params.get('skipintro').trim().toLowerCase());
}
