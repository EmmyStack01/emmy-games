// Loading progress, stall detection and failure handling for the start-up screen.
//
// PURE LOGIC: no Phaser, no DOM, no timers, no clock. The caller passes the current
// time (`now`, in milliseconds) into every call, so behaviour is exact and testable.
//
// There is deliberately NO minimum loading time anywhere in here: the moment the
// last file is finished the phase moves on, and the caller proceeds straight away.
//
// Typical use (wired up in a later stage):
//   const tracker = new LoadTracker({ files: [{ id: 'emmy_sheet', optional: true }], now: performance.now() });
//   loader.on('fileprogress', (file, fraction) => tracker.fileProgress(file.key, fraction, performance.now()));
//   loader.on('filecomplete', (key) => tracker.fileComplete(key, performance.now()));
//   loader.on('loaderror', (file) => tracker.fileFailed(file.key, performance.now()));
//   ...and call tracker.tick(performance.now()) a few times a second while loading.
//   Render tracker.getView() into the screen.

import { BOOT_TEXT } from './startupText.js';

export const STALL_MS = 8000; // no loading activity for this long = "stalled"

export const PHASE = Object.freeze({
  LOADING: 'loading', // files are downloading
  STALLED: 'stalled', // no activity for STALL_MS; the player is offered choices
  PREPARING: 'preparing', // all files finished (or skipped); building textures, starting saves
  READY: 'ready', // start-up finished; show the intro
  FATAL: 'fatal', // cannot continue; the player is offered a reload
});

export const ACTION = Object.freeze({
  RETRY: 'retry',
  PLAY_ANYWAY: 'playAnyway',
  RELOAD: 'reload',
});

// A file that is still downloading never shows 100%; that is reserved for "really finished".
const PENDING_FRACTION_CAP = 0.99;

export class LoadTracker {
  /**
   * @param {object} options
   * @param {Array<{id: string, optional?: boolean}>} options.files  files that must finish loading.
   *        optional: true means the game can run without it (it has a drawn fallback).
   * @param {number} [options.stallMs]  inactivity needed to count as stalled (default 8000).
   * @param {number} [options.now]      time the loading started.
   */
  constructor({ files = [], stallMs = STALL_MS, now = 0 } = {}) {
    if (!Array.isArray(files)) throw new TypeError('files must be an array');
    if (!Number.isFinite(stallMs) || stallMs <= 0) throw new RangeError('stallMs must be a positive number');

    this.stallMs = stallMs;
    this.files = new Map();
    for (const file of files) {
      const id = file && file.id;
      if (typeof id !== 'string' || id === '') throw new TypeError('every file needs a non-empty string id');
      if (this.files.has(id)) throw new Error(`duplicate file id: ${id}`);
      // status: 'pending' | 'done' | 'failed' | 'skipped'
      this.files.set(id, { optional: file.optional === true, status: 'pending', fraction: 0 });
    }

    this.lastNow = Number.isFinite(now) ? now : 0;
    this.lastActivityAt = this.lastNow;
    this.shown = 0; // the progress shown to the player; never goes backwards
    this.reason = null; // developer-only description of a fatal problem
    this.currentPhase = this.files.size === 0 ? PHASE.PREPARING : PHASE.LOADING;
    if (this.currentPhase === PHASE.PREPARING) this.shown = 1;
  }

  get phase() {
    return this.currentPhase;
  }

  /** Developer-only detail about why start-up failed. Never show this to the player. */
  get debugReason() {
    return this.reason;
  }

  /** Ids of optional files that are missing (failed or skipped), so the game uses its fallback. */
  get fallbackIds() {
    return [...this.files].filter(([, f]) => f.optional && (f.status === 'failed' || f.status === 'skipped')).map(([id]) => id);
  }

  get usedFallback() {
    return this.fallbackIds.length > 0;
  }

  /* ----------------------------------------------------------- events */

  /** Bytes arrived for a file. `fraction` is 0..1. Only genuine forward progress counts as activity. */
  fileProgress(id, fraction, now) {
    const file = this.files.get(id);
    if (!file || !this.isLoading() || file.status !== 'pending') return;
    if (typeof fraction !== 'number' || !Number.isFinite(fraction)) return;
    const time = this.time(now);
    const clamped = Math.min(PENDING_FRACTION_CAP, Math.max(0, fraction));
    if (clamped > file.fraction) {
      file.fraction = clamped;
      this.recompute();
      this.activity(time);
    }
  }

  fileComplete(id, now) {
    const file = this.files.get(id);
    if (!file || !this.isLoading() || file.status !== 'pending') return;
    const time = this.time(now);
    file.status = 'done';
    file.fraction = 1;
    this.recompute();
    this.activity(time);
    this.advanceIfFinished();
  }

  /** A file could not be loaded. Optional file: carry on with the fallback. Required file: fatal. */
  fileFailed(id, now) {
    const file = this.files.get(id);
    if (!file || !this.isLoading() || file.status !== 'pending') return;
    const time = this.time(now);
    this.failFile(id, file);
    if (!this.isLoading()) return; // it was fatal
    this.recompute();
    this.activity(time);
    this.advanceIfFinished();
  }

