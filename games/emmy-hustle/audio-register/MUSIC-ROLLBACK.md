# Rolling back the Emmy's Hustle music

This undoes the official music ("Emmy_Hustle_Loop_v4_96bpm.ogg", key `music-emmy-hustle-theme`) and puts
the music back to how it was before: **awaiting**, with no file. Nothing else is touched.

It does NOT touch the AudioManager, Settings, the eight approved sound effects and their licence evidence,
or `publish.json`. All paths below are inside `games/emmy-hustle/`.

## Fastest way: restore from the version before this integration

That version is `emmy-games-corrected.zip` (the project as returned before the official music was added).

Delete:

- `public/assets/audio/music/music-emmy-hustle-theme.ogg` (and the now-empty `music` folder)
- `audio-register/evidence/music-emmy-hustle-theme/` (the whole folder: the untouched original and the provenance statement)
- `tests/musicIntegration.test.js`
- `audio-register/MUSIC-ROLLBACK.md` (this file, optional)

Restore these files from that ZIP, replacing the current ones:

- `audio-register/audio-register.json` (its music entry goes back to `music-orisun-theme`, awaiting)
- `src/audio/cues.js` (the music cue goes back to `orisun-theme`, key `music-orisun-theme`, level 0.8)
- `src/audio/gameAudio.js` (`MUSIC_CUE` goes back to `orisun-theme`)
- `src/scenes/IntroScene.js` (the title screen loads no audio again, so it is silent as before)
- `tests/audioGame.test.js`, `tests/audioCues.test.js`, `tests/audioRegister.test.js`,
  `tests/settingsPanelAudio.test.js`, `tests/auditionReadiness.test.js` (they follow the old identifier)

## What the music register entry looks like again after rollback

Inside `audio-register/audio-register.json`, as the first entry:

    "music-orisun-theme": {
      "key": "music-orisun-theme",
      "file": null,
      "status": "awaiting",
      "plannedSource": "Stable Audio (hosted Free plan) once its licence and cost have been checked and you approve a generation; self-hosted route is the uncleared contingency"
    },

The eight `sfx-*` entries stay exactly as they are.

## Check it worked

From `games/emmy-hustle`:

    npm test
    npm run audio:check

`audio:check` should list `music-orisun-theme` as awaiting and the eight effects as approved ("8 of 9 files in
place"). `npm run audio:check -- --strict` and `npm run build:release` fail until a new music track is
imported and approved; the ordinary `npm run build` is not affected.

## Notes

- Rolling back never needs the AudioManager, Settings, or any sound effect to change.
- `stopMusicOnDispose` in `src/audio/gameAudio.js` (the option that lets the title screen hand the music
  on) is harmless if left in after rollback: its default is the old behaviour.
- A different track can be added later with the existing workflow: `npm run audio:import`, listen to it in
  the game, then `npm run audio:approve`.
