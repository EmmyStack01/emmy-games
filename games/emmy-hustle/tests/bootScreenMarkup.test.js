// Stage 2 guards: the static boot screen in index.html, its styles, and how BootScene uses it.
// These read the real files, so they keep protecting the rules as the code changes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOOT_TEXT } from '../src/startup/startupText.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const html = read('index.html');
const css = read('src/style.css');
// The boot screen's styles live inline in the page head (see the critical-CSS tests below).
const criticalCss = /<style id="boot-critical-css">([\s\S]*?)<\/style>/.exec(html)?.[1] ?? '';
const bootScene = read('src/scenes/BootScene.js');
const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
const attr = (name) => new RegExp(`${name}="([^"]*)"`).exec(html)?.[1];
const textOf = (selectorFragment) => new RegExp(`${selectorFragment}[^>]*>([^<]*)<`).exec(html)?.[1];

test('the boot screen is plain markup inside #app, before the game script, and the body starts in boot mode', () => {
  assert.match(html, /<body class="boot-active">/);
  const app = html.indexOf('<div id="app">');
  const boot = html.indexOf('id="boot-screen"');
  const script = html.indexOf('<script type="module"');
  assert.ok(app >= 0 && boot > app && script > boot, 'boot screen must come before the module script');
});

test('the page shows the title and the Emmy STACK01 credit from the very first paint', () => {
  assert.match(html, /<h1 class="boot-title">Emmy's <span>Hustle<\/span><\/h1>/);
  assert.match(html, /<span>A game by Emmy STACK01<\/span>/);
  assert.match(html, /<title>Emmy's Hustle<\/title>/);
});

test('static wording matches src/startup/startupText.js', () => {
  assert.equal(textOf('data-boot="label"'), BOOT_TEXT.loading);
  assert.equal(textOf('data-action="retry"'), BOOT_TEXT.retry);
  assert.equal(textOf('data-action="playAnyway"'), BOOT_TEXT.playAnyway);
  assert.equal(textOf('data-action="reload"'), BOOT_TEXT.reload);
  assert.equal(attr('data-fatal-label'), BOOT_TEXT.fatalLabel);
  assert.equal(attr('data-fatal-detail'), BOOT_TEXT.fatalDetail);
  assert.equal(attr('data-late-label'), BOOT_TEXT.stalledLabel);
});

test('the guard texts for a game that cannot start are plain language', () => {
  const jargon = /\b(local\s?storage|storage|error|exception|undefined|null|json|stack|trace|http|xhr|fetch|404|cors|script|bundle)\b/i;
  for (const name of ['data-late-label', 'data-late-detail', 'data-fatal-label', 'data-fatal-detail']) {
    const text = attr(name);
    assert.ok(text && text.length > 0 && text.length <= 130, name);
    assert.doesNotMatch(text, jargon, `${name}: ${text}`);
  }
});

test('the Emmy STACK01 icon is inline, verified artwork with no embedded metadata and no external files', () => {
  const svg = /<svg class="boot-icon"[\s\S]*?<\/svg>/.exec(html)?.[0];
  assert.ok(svg, 'inline icon present');
  assert.doesNotMatch(svg, /metadata|c2pa|manifest|<image|href="http|base64/i);
  assert.match(svg, /#2D66B4/i);
  assert.match(svg, /#00CCFF/i);
  assert.match(svg, /viewBox="0 0 131577 131577"/);
  assert.match(svg, /id="boot-card-gradient"/); // ids are prefixed so they cannot clash with anything else
  assert.match(svg, /aria-hidden="true"/);
  assert.ok(svg.length < 3500, `icon should be small (${svg.length} bytes)`);
});

test('a start-up guard runs before the game script and steps aside when the game takes over', () => {
  const guard = html.indexOf('window.__emmyBootGuard');
  const script = html.indexOf('<script type="module"');
  assert.ok(guard > 0 && guard < script);
  assert.match(html, /release: release/);
  assert.match(html, /removeEventListener\('error'/);
  assert.match(html, /\.reload\(\)/);
});

test('boot-mode hides the HUD, vignette and joystick host', () => {
  for (const id of ['hud', 'vignette', 'touch-controls']) {
    assert.match(criticalCss, new RegExp(`body\\.boot-active\\s+#${id}`), `#${id} must be hidden while booting`);
  }
  assert.match(criticalCss, /body\.boot-active #hud,[\s\S]*?display:\s*none/);
});

test('the boot screen respects reduced motion and covers the page', () => {
  assert.match(criticalCss, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.boot,/);
  assert.match(criticalCss, /\.boot\s*\{[\s\S]*?z-index:\s*100/);
  assert.match(criticalCss, /--brand-blue:\s*#2d66b4/i);
  assert.match(criticalCss, /--brand-cyan:\s*#00ccff/i);
  assert.match(criticalCss, /html,\s*body\s*\{[^}]*background:\s*#141830/);
});

test('the boot screen has comfortable touch targets', () => {
  assert.match(criticalCss, /\.boot-btn\s*\{[\s\S]*?min-height:\s*48px/);
});

test('BootScene starts the save system exactly once, behind a guard, and never touches progress', () => {
  const source = code(bootScene);
  assert.equal([...source.matchAll(/\bstartSaveSystem\s*\(/g)].length, 1);
  assert.match(source, /if \(!boot\.saveStarted\) \{\s*boot\.saveStarted = true;\s*startSaveSystem\(\);/);
  assert.doesNotMatch(source, /gameState|GameState|localStorage|setItem|removeItem|\.hydrate\(|\.flush\(/);
});

test('BootScene keeps asset paths under the base path and still falls back to the drawn character', () => {
  assert.match(bootScene, /\$\{import\.meta\.env\.BASE_URL\}\$\{CHARACTER\.sheetPath\}/);
  assert.match(bootScene, /optional: true/);
  assert.match(bootScene, /placeholder character/);
});

test('BootScene hands off to the intro by default; only a direct start reveals the HUD, just before the game starts', () => {
  assert.match(bootScene, /const INTRO_SCENE = 'IntroScene'/);
  assert.match(bootScene, /const GAME_SCENE = 'GameScene'/);
  const skip = bootScene.indexOf('if (skipIntro) boot.screen.showGameUi();');
  const start = bootScene.indexOf('this.scene.start(skipIntro ? GAME_SCENE : INTRO_SCENE)');
  const dismiss = bootScene.indexOf('boot.screen.dismiss()');
  assert.ok(skip > 0 && skip < start && start < dismiss);
  assert.equal([...bootScene.matchAll(/showGameUi\(\)/g)].length, 1, 'the interface is revealed in exactly one place');
});

test('BootScene blocks work only after "Preparing…" has had a chance to paint', () => {
  assert.match(bootScene, /afterNextPaint\(\(\) => \{[\s\S]*?this\.prepareAndStart\(\)/);
  assert.match(bootScene, /generateAllTextures\(this\)/);
});

test('a stalled-request retry cannot let the old attempt continue or start saves twice', () => {
  assert.match(bootScene, /if \(!boot \|\| boot\.restarting \|\| boot\.finished\) return;/);
  assert.match(bootScene, /boot\.restarting = true;[\s\S]*?this\.scene\.restart\(\)/);
});

test('files keep their original line endings (CRLF in index.html and style.css, LF in BootScene)', () => {
  assert.equal(html.includes('\r\n'), true);
  assert.equal(html.replace(/\r\n/g, '').includes('\n'), false, 'index.html must be CRLF throughout');
  assert.equal(css.replace(/\r\n/g, '').includes('\n'), false, 'style.css must be CRLF throughout');
  assert.equal(bootScene.includes('\r'), false, 'BootScene.js is LF');
});

test('the game scene, main.js and the start-up modules do not depend on the boot screen', () => {
  for (const file of ['src/scenes/GameScene.js', 'src/main.js', 'src/startup/loadProgress.js', 'src/startup/startupText.js', 'src/startup/saveNotice.js']) {
    assert.doesNotMatch(code(read(file)), /BootScreen|boot-screen|boot-active/, file);
  }
});

/* ---- no flash of unstyled content: the boot screen is styled by the page itself ---- */

const markup = /<div[^>]*id="boot-screen"[\s\S]*?<\/svg><span>A game by[\s\S]*?<\/div>\s*<\/div>\s*<\/div>/.exec(html)?.[0] ?? '';

test('critical boot CSS sits in the head, before the stylesheet and the game script', () => {
  const head = html.slice(html.indexOf('<head>'), html.indexOf('</head>'));
  assert.ok(criticalCss.length > 500, 'critical CSS present');
  assert.ok(head.includes('id="boot-critical-css"'), 'inline style is in <head>');
  assert.doesNotMatch(head, /<link[^>]+rel="stylesheet"/, 'no stylesheet link may come before it in the source');
  assert.ok(html.indexOf('boot-critical-css') < html.indexOf('<body'), 'before the body is parsed');
  assert.ok(html.indexOf('boot-critical-css') < html.indexOf('<script type="module"'));
});

test('every class in the boot markup has a rule in the critical CSS', () => {
  assert.ok(markup.length > 500, 'found the boot markup');
  const classes = new Set([...markup.matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1].split(/\s+/)));
  assert.ok(classes.has('boot-title') && classes.has('boot-icon') && classes.has('boot-mascot') && classes.has('boot-fill'));
  for (const name of classes) {
    assert.match(criticalCss, new RegExp(`\\.${name}(?![\\w-])`), `.${name} needs a critical rule`);
  }
});

test('the first frame cannot show the browser default look of the boot elements', () => {
  // headings and paragraphs lose their default size and margins, the canvas gets its size, the icon its size
  assert.match(criticalCss, /\.boot \*[\s\S]*?margin:\s*0;[\s\S]*?padding:\s*0/);
  assert.match(criticalCss, /\.boot-title\s*\{[\s\S]*?font-size:\s*clamp\(/);
  assert.match(criticalCss, /\.boot-mascot\s*\{[\s\S]*?width:\s*100%;[\s\S]*?height:\s*100%/);
  assert.match(criticalCss, /\.boot-stage\s*\{[\s\S]*?width:\s*clamp\(/);
  assert.match(criticalCss, /\.boot-icon\s*\{[\s\S]*?width:\s*26px/);
  assert.match(criticalCss, /\.boot-btn\[hidden\]/);
});

test('the critical CSS needs nothing from style.css (no variables it does not define itself)', () => {
  const used = new Set([...criticalCss.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]));
  for (const name of used) {
    assert.match(criticalCss, new RegExp(`${name}\\s*:`), `${name} must be defined inside the critical CSS`);
  }
  assert.doesNotMatch(criticalCss, /var\(--(navy|royal|ice|gold|font|safe)/);
});

test('boot styles exist in one place only: style.css has none (no duplication, no conflicts)', () => {
  assert.doesNotMatch(css, /\.boot[\w-]*\s*[{,:.\s]|boot-active|boot-progress|boot-slide|boot-orb/);
});

test('Chrome holds the first paint until the whole boot screen has arrived (no half-drawn first frame)', () => {
  assert.match(html, /<link rel="expect" href="#boot-end" blocking="render" \/>/);
  const link = html.indexOf('rel="expect"');
  const style = html.indexOf('boot-critical-css');
  const body = html.indexOf('<body');
  assert.ok(link > 0 && link < body, 'the expect link is in the head');
  const marker = html.indexOf('id="boot-end"');
  assert.ok(marker > html.indexOf('data-action="reload"'), 'the marker comes after the last boot-screen element');
  assert.ok(marker < html.indexOf('<script type="module"'), 'and before the game script');
  assert.ok(style > 0);
});
