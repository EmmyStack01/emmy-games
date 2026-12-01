import Phaser from 'phaser';
import { generateAllTextures } from '../systems/TextureFactory.js';
import { createCharacterAnimations } from '../systems/CharacterAnims.js';
import { CHARACTER } from '../config.js';
import { getSaveManager, startSaveSystem } from '../state/saveSystem.js';
import { ACTION, LoadTracker, PHASE } from '../startup/loadProgress.js';
import { isSkipIntroEnabled } from '../startup/devFlags.js';
import { describeSaveStatus } from '../startup/saveNotice.js';
import { afterNextPaint, BOOT_ACTIVE_CLASS, connectLoader, createBootScreen } from '../ui/BootScreen.js';

// Loads Emmy's sprite sheet and generates all the drawn textures, then starts the game.
// While that happens the boot screen from index.html shows real loading progress.
//
// If the sprite sheet file is missing or too slow, the game still starts and keeps using
// the drawn placeholder character.
//
// BootScene stays the only place that starts the save system, exactly once, in
// prepareAndStart(). The boot screen never reads or changes saved progress.

// Everything the loader must fetch. `optional` means the game can run without it.
const FILES = [{ id: CHARACTER.sheetKey, optional: true }];

const INTRO_SCENE = 'IntroScene'; // where start-up normally ends: the title screen
const GAME_SCENE = 'GameScene'; // where ?skipintro goes (development builds only)
const SAVE_NOTICE_KEY = 'startupSaveNotice'; // read by IntroScene
const PLAY_ANYWAY_FALLBACK_MS = 1500; // see onPlayAnyway()

const now = () => performance.now();

export default class BootScene extends Phaser.Scene {
  constructor() {
    super('BootScene');
  }

