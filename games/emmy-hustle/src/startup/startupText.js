// Every word the player can see during start-up (loading, failure, save notices).
// Kept in one pure file so the wording can be reviewed and tested in one place.
//
// Rule: plain, friendly language. Never show technical terms or error details.
// (The tests in tests/startupText.test.js enforce this.)

export const BOOT_TEXT = Object.freeze({
  title: "Emmy's Hustle",
  brandLine: 'A game by Emmy STACK01',

  loading: 'Loading…',
  preparing: 'Preparing…',
  ready: 'Ready',

  stalledLabel: 'Still loading…',
  stalledDetail: 'Some artwork is taking longer than usual. You can try again, or play with simple graphics.',

  fatalLabel: 'Something went wrong',
  fatalDetail: "The game couldn't start. Please reload and try again.",

  play: 'Play',
  settings: 'Settings',
  retry: 'Retry',
  playAnyway: 'Play anyway',
  reload: 'Reload',
});

// What each start-up notice says. Keys match SAVE_NOTICE in saveNotice.js.
export const SAVE_NOTICE_TEXT = Object.freeze({
  'saving-unavailable': "Saving isn't available right now, so your progress won't be kept. You can still play.",
  'saving-paused': 'Saving is paused to protect your existing progress. You can still play.',
  'restored-backup': 'Your saved progress was restored from a backup.',
  'started-fresh': "Your saved progress couldn't be read, so you're starting fresh. The old data was set aside.",
});
