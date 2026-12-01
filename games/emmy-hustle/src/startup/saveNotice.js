// Turns the save system's status into a short, friendly notice for the player (or nothing).
//
// PURE: it only reads the status object. It never touches storage and never changes saves.
// Wiring (a later stage) passes `getSaveManager()?.getStatus() ?? null`.
//
// The status comes from SaveManager.getStatus():
//   { source: 'main' | 'backup' | 'new', readOnly, readOnlyReason, preserved: [...] , ... }

import { SAVE_NOTICE_TEXT } from './startupText.js';

export const SAVE_NOTICE = Object.freeze({
  UNAVAILABLE: 'saving-unavailable', // this browser cannot save at all
  PAUSED: 'saving-paused', // saving is switched off on purpose to protect existing data
  RESTORED: 'restored-backup', // progress was recovered from the backup copy
  FRESH: 'started-fresh', // saved data was unreadable; a new game was started
});

// Reasons that mean "this browser cannot store anything".
const UNAVAILABLE_REASONS = new Set(['no-storage', 'storage-unreadable']);

function notice(kind, tone) {
  return Object.freeze({ kind, tone, text: SAVE_NOTICE_TEXT[kind] });
}

/**
 * @param {object|null|undefined} status  SaveManager status, or null when there is no save system.
 * @returns {{kind: string, tone: 'warning'|'info', text: string} | null}  null = nothing to say.
 */
export function describeSaveStatus(status) {
  // No save system at all (or something that is not a status): saving cannot be relied on.
  if (status === null || status === undefined || typeof status !== 'object') {
    return notice(SAVE_NOTICE.UNAVAILABLE, 'warning');
  }

  // Read-only: progress will not be written. Say why in one friendly sentence.
  if (status.readOnly === true) {
    return UNAVAILABLE_REASONS.has(status.readOnlyReason)
      ? notice(SAVE_NOTICE.UNAVAILABLE, 'warning')
      : notice(SAVE_NOTICE.PAUSED, 'warning');
  }

  if (status.source === 'backup') return notice(SAVE_NOTICE.RESTORED, 'info');

  // A brand-new game is normal. A new game because saved data was unreadable is worth a sentence.
  if (status.source === 'new' && Array.isArray(status.preserved) && status.preserved.length > 0) {
    return notice(SAVE_NOTICE.FRESH, 'warning');
  }

  return null; // healthy; say nothing (also ignores harmless repairs listed in status.warnings)
}