  init() {
    // Kept on the scene object so a Retry (which restarts this scene) keeps its progress.
    if (!this.boot) {
      this.boot = {
        screen: createBootScreen(),
        tracker: new LoadTracker({ files: FILES, now: now() }),
        requestIds: FILES.map((file) => file.id), // files to ask the loader for this attempt
        connection: null,
        stopActions: null,
        cancelPaint: null,
        fallbackTimer: null,
        createRan: false,
        preparing: false,
        saveStarted: false,
        finished: false,
        restarting: false,
        fatalLogged: false,
      };
    }
    this.boot.createRan = false;
    this.boot.restarting = false;
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, this.onShutdown, this);
  }

  preload() {
    const boot = this.boot;

    this.load.on(Phaser.Loader.Events.FILE_LOAD_ERROR, this.onFileError, this);

    boot.connection = connectLoader({
      loader: this.load,
      events: Phaser.Loader.Events,
      tracker: boot.tracker,
      now,
      onChange: () => this.refresh(),
    });
    this.load.on(Phaser.Loader.Events.FILE_COMPLETE, this.onFileComplete, this);

    if (!boot.stopActions) boot.stopActions = boot.screen.onAction((action) => this.onAction(action));

    // Phaser skips a file whose texture already exists, so a retry only re-requests what is missing.
    if (boot.requestIds.includes(CHARACTER.sheetKey) && !this.textures.exists(CHARACTER.sheetKey)) {
      this.load.spritesheet(
        CHARACTER.sheetKey,
        `${import.meta.env.BASE_URL}${CHARACTER.sheetPath}`,
        { frameWidth: CHARACTER.frameSize, frameHeight: CHARACTER.frameSize }
      );
    }

    this.refresh();
  }

  create() {
    const boot = this.boot;
    // Cancelling a stalled request makes the loader report "finished" while a Retry is already
    // restarting this scene. That old attempt must not carry on to the game.
    if (!boot || boot.restarting || boot.finished) return;
    boot.createRan = true;

    // Anything the loader never reported on counts as failed (optional files fall back).
    boot.tracker.loadComplete(now());
    this.refresh();

    if (boot.tracker.phase === PHASE.PREPARING) this.beginPreparing();
    // PHASE.FATAL: the screen already shows the message and a Reload button.
  }

  /* ----------------------------------------------------------- the screen */

  refresh() {
    const boot = this.boot;
    if (!boot) return;
    boot.screen.render(boot.tracker.getView());
    if (boot.tracker.phase === PHASE.FATAL) {
      if (!boot.fatalLogged) {
        boot.fatalLogged = true;
        console.error(`[Emmy] Start-up failed: ${boot.tracker.debugReason}`);
      }
      this.stopWatching(); // nothing more to track; the Reload button is all that is left
    }
  }

  onFileError(file) {
    console.warn(`[Emmy] Could not load ${file.src}. Using the placeholder character.`);
  }

  onFileComplete(key) {
    if (key !== CHARACTER.sheetKey || !this.boot) return;
    // Show Emmy on the boot screen, drawn from the image Phaser already decoded (no second download).
    const image = this.textures.get(key)?.getSourceImage?.();
    const frame = {
      x: 0, // first idle column
      y: CHARACTER.rowOfView.front * CHARACTER.frameSize,
      size: CHARACTER.frameSize,
    };
    this.boot.screen.showMascot(image, frame);
  }

  stopWatching() {
    this.boot?.connection?.stop();
  }

  /* --------------------------------------------- stalled-file choices */

  onAction(action) {
    const boot = this.boot;
    if (!boot || boot.finished) return;
    if (action === ACTION.RELOAD) {
      window.location.reload();
    } else if (action === ACTION.RETRY) {
      this.onRetry();
    } else if (action === ACTION.PLAY_ANYWAY) {
      this.onPlayAnyway();
    }
  }

  // Retry: stop waiting on the stalled request and ask for the missing files again.
  // Restarting this scene gives the loader a clean slate; the tracker (kept on the scene)
  // remembers what already finished. The save system is not started until create() finishes
  // the final attempt, so a retry can never start it twice.
  onRetry() {
    const boot = this.boot;
    const ids = boot.tracker.retry(now());
    if (ids.length === 0) return;
    boot.requestIds = ids;
    boot.restarting = true;
    this.stopWatching();
    this.abortInflight();
    this.refresh();
    this.scene.restart();
  }

  // Play anyway: give up on the stalled optional file and carry on with the drawn placeholder.
  // Cancelling the request makes Phaser finish the load, which calls create() as normal. If
  // this browser/Phaser build does not report the cancelled request, prepare directly after a
  // short wait instead, so the button can never do nothing.
  onPlayAnyway() {
    const boot = this.boot;
    if (!boot.tracker.playAnyway(now())) return;
    this.stopWatching();
    this.abortInflight();
    this.refresh();
    boot.fallbackTimer = window.setTimeout(() => {
      boot.fallbackTimer = null;
      if (!boot.createRan) this.beginPreparing();
    }, PLAY_ANYWAY_FALLBACK_MS);
  }

  // Best effort: cancel requests still in flight. Never throws.
  abortInflight() {
    try {
      const files = this.load.inflight ? [...this.load.inflight] : [];
      for (const file of files) {
        try {
          if (typeof file.abort === 'function') file.abort();
          else file.xhrLoader?.abort?.();
        } catch (_) {
          /* ignore: the request is being abandoned anyway */
        }
      }
    } catch (_) {
      /* ignore */
    }
  }

  /* --------------------------------------------------- preparing + hand-off */

  // Shows "Preparing…", lets the browser paint it, THEN does the blocking work.
  beginPreparing() {
    const boot = this.boot;
    if (!boot || boot.preparing || boot.finished) return;
    boot.preparing = true;
    if (boot.fallbackTimer !== null) {
      window.clearTimeout(boot.fallbackTimer);
      boot.fallbackTimer = null;
    }
    this.refresh();
    boot.cancelPaint = afterNextPaint(() => {
      boot.cancelPaint = null;
      this.prepareAndStart();
    });
  }

  prepareAndStart() {
    const boot = this.boot;
    if (!boot || boot.finished) return;

    try {
      generateAllTextures(this);

      if (this.textures.exists(CHARACTER.sheetKey)) {
        createCharacterAnimations(this);
        // frameTotal includes Phaser's internal base frame, so subtract it
        const frames = this.textures.get(CHARACTER.sheetKey).frameTotal - 1;
        console.info(`[Emmy] Sprite sheet loaded (${frames} frames, expected ${CHARACTER.columns * CHARACTER.rows}).`);
      }

      // Load saved progress (money, collected coins) before the world is built.
      // Guarded so it runs exactly once, whatever happens with retries.
      if (!boot.saveStarted) {
        boot.saveStarted = true;
        startSaveSystem();
        this.prepareSaveNotice();
      }
    } catch (error) {
      console.error('[Emmy] Preparing the game failed.', error);
      boot.tracker.fatal('preparing failed');
      this.refresh();
      return;
    }

    // Loading, preparing and the save system are all done. Now leave the loading screen:
    // into the title screen, or (development builds only, ?skipintro) straight into the game.
    // Whichever it is, this is decided only here, so the shortcut can never skip any of the above.
    const skipIntro = isSkipIntroEnabled({ search: window.location.search, isDev: import.meta.env.DEV });
    try {
      // The game's own interface (HUD, joystick) stays hidden through the title screen: the intro
      // reveals it when Play is pressed. Only a direct start reveals it here, just before the
      // scene starts so the HUD can be measured; the loading screen still covers it.
      if (skipIntro) boot.screen.showGameUi();
      this.scene.start(skipIntro ? GAME_SCENE : INTRO_SCENE);
    } catch (error) {
      // Could not leave: keep the game's interface hidden and offer a reload, rather than a dead screen.
      console.error('[Emmy] Could not leave the loading screen.', error);
      document.body?.classList?.add(BOOT_ACTIVE_CLASS);
      boot.tracker.fatal('hand-off failed');
      this.refresh();
      return;
    }

    boot.tracker.markReady();
    boot.finished = true;
    this.stopWatching();
    boot.stopActions?.();
    boot.screen.dismiss(); // quick fade (instant with reduced motion)
  }

  // A friendly one-line notice about the save, for the intro (a later stage) to show.
  // Plain text only, never technical detail. Failing here must never block the game.
  prepareSaveNotice() {
    try {
      const status = getSaveManager()?.getStatus() ?? null;
      this.registry.set(SAVE_NOTICE_KEY, describeSaveStatus(status));
    } catch (_) {
      this.registry.set(SAVE_NOTICE_KEY, null);
    }
  }

  /* ----------------------------------------------------------- clean-up */

  onShutdown() {
    const boot = this.boot;
    if (!boot) return;
    this.stopWatching();
    this.load.off(Phaser.Loader.Events.FILE_COMPLETE, this.onFileComplete, this);
    this.load.off(Phaser.Loader.Events.FILE_LOAD_ERROR, this.onFileError, this);
    boot.cancelPaint?.();
    boot.cancelPaint = null;
    if (boot.fallbackTimer !== null) {
      window.clearTimeout(boot.fallbackTimer);
      boot.fallbackTimer = null;
    }
    if (boot.restarting) {
      boot.preparing = false; // a retry: keep the screen and progress, but start the next attempt clean
      return;
    }
    boot.stopActions?.();
    boot.stopActions = null;
    if (boot.finished) this.boot = null; // the screen is fading away on its own
  }
}