  /**
   * The loader says it is finished. Anything still pending is treated as failed, so the
   * player can never be left waiting on a file the loader has already given up on.
   */
  loadComplete(now) {
    if (!this.isLoading()) return;
    this.time(now);
    for (const [id, file] of this.files) {
      if (file.status === 'pending') this.failFile(id, file);
      if (!this.isLoading()) return; // fatal
    }
    this.recompute();
    this.advanceIfFinished();
  }

  /** Call regularly while loading. Returns the current phase. */
  tick(now) {
    const time = this.time(now);
    if (this.currentPhase === PHASE.LOADING && time - this.lastActivityAt >= this.stallMs) {
      this.currentPhase = PHASE.STALLED;
    }
    return this.currentPhase;
  }

  /**
   * The player chose Retry. Only valid while stalled. Returns the ids of the files the caller
   * should request again (empty array if retry is not possible right now).
   */
  retry(now) {
    if (this.currentPhase !== PHASE.STALLED) return [];
    const time = this.time(now);
    const ids = [];
    for (const [id, file] of this.files) {
      if (file.status === 'pending') {
        file.fraction = 0; // the new request starts from zero (the shown progress still never goes back)
        ids.push(id);
      }
    }
    this.currentPhase = PHASE.LOADING;
    this.lastActivityAt = time;
    return ids;
  }

  /** True if "Play anyway" is allowed: stalled, and every unfinished file is optional. */
  canPlayAnyway() {
    return this.currentPhase === PHASE.STALLED && this.pendingFiles().every((file) => file.optional);
  }

  /** The player chose "Play anyway". Unfinished optional files are skipped (fallback artwork is used). */
  playAnyway(now) {
    if (!this.canPlayAnyway()) return false;
    this.time(now);
    for (const file of this.pendingFiles()) file.status = 'skipped';
    this.currentPhase = PHASE.PREPARING;
    this.shown = 1;
    return true;
  }

  /** Preparing (textures, saves) is done: show the intro. */
  markReady() {
    if (this.currentPhase !== PHASE.PREPARING) return false;
    this.currentPhase = PHASE.READY;
    return true;
  }

  /** Something unrecoverable happened before start-up finished. Offers the player a reload. */
  fatal(reason = 'unknown') {
    if (this.currentPhase === PHASE.READY || this.currentPhase === PHASE.FATAL) return false;
    this.toFatal(reason);
    return true;
  }

  /* ------------------------------------------------------------- view */

  /** Everything the screen needs to draw. A fresh, frozen object each call. */
  getView() {
    const phase = this.currentPhase;
    const progress = phase === PHASE.PREPARING || phase === PHASE.READY ? 1 : this.shown;
    const percent = Math.min(100, Math.floor(progress * 100 + 1e-9));

    let label;
    let detail = null;
    let actions = [];
    switch (phase) {
      case PHASE.STALLED:
        label = BOOT_TEXT.stalledLabel;
        detail = BOOT_TEXT.stalledDetail;
        actions = this.canPlayAnyway() ? [ACTION.RETRY, ACTION.PLAY_ANYWAY] : [ACTION.RETRY];
        break;
      case PHASE.PREPARING:
        label = BOOT_TEXT.preparing;
        break;
      case PHASE.READY:
        label = BOOT_TEXT.ready;
        break;
      case PHASE.FATAL:
        label = BOOT_TEXT.fatalLabel;
        detail = BOOT_TEXT.fatalDetail;
        actions = [ACTION.RELOAD];
        break;
      default:
        label = BOOT_TEXT.loading;
    }

    return Object.freeze({
      phase,
      progress,
      percent,
      label,
      detail,
      actions: Object.freeze(actions),
      usedFallback: this.usedFallback,
      fallbackIds: Object.freeze(this.fallbackIds),
    });
  }

  /* ---------------------------------------------------------- internals */

  isLoading() {
    return this.currentPhase === PHASE.LOADING || this.currentPhase === PHASE.STALLED;
  }

  time(now) {
    if (Number.isFinite(now)) this.lastNow = now;
    return this.lastNow;
  }

  pendingFiles() {
    return [...this.files.values()].filter((file) => file.status === 'pending');
  }

  activity(time) {
    this.lastActivityAt = time;
    if (this.currentPhase === PHASE.STALLED) this.currentPhase = PHASE.LOADING; // it is moving again
  }

  failFile(id, file) {
    if (file.optional) {
      file.status = 'failed';
    } else {
      this.toFatal(`required file failed: ${id}`);
    }
  }

  toFatal(reason) {
    this.currentPhase = PHASE.FATAL;
    this.reason = String(reason);
  }

  recompute() {
    let sum = 0;
    for (const file of this.files.values()) sum += file.status === 'pending' ? file.fraction : 1;
    const raw = this.files.size === 0 ? 1 : sum / this.files.size;
    this.shown = Math.max(this.shown, Math.min(1, raw));
  }

  advanceIfFinished() {
    if (this.isLoading() && this.pendingFiles().length === 0) {
      this.currentPhase = PHASE.PREPARING;
      this.shown = 1;
    }
  }
}
