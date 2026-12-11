import Phaser from 'phaser';
import './style.css';
import BootScene from './scenes/BootScene.js';
import IntroScene from './scenes/IntroScene.js';
import GameScene from './scenes/GameScene.js';
import audio from './audio/AudioManager.js';
import vatar from './vatar/vatar.js';
import purchases from './vatar/purchases.js';

const config = {
  type: Phaser.AUTO,
  parent: 'game-container',
  backgroundColor: '#1d2640',
  scale: {
    // Canvas always fills the screen; GameScene adjusts camera zoom to suit.
    mode: Phaser.Scale.RESIZE,
    width: '100%',
    height: '100%',
  },
  physics: {
    default: 'arcade',
    arcade: { gravity: { y: 0 }, debug: false },
  },
  render: {
    antialias: true,
    powerPreference: 'high-performance',
  },
  input: { activePointers: 3 },
  disableContextMenu: true,
  banner: false,
  scene: [BootScene, IntroScene, GameScene],
};

const game = new Phaser.Game(config);

// Hand Phaser's sound manager to the one shared audio layer. It adds no listeners of its own, plays
// nothing yet, and is refused automatically for a game with no audio. A failure here must never stop
// the game from starting, so it is logged and the rest of start-up carries on.
try {
  audio.attach(game);
} catch (error) {
  console.error('[Audio] Could not attach the audio layer to the game; continuing without it.', error);
}

// Vatar (the Vatar Games SDK, loaded by its own tag in index.html). Started after the game and the audio
// layer exist, and deliberately not waited for: outside Vatar, offline or with the SDK blocked it settles
// on its own and the game plays exactly as before. start() never throws or rejects; the guard is a
// second layer so nothing about Vatar can stop start-up.
try {
  vatar.start({ game, audio });
} catch (error) {
  console.warn('[Vatar] Could not start the Vatar connection; continuing without it.', error);
}

// Vatar purchases: follows the Vatar connection above and does nothing at all until the game is running
// inside Vatar. Ownership of the one product ("emmy_starter_outfit") comes only from the purchases
// backend, never from the save. start() never throws or waits; the guard is a second layer, as above.
try {
  purchases.start({ vatar });
} catch (error) {
  console.warn('[Purchases] Could not start the purchases connection; continuing without it.', error);
}

// ---------------------------------------------------------------------------
// Keep the canvas matched to the real screen size.
// Mobile browsers often fire "resize" / "orientationchange" before the layout
// has finished updating, so Phaser can read stale dimensions after rotation.
// This compares the container's actual size with the canvas and fixes any gap.
// ---------------------------------------------------------------------------
const container = document.getElementById('game-container');

function syncCanvasSize() {
  if (!container) return;
  const width = Math.round(container.clientWidth);
  const height = Math.round(container.clientHeight);
  if (width <= 0 || height <= 0) return;
  if (width !== game.scale.width || height !== game.scale.height) {
    game.scale.resize(width, height);
  }
}

// Main fix: fires whenever the container's real size changes.
if (container && 'ResizeObserver' in window) {
  new ResizeObserver(syncCanvasSize).observe(container);
}

// Backups for older browsers, and for rotation timing quirks: re-check a few
// times while the browser finishes its layout.
const syncSoon = () => {
  [0, 100, 300, 600, 1000].forEach((ms) => setTimeout(syncCanvasSize, ms));
};
window.addEventListener('resize', syncCanvasSize);
window.addEventListener('orientationchange', syncSoon);
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', syncSoon);
}

// Handy for poking around in the browser console during development.
if (import.meta.env.DEV) {
  window.__emmy = game;
  window.__emmyAudio = audio;
  window.__emmyVatar = vatar;
  window.__emmyPurchases = purchases.consoleApi();
}