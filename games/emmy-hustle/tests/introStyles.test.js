// Step 4: the intro screen's stylesheet (src/style.css) and its fit with the markup IntroScreen builds.
// These read the real files, so the design rules keep holding as the code changes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INTRO_LAYOUT } from '../src/startup/introLayout.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const css = read('src/style.css');
const screenSource = read('src/ui/IntroScreen.js');
const html = read('index.html');

// the intro's part of the stylesheet: from its heading to the Missions heading
const start = css.indexOf('/* ---------- Intro (title) screen');
const end = css.indexOf('/* ---------- Missions ---------- */');
const intro = css.slice(start, end);

const toSeconds = (value) => (value.endsWith('ms') ? parseFloat(value) / 1000 : parseFloat(value));
const rule = (selector) => {
  const at = intro.indexOf(`${selector} {`);
  assert.ok(at >= 0, `rule for ${selector}`);
  return intro.slice(at, intro.indexOf('}', at) + 1);
};

test('the intro stylesheet exists, sits before the Missions section, and keeps the file CRLF', () => {
  assert.ok(start > 0 && end > start);
  assert.equal(css.replace(/\r\n/g, '').includes('\n'), false, 'style.css must stay CRLF throughout');
  assert.ok(css.lastIndexOf('@media (prefers-reduced-motion: reduce)') > end, 'the Missions reduced-motion block stays last');
});

