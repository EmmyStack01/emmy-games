OPTIONAL, NOT PART OF THE GAME, THE BUILD OR `npm test`. No new dependencies, no audio files.

Checks the AudioManager against the REAL Phaser installed in node_modules, in a real browser.

How to run (Command Prompt):
  cd path\to\emmy-games\games\emmy-hustle
  npm run dev
Then open, in Chrome:
  http://localhost:5173/emmy-hustle/_browser-checks-optional/phaser-audio-contract/index.html
(use the address Vite prints). For Android Chrome: `npm run dev -- --host`, then use the Network address.

Part 1 runs on load. Part 2 needs one tap on the button (browsers only unlock audio after a real gesture).
Keep the tab visible and in front while it runs (a hidden tab pauses Phaser's loop and the timing checks will fail).
The page ends with a line "CONTRACT SUMMARY: n PASS, n FAIL, n INFO". Send that line and any FAIL lines back.
Part 2 plays a few very quiet generated tones (no files). Nothing here touches saved settings or progress.
