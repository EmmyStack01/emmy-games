// TEST-ONLY. GameState.js does `import Phaser from 'phaser'` just to extend Phaser's
// event emitter, and Phaser cannot be loaded in plain Node (it needs a browser).
// This loader hook swaps the bare import "phaser" for a tiny stand-in built on Node's
// own EventEmitter, so the real GameState.js and Coins.js can be tested unchanged.
// The game and the Vite build never use this file.

const STUB_URL = 'emmys-hustle-test:phaser-stub';

// Only what the code under test touches. Scene lets scene classes load (they are built by hand in
// tests); RandomDataGenerator is a small deterministic stand-in for World's flower scatter.
const STUB_SOURCE = `
import { EventEmitter } from 'node:events';
class Scene {
  constructor(config) {
    this.sys = { settings: { key: typeof config === 'string' ? config : config && config.key } };
  }
}
class RandomDataGenerator {
  constructor() { this.state = 12345; }
  frac() { this.state = (this.state * 1103515245 + 12345) % 2147483648; return this.state / 2147483648; }
  between(min, max) { return Math.floor(min + this.frac() * (max - min + 1)); }
  pick(list) { return list[this.between(0, list.length - 1)]; }
}
export default {
  Events: { EventEmitter },
  Scene,
  Scale: { Events: { RESIZE: 'resize' } },
  Scenes: { Events: { SHUTDOWN: 'shutdown' } },
  Loader: { Events: { FILE_PROGRESS: 'fileprogress', FILE_COMPLETE: 'filecomplete', FILE_LOAD_ERROR: 'loaderror', COMPLETE: 'complete' } },
  Math: { Clamp: (v, lo, hi) => Math.min(Math.max(v, lo), hi), RandomDataGenerator },
};
`;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'phaser') return { url: STUB_URL, shortCircuit: true };
  return nextResolve(specifier, context);
}

// Vite replaces `import.meta.env.X` while building; plain Node has no `import.meta.env`. For game
// source files only, tests read it from `globalThis.__viteEnv` (default: a production build), so a
// test can switch between a development and a production build. The game itself is untouched.
const DEFAULT_ENV = '{ BASE_URL: "/emmy-hustle/", DEV: false, PROD: true }';

export async function load(url, context, nextLoad) {
  if (url === STUB_URL) return { format: 'module', source: STUB_SOURCE, shortCircuit: true };
  const result = await nextLoad(url, context);
  if (url.startsWith('file:') && url.includes('/src/') && result.format === 'module' && result.source) {
    const text = result.source.toString();
    if (text.includes('import.meta.env')) {
      return { ...result, source: text.replaceAll('import.meta.env', `(globalThis.__viteEnv ?? ${DEFAULT_ENV})`) };
    }
  }
  return result;
}
