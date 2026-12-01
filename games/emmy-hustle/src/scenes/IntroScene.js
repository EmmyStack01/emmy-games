import Phaser from 'phaser';
import { CAMERA, CHARACTER, WORLD } from '../config.js';
import { PLAZA } from '../data/neighbourhood.js';
import { computeIntroCamera } from '../startup/introCamera.js';
import World from '../systems/World.js';
import { BOOT_ACTIVE_CLASS } from '../ui/BootScreen.js';
import { createIntroScreen } from '../ui/IntroScreen.js';
import { loadGameAudio } from '../audio/gameAudio.js';

// The title screen: the real Orisun Close, seen through a slowly drifting camera, with the
// DOM overlay (title, Emmy, Play, Settings) on top.
//
// What this scene is NOT: there is no player, no coins, no missions, no HUD, no joystick and no
// game input here, and it never reads or writes money, progress or saves. It only builds the
// same World the game uses (a picture of the neighbourhood) from the textures BootScene has
// already generated, which it does not generate again.
//
// Play is the only way into the game, and it goes through one place: startGame().

export const INTRO_SCENE_KEY = 'IntroScene';
export const NEXT_SCENE = 'GameScene';

// BootScene stores the plain-language save notice under this key (see BootScene.prepareSaveNotice).
export const SAVE_NOTICE_KEY = 'startupSaveNotice';

// The view circles around the plaza. It is centred a little below the plaza's middle so the fountain
// sits above Emmy (who stands in the middle of the screen) instead of behind him.
export const INTRO_FOCUS_OFFSET_Y = 70;
export const INTRO_FOCUS = Object.freeze({ x: PLAZA.x + PLAZA.w / 2, y: PLAZA.y + PLAZA.h / 2 + INTRO_FOCUS_OFFSET_Y });

// A texture World needs that BootScene creates. If it is missing the world cannot be drawn.
const WORLD_TEXTURE_PROBE = 'grass';
const PLACEHOLDER_TEXTURE = 'emmy_idle'; // the drawn Emmy, used when the sprite sheet did not load

function prefersReducedMotion() {
  try {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch (_) {
    return false;
  }
}

// Shows the game's own interface (HUD, joystick host). It was hidden for the whole start-up.
function setGameUiVisible(visible) {
  const classes = document.body?.classList;
  if (!classes) return;
  if (visible) classes.remove(BOOT_ACTIVE_CLASS);
  else classes.add(BOOT_ACTIVE_CLASS);
}

export default class IntroScene extends Phaser.Scene {
  constructor() {
    super(INTRO_SCENE_KEY);
  }

  create() {
    this.elapsedMs = 0;
    this.leaving = false; // true from the moment Play (or the fallback) starts the game
    this.handedOff = false; // the overlay is fading out by itself, so shutdown must not cut it short
    this.world = null;
    this.reducedMotion = prefersReducedMotion();

    this.events.once(Phaser.Scenes.Events.SHUTDOWN, this.onShutdown, this);

    // The overlay first: without it there is no Play button, so there is nothing to show.
    this.screen = createIntroScreen({
      onPlay: () => this.startGame(),
      notice: this.registry.get(SAVE_NOTICE_KEY) ?? null,
      reducedMotion: this.reducedMotion,
    });
    if (!this.screen.active) {
      console.warn('[Intro] The title screen could not be shown. Starting the game instead.');
      try {
        this.startGame();
      } catch (error) {
        console.error('[Intro] The game could not be started.', error);
      }
      return;
    }

    this.buildWorld();
    this.showMascot();

    const cam = this.cameras.main;
    cam.setBounds(0, 0, WORLD.width, WORLD.height);
    this.applyCamera();
    this.scale.on(Phaser.Scale.Events.RESIZE, this.applyCamera, this);

    // The theme music plays on the title screen. It is fetched in the background from here, so it can
    // never delay or break the title screen: a failure is logged and the screen carries on in silence.
    // Audio stays locked until the first tap; the audio layer then starts the theme. After Play,
    // GameScene asks for the same track and the audio layer ignores the repeat, so it keeps playing.
    try {
      this.audioLoader = loadGameAudio(this, { events: Phaser.Loader.Events, baseUrl: import.meta.env.BASE_URL, stopMusicOnDispose: false });
    } catch (error) {
      console.warn('[Audio] Could not start loading the game audio; continuing without it.', error);
    }
  }

  update(time, delta) {
    if (this.reducedMotion || !this.screen) return; // reduced motion: a still picture
    this.elapsedMs += delta;
    this.world?.update(time, delta); // the gentle water drift
    this.applyCamera();
  }

  /* ------------------------------------------------------------- world */

  // The same World the game builds. If it cannot be built (a missing texture, an unexpected
  // error) the title screen still works over the plain background.
  buildWorld() {
    if (!this.textures.exists(WORLD_TEXTURE_PROBE)) {
      console.warn('[Intro] The world pictures are not ready, so the title screen has no background.');
      return;
    }
    try {
      this.world = new World(this).build();
    } catch (error) {
      console.error('[Intro] The world background could not be built.', error);
      this.world = null;
    }
  }

  applyCamera() {
    const { width, height } = this.scale;
    const view = computeIntroCamera({
      width,
      height,
      timeMs: this.elapsedMs,
      reducedMotion: this.reducedMotion,
      focus: INTRO_FOCUS,
      world: WORLD,
      camera: CAMERA,
    });
    const cam = this.cameras.main;
    cam.setZoom(view.zoom);
    cam.centerOn(view.centerX, view.centerY);
  }

  /* ------------------------------------------------------------ mascot */

  // Emmy from the sprite sheet, or the drawn placeholder if the sheet did not load.
  showMascot() {
    try {
      if (this.textures.exists(CHARACTER.sheetKey)) {
        this.screen.showMascot(this.textures.get(CHARACTER.sheetKey).getSourceImage(), { sheet: true });
      } else if (this.textures.exists(PLACEHOLDER_TEXTURE)) {
        this.screen.showMascot(this.textures.get(PLACEHOLDER_TEXTURE).getSourceImage(), { sheet: false });
      }
    } catch (_) {
      /* the mascot is decoration; the title screen works without it */
    }
  }

  /* ------------------------------------------------------ into the game */

  // The one way out of the intro. Called by the Play button (and by the fallback when the
  // overlay cannot be shown). It runs at most once. Nothing starts the game before this.
  startGame() {
    if (this.leaving) return false;
    this.leaving = true;
    try {
      setGameUiVisible(true); // before the scene starts, so the HUD can be measured; the overlay still covers it
      this.scene.start(NEXT_SCENE);
    } catch (error) {
      // Could not start: put everything back so Play can be pressed again.
      this.leaving = false;
      setGameUiVisible(false);
      throw error;
    }
    this.handedOff = true;
    this.screen?.dismiss(); // releases the settings panel at once, then fades out in 200 ms or less
    return true;
  }

  /* ----------------------------------------------------------- cleanup */

  onShutdown() {
    this.scale.off(Phaser.Scale.Events.RESIZE, this.applyCamera, this);
    // Stop listening to the audio loader. The music itself is NOT stopped: it carries on into the game.
    if (this.audioLoader) this.audioLoader.dispose();
    this.audioLoader = null;
    // After Play the overlay is already fading out on its own and removes itself.
    if (!this.handedOff) this.screen?.destroy();
    this.screen = null;
    this.world = null; // Phaser removes the world's pictures with the scene
  }
}