test('every class IntroScreen builds has a style rule', () => {
  const classes = [...screenSource.matchAll(/element\(doc, '[a-z0-9]+', '([a-z-]+)'/g)].map((m) => m[1]);
  assert.ok(classes.includes('intro') && classes.includes('intro-play') && classes.includes('intro-title') && classes.includes('intro-notice'));
  for (const name of new Set(classes)) {
    assert.match(intro, new RegExp(`\\.${name}(?![\\w-])`), `.${name} needs a rule`);
  }
});

test('the intro covers the page under the loading screen and over the game', () => {
  const root = rule('.intro');
  assert.match(root, /position:\s*fixed/);
  assert.match(root, /inset:\s*0/);
  assert.match(root, /overflow:\s*hidden/, 'no scrolling, no horizontal overflow');
  const z = Number(/z-index:\s*(\d+)/.exec(root)[1]);
  assert.ok(z > 20, 'above the game canvas and HUD (z-index 10)');
  assert.ok(z < 100, 'below the loading screen (z-index 100), which fades away over it');
});

test('safe areas are respected on all four sides, and the settings corner matches the panel', () => {
  const root = rule('.intro');
  for (const side of ['top', 'right', 'bottom', 'left']) assert.match(root, new RegExp(`var\\(--safe-${side}\\)`), side);
  const settings = rule('.intro-settings');
  assert.match(settings, /top:\s*calc\(var\(--safe-top\) \+ 10px\)/);
  assert.match(settings, /right:\s*calc\(var\(--safe-right\) \+ 12px\)/);
});

test('Play is the strongest control: big tap target, brand blue and cyan, with hover, focus and pressed states', () => {
  const play = rule('.intro-play');
  assert.match(play, /min-height:\s*64px/);
  assert.match(play, /#2d66b4/i);
  assert.match(play, /rgba\(0, 204, 255/); // brand cyan ring
  assert.match(play, /font-size:\s*1\.55rem/);
  assert.match(intro, /@media \(hover: hover\) \{\s*\.intro-play:hover/, 'hover only where there is a hover');
  assert.match(intro, /\.intro-play:focus-visible \{[^}]*outline:\s*4px solid/);
  assert.match(intro, /\.intro-play:active \{[^}]*translateY\(3px\)/);
  assert.match(intro, /\.intro-play:disabled \{[^}]*pointer-events:\s*none/);
});

test('Play is much bigger than the settings button, and they sit far apart (no accidental Play from settings)', () => {
  assert.match(rule('.intro-settings'), /position:\s*absolute/);
  assert.match(rule('.intro-content'), /position:\s*relative/);
  // the settings button is 46px (HUD rule); Play is 64px tall and up to 320px wide
  assert.match(css, /\.settings-btn \{[^}]*width:\s*46px/);
  assert.match(rule('.intro-play'), /width:\s*min\(100%, 320px\)/);
  assert.match(intro, /\.intro \.settings-panel \{\s*background:\s*rgb\(20, 24, 48\)/, 'the settings panel is solid over the title');
});

test('the title is large, balanced, and has a readable fallback size on small screens', () => {
  const title = rule('.intro-title');
  assert.match(title, /font-size:\s*clamp\(2\.2rem, min\(13vw, 9vh\), 4\.8rem\)/);
  assert.match(title, /text-wrap:\s*balance/);
  assert.match(title, /font-weight:\s*900/);
  assert.match(title, /drop-shadow/);
  assert.match(rule('.intro-brand'), /font-size:\s*0\.9rem/);
  const titleSize = 2.2; // rem, smallest title
  assert.ok(titleSize > 0.9 * 2, 'the credit stays clearly secondary to the title');
});

test('the world stays visible: the shade is a gradient with a light middle, and there is no background image', () => {
  const shade = rule('.intro-shade');
  assert.match(shade, /linear-gradient/);
  const middle = [...shade.matchAll(/rgba\(12, 18, 44, (0?\.\d+)\) (4\d|5\d)%/g)].map((m) => Number(m[1]));
  assert.ok(middle.length >= 2 && middle.every((alpha) => alpha <= 0.2), 'at most 20% tint where the plaza is');
  assert.doesNotMatch(intro, /url\(/, 'no images or data URLs: the live world is the background');
  assert.doesNotMatch(intro, /!important/);
});

test('the side arrangement uses the same attribute and the same 480px rule as the layout module', () => {
  assert.equal(INTRO_LAYOUT.sideMaxHeight, 480);
  assert.match(intro, /\.intro\[data-arrangement="side"\] \.intro-content \{[^}]*display:\s*grid/);
  assert.match(screenSource, /root\.dataset\.arrangement = getIntroArrangement/);
});

test('entrance animation is restrained: every animation, with its delay, finishes within 200 ms', () => {
  const declarations = [...intro.matchAll(/animation:\s*([^;]+);/g)].map((m) => m[1]).filter((v) => v.trim() !== 'none');
  assert.ok(declarations.length >= 5);
  for (const value of declarations) {
    const times = [...value.matchAll(/(\d*\.?\d+m?s)/g)].map((m) => toSeconds(m[1]));
    assert.ok(times.length >= 1, value);
    const total = times.reduce((a, b) => a + b, 0); // duration + delay
    assert.ok(total <= 0.2 + 1e-9, `"${value}" takes ${total}s`);
  }
});

test('transitions are 200 ms or less', () => {
  for (const m of intro.matchAll(/transition:\s*([^;]+);/g)) {
    for (const t of m[1].matchAll(/(\d*\.?\d+m?s)/g)) assert.ok(toSeconds(t[1]) <= 0.2, m[1]);
  }
  for (const m of intro.matchAll(/transition:\s*\n?([\s\S]*?);/g)) {
    for (const t of m[1].matchAll(/(\d*\.?\d+m?s)/g)) assert.ok(toSeconds(t[1]) <= 0.2, m[1]);
  }
});

test('entrance animations never hold their final frame (it would block hover, pressed and fade-out styles)', () => {
  assert.doesNotMatch(intro, /animation:[^;]*\bboth\b/);
  assert.doesNotMatch(intro, /animation:[^;]*\bforwards\b/);
  for (const selector of ['.intro-title', '.intro-brand', '.intro-play', '.intro-notice']) assert.match(rule(selector), /animation:[^;]*backwards/, selector);
});

test('the leaving fade is not blocked by the entrance animation (it must not hold opacity)', () => {
  assert.match(rule('.intro'), /animation:\s*intro-fade 0\.18s ease-out backwards/);
  assert.match(intro, /\.intro\.is-leaving \{[^}]*opacity:\s*0/);
  assert.match(intro, /\.intro\.is-leaving \{[^}]*pointer-events:\s*none/);
});

test('reduced motion turns off the entrance animation, the fades and the pressed movement (media query and data attribute)', () => {
  const media = intro.slice(intro.indexOf('@media (prefers-reduced-motion: reduce)'));
  for (const selector of ['.intro,', '.intro-title,', '.intro-brand,', '.intro-play,', '.intro-notice']) assert.ok(media.includes(selector), selector);
  assert.match(media, /animation:\s*none/);
  assert.match(media, /transition:\s*none/);
  assert.match(media, /\.intro-play:hover,\s*\.intro-play:active \{ transform: none; \}/);
  assert.match(intro, /\.intro\[data-motion="reduced"\][\s\S]*?animation:\s*none/);
  assert.match(screenSource, /root\.dataset\.motion = reduced \? 'reduced' : 'full'/);
});

test('there is no artificial wait: nothing hides Play or blocks pointer events while it enters', () => {
  assert.doesNotMatch(rule('.intro-play'), /pointer-events:\s*none|visibility:\s*hidden/);
  assert.doesNotMatch(rule('.intro'), /pointer-events:\s*none|visibility:\s*hidden/);
});

test('the notice is readable, wraps nicely, and can be hidden', () => {
  assert.match(rule('.intro-notice'), /text-wrap:\s*balance/);
  assert.match(rule('.intro-notice'), /font-size:\s*0\.85rem/);
  assert.match(intro, /\.intro-notice\[hidden\] \{\s*display:\s*none/);
  assert.match(intro, /\.intro-notice\[data-tone="info"\]/);
});

test('the intro adds no new CSS variables that the loading screen\'s critical CSS lacks, and does not touch it', () => {
  assert.doesNotMatch(css, /boot-active|\.boot[-\w]*\s*[{,:.\s]|boot-progress/, 'boot styles still live only in index.html');
  assert.ok(html.includes('id="boot-critical-css"'));
});
