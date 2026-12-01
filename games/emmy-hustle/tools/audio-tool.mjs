// Command-line helper for the game's audio files. No dependencies; the import step needs ffmpeg.
//
//   npm run audio:check                          what is in place and what is still awaiting
//   npm run audio:check -- --strict              the same, but fails unless every file is approved
//   npm run audio:import -- --key sfx-ui-tap --from <file> --kenney ui-audio --evidence <screenshot>
//   npm run audio:approve -- --key sfx-ui-tap --by "Your name"
//
// import   turns a downloaded sound into the game file (trim, mono, level, OGG Vorbis), puts it in
//          public/assets/audio/, keeps the untouched original and the licence evidence under
//          audio-register/evidence/<key>/, and records it in audio-register/audio-register.json as a
//          CANDIDATE. Nothing is approved automatically.
// approve  marks a candidate approved, only if its licence fields are complete and its evidence exists.
//
// The game does not need this tool: it loads whatever .ogg files are in place. The tool exists so a
// file cannot be used without its licence being recorded.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(HERE, '..');

export const STATUSES = ['awaiting', 'candidate', 'approved', 'rejected'];

// Kenney packs whose pack page shows the licence line "Creative Commons CC0" (checked 21 and 22
// November 2026). Any other pack must be described with the full set of flags.
export const KENNEY_PACKS = {
  'interface-sounds': 'Interface Sounds',
  'casino-audio': 'Casino Audio',
  'rpg-audio': 'RPG Audio',
  'ui-audio': 'UI Audio',
  'music-jingles': 'Music Jingles',
};
const CC0 = { licenceName: 'Creative Commons CC0 1.0 Universal (Public Domain Dedication)', licenceUrl: 'https://creativecommons.org/publicdomain/zero/1.0/' };

// Fields that must be filled in (and not 'TODO') before an asset can be approved.
export const REQUIRED_FIELDS = [
  'assetName', 'creator', 'sourceUrl', 'acquiredDate', 'licenceName', 'licenceUrl', 'licenceEvidence',
  'commercialUse', 'attribution', 'restrictions', 'modification', 'accountTier',
];
export const LEGAL_FIELDS = ['platformLicence', 'ownershipAssignment', 'copyrightProtection', 'exclusivity', 'originalitySimilarityRisk'];
const isTodo = (v) => v === undefined || v === null || String(v).trim() === '' || /^todo/i.test(String(v));

// ---------------------------------------------------------------------------------------- helpers

export async function loadAssetList() {
  const original = process.emitWarning;
  process.emitWarning = () => {}; // cues.js is plain ES module syntax in a package with no "type"
  try {
    const mod = await import(pathToFileURL(path.join(DEFAULT_ROOT, 'src/audio/cues.js')).href);
    return mod.audioAssets();
  } finally {
    process.emitWarning = original;
  }
}

export function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const name = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[name] = true;
      else { out[name] = next; i += 1; }
    } else out._.push(a);
  }
  return out;
}

const registerPath = (root) => path.join(root, 'audio-register', 'audio-register.json');
export function readRegister(root = DEFAULT_ROOT) {
  return JSON.parse(fs.readFileSync(registerPath(root), 'utf8'));
}
function writeRegister(root, register) {
  fs.writeFileSync(registerPath(root), `${JSON.stringify(register, null, 2)}\n`);
}
export const audioFile = (root, asset) => path.join(root, 'public', asset.path);

// A file is an Ogg Vorbis file if it starts with an Ogg page and its first packet is a Vorbis header.
export function isOggVorbis(file) {
  try {
    const head = Buffer.alloc(64);
    const fd = fs.openSync(file, 'r');
    fs.readSync(fd, head, 0, 64, 0);
    fs.closeSync(fd);
    return head.subarray(0, 4).toString('latin1') === 'OggS' && head.includes(Buffer.from('\x01vorbis', 'latin1'));
  } catch (_) {
    return false;
  }
}

function run(bin, args) {
  const r = spawnSync(bin, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new Error(`Could not run ${bin}: ${r.error.message}. Is it installed and on your PATH?`);
  return r;
}
export function ffmpegAvailable(bin = 'ffmpeg') {
  try {
    return spawnSync(bin, ['-version'], { encoding: 'utf8' }).status === 0;
  } catch (_) {
    return false;
  }
}
const NULL_OUT = process.platform === 'win32' ? 'NUL' : '-';

// ------------------------------------------------------------------------------------------ check

/** Looks at every expected file and the register. Returns { rows, problems, awaiting, ok }. */
export function checkAssets(assets, { root = DEFAULT_ROOT, strict = false } = {}) {
  const register = readRegister(root);
  const rows = [];
  for (const asset of assets) {
    const file = audioFile(root, asset);
    const present = fs.existsSync(file);
    const entry = register.entries?.[asset.key];
    const notes = [];
    let state;
    if (!present) state = 'awaiting file';
    else if (!isOggVorbis(file)) state = 'NOT OGG VORBIS';
    else if (!entry || entry.status === 'awaiting') state = 'file present, NOT REGISTERED';
    else state = entry.status;
    if (present) {
      const kb = fs.statSync(file).size / 1024;
      notes.push(`${kb.toFixed(1)} KB`);
      if (asset.channel === 'music' && kb > 1200) notes.push('large for a phone download (target about 800 KB)');
      if (asset.channel !== 'music' && kb > 60) notes.push('large for an effect (target under about 30 KB)');
    }
    rows.push({ key: asset.key, state, notes: notes.join('; ') });
  }
  const awaiting = rows.filter((r) => r.state === 'awaiting file').map((r) => r.key);
  const problems = rows.filter((r) => ['NOT OGG VORBIS', 'file present, NOT REGISTERED'].includes(r.state)).map((r) => `${r.key}: ${r.state}`);
  if (strict) {
    for (const r of rows) if (r.state !== 'approved') problems.push(`${r.key}: ${r.state === 'awaiting file' ? 'file still awaiting' : `status is ${r.state}, not approved`}`);
  }
  return { rows, awaiting, problems, ok: problems.length === 0 };
}

// ---------------------------------------------------------------------------------------- import

function peakDb(ffmpeg, wav) {
  const r = run(ffmpeg, ['-hide_banner', '-i', wav, '-af', 'volumedetect', '-f', 'null', NULL_OUT]);
  const m = /max_volume:\s*(-?[\d.]+|-inf)\s*dB/.exec(r.stderr);
  if (!m || m[1] === '-inf') throw new Error('The source sound is silent, or its level could not be measured.');
  return Number(m[1]);
}

function probe(ffmpeg, file) {
  const probeBin = ffmpeg.replace(/ffmpeg(\.exe)?$/i, (_, ext) => `ffprobe${ext ?? ''}`);
  try {
    const r = spawnSync(probeBin, ['-v', 'error', '-show_entries', 'stream=codec_name,channels,sample_rate:format=duration', '-of', 'json', file], { encoding: 'utf8' });
    if (r.status !== 0) return null;
    const j = JSON.parse(r.stdout);
    return { codec: j.streams?.[0]?.codec_name, channels: j.streams?.[0]?.channels, sampleRate: Number(j.streams?.[0]?.sample_rate), seconds: Number(j.format?.duration) };
  } catch (_) {
    return null;
  }
}

/**
 * Converts one downloaded sound into the game file and records it as a candidate.
 * Effects: trim silence, fade the edges, mono, 48 kHz, peak at -3 dBFS, OGG Vorbis quality 4.
 * Music:   48 kHz stereo, two-pass loudness to -18 LUFS / -1 dBTP, OGG Vorbis quality 4.
 */
export function importAsset(assets, options) {
  const { key, from, root = DEFAULT_ROOT, ffmpeg = 'ffmpeg', today = new Date().toISOString().slice(0, 10) } = options;
  const asset = assets.find((a) => a.key === key);
  if (!asset) throw new Error(`'${key}' is not a game audio key. Keys: ${assets.map((a) => a.key).join(', ')}`);
  if (!from || !fs.existsSync(from)) throw new Error(`Source file not found: ${from}`);
  if (options.evidence && !fs.existsSync(options.evidence)) throw new Error(`Evidence file not found: ${options.evidence}`);

  const register = readRegister(root);
  const out = audioFile(root, asset);
  const work = fs.mkdtempSync(path.join(root, 'audio-register', '.work-'));
  const steps = [];
  try {
    const wav = path.join(work, 'work.wav');
    if (asset.channel === 'music') {
      const measure = run(ffmpeg, ['-hide_banner', '-nostats', '-i', from, '-af', 'loudnorm=I=-18:TP=-1:LRA=11:print_format=json', '-f', 'null', NULL_OUT]);
      const text = measure.stderr;
      const j = JSON.parse(text.slice(text.lastIndexOf('{'), text.lastIndexOf('}') + 1));
      const filter = `loudnorm=I=-18:TP=-1:LRA=11:measured_I=${j.input_i}:measured_TP=${j.input_tp}:measured_LRA=${j.input_lra}:measured_thresh=${j.input_thresh}:offset=${j.target_offset}:linear=true`;
      const r = run(ffmpeg, ['-y', '-hide_banner', '-i', from, '-af', filter, '-ar', '48000', '-c:a', 'pcm_s24le', wav]);
      if (r.status !== 0) throw new Error(`ffmpeg failed (loudness): ${r.stderr.slice(-400)}`);
      steps.push(`loudnorm two-pass to -18 LUFS / -1 dBTP (measured ${j.input_i} LUFS), 48 kHz`);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      const e = run(ffmpeg, ['-y', '-hide_banner', '-i', wav, '-c:a', 'libvorbis', '-q:a', '4', out]);
      if (e.status !== 0) throw new Error(`ffmpeg failed (encode): ${e.stderr.slice(-400)}`);
      steps.push('OGG Vorbis quality 4');
    } else {
      const trim = 'silenceremove=start_periods=1:start_threshold=-55dB:start_silence=0.004,areverse,silenceremove=start_periods=1:start_threshold=-55dB:start_silence=0.01,afade=t=in:d=0.004,areverse,afade=t=in:d=0.002';
      const r = run(ffmpeg, ['-y', '-hide_banner', '-i', from, '-af', trim, '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s24le', wav]);
      if (r.status !== 0) throw new Error(`ffmpeg failed (trim): ${r.stderr.slice(-400)}`);
      const peak = peakDb(ffmpeg, wav);
      const gain = Math.round((-3 - peak) * 100) / 100;
      steps.push(`trimmed silence, 4 ms / 2 ms edge fades, mono, 48 kHz; peak ${peak} dB raised by ${gain} dB to -3 dBFS`);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      const e = run(ffmpeg, ['-y', '-hide_banner', '-i', wav, '-af', `volume=${gain}dB`, '-c:a', 'libvorbis', '-q:a', '4', out]);
      if (e.status !== 0) throw new Error(`ffmpeg failed (encode): ${e.stderr.slice(-400)}`);
      steps.push('OGG Vorbis quality 4');
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }

  // Keep the untouched original and the licence evidence next to the register (not in public/).
  const evidenceDir = path.join(root, 'audio-register', 'evidence', key);
  fs.mkdirSync(evidenceDir, { recursive: true });
  fs.copyFileSync(from, path.join(evidenceDir, `original-${path.basename(from)}`));
  let evidenceRel = '';
  if (options.evidence) {
    fs.copyFileSync(options.evidence, path.join(evidenceDir, `licence-${path.basename(options.evidence)}`));
    evidenceRel = `audio-register/evidence/${key}/licence-${path.basename(options.evidence)}`;
  }

  // Licence fields: from the Kenney preset, or from the flags, or left as TODO.
  const kenney = options.kenney ? KENNEY_PACKS[options.kenney] : null;
  if (options.kenney && !kenney) throw new Error(`'${options.kenney}' is not a pack whose CC0 licence has been checked. Known: ${Object.keys(KENNEY_PACKS).join(', ')}. Describe other sources with the full flags.`);
  const preset = kenney
    ? { creator: 'Kenney (kenney.nl)', sourceUrl: `https://kenney.nl/assets/${options.kenney}`, ...CC0, commercialUse: 'yes (CC0 allows commercial use without asking permission)', attribution: 'none required', restrictions: 'none (CC0)', modification: 'yes (CC0)', accountTier: 'none (free download)', packName: kenney }
    : {};
  const pick = (name, preferred) => (options[name] !== undefined && options[name] !== true ? String(options[name]) : preferred ?? 'TODO');
  const aiGenerated = Boolean(options.ai);
  const previous = register.entries?.[key] ?? {};
  register.entries = register.entries ?? {};
  register.entries[key] = {
    ...previous,
    key,
    file: asset.path,
    assetName: pick('name', previous.assetName && !isTodo(previous.assetName) ? previous.assetName : `${key}${kenney ? ` (Kenney ${kenney})` : ''}`),
    creator: pick('creator', preset.creator),
    sourceUrl: pick('source', preset.sourceUrl),
    acquiredDate: today,
    licenceName: pick('licence', preset.licenceName),
    licenceUrl: pick('licence-url', preset.licenceUrl),
    licenceEvidence: evidenceRel || 'TODO',
    commercialUse: pick('commercial-use', preset.commercialUse),
    attribution: pick('attribution', preset.attribution),
    restrictions: pick('restrictions', preset.restrictions),
    modification: pick('modification', preset.modification),
    accountTier: pick('account-tier', preset.accountTier),
    originalFile: path.basename(from),
    aiGenerated,
    legal: aiGenerated
      ? { platformLicence: 'TODO', ownershipAssignment: 'TODO', copyrightProtection: 'not assessed', exclusivity: 'none expected: other users may get similar results', originalitySimilarityRisk: 'TODO', aiDisclosure: 'TODO' }
      : { platformLicence: 'CC0 dedication', ownershipAssignment: 'not applicable (public domain dedication)', copyrightProtection: 'not applicable (dedicated to the public domain by the creator)', exclusivity: 'none (anyone may use it)', originalitySimilarityRisk: 'widely used library sound; may sound familiar', aiDisclosure: 'not AI-generated' },
    processing: steps,
    status: 'candidate',
    importedOn: today,
  };
  writeRegister(root, register);

  const info = probe(ffmpeg, out);
  const warnings = [];
  if (info) {
    if (asset.channel === 'music') {
      if (info.seconds < 45 || info.seconds > 75) warnings.push(`music is ${info.seconds.toFixed(1)} s; the plan is 45 to 75 s`);
    } else {
      if (info.channels !== 1) warnings.push('effect is not mono');
      if (info.seconds > 2) warnings.push(`effect is ${info.seconds.toFixed(2)} s; effects are meant to be short`);
    }
  }
  return { out, entry: register.entries[key], info, steps, warnings, sizeKb: fs.statSync(out).size / 1024 };
}

// --------------------------------------------------------------------------------------- approve

export function approveAsset(assets, { key, by, root = DEFAULT_ROOT, today = new Date().toISOString().slice(0, 10) }) {
  const asset = assets.find((a) => a.key === key);
  if (!asset) throw new Error(`'${key}' is not a game audio key.`);
  if (isTodo(by)) throw new Error('Say who is approving it: --by "Your name".');
  const register = readRegister(root);
  const entry = register.entries?.[key];
  if (!entry || entry.status === 'awaiting') throw new Error(`${key} has no file registered yet. Import it first.`);
  const file = audioFile(root, asset);
  if (!fs.existsSync(file) || !isOggVorbis(file)) throw new Error(`${key}: the game file is missing or is not OGG Vorbis.`);
  const missing = REQUIRED_FIELDS.filter((f) => isTodo(entry[f]));
  for (const f of LEGAL_FIELDS) if (isTodo(entry.legal?.[f])) missing.push(`legal.${f}`);
  if (entry.aiGenerated && isTodo(entry.legal?.aiDisclosure)) missing.push('legal.aiDisclosure');
  if (missing.length) throw new Error(`Not approved: these fields are still empty or TODO: ${missing.join(', ')}. Edit audio-register/audio-register.json.`);
  if (!fs.existsSync(path.join(root, entry.licenceEvidence))) throw new Error(`Not approved: the licence evidence file ${entry.licenceEvidence} does not exist.`);
  entry.status = 'approved';
  entry.approvedBy = String(by);
  entry.approvedOn = today;
  writeRegister(root, register);
  return entry;
}

// ------------------------------------------------------------------------------------------ CLI

async function main(argv) {
  const [command, ...rest] = argv;
  const args = parseArgs(rest);
  const assets = await loadAssetList();
  if (command === 'check') {
    const { rows, awaiting, problems, ok } = checkAssets(assets, { strict: Boolean(args.strict) });
    for (const r of rows) console.log(`${r.state.padEnd(32)} ${r.key}${r.notes ? `   (${r.notes})` : ''}`);
    console.log(`\n${rows.length - awaiting.length} of ${rows.length} files in place; ${awaiting.length} still awaiting.`);
    if (problems.length) console.log(`\nProblems:\n - ${problems.join('\n - ')}`);
    process.exit(ok ? 0 : 1);
  } else if (command === 'import') {
    const r = importAsset(assets, { key: args.key, from: args.from, evidence: args.evidence, kenney: args.kenney, name: args.name, creator: args.creator, source: args.source, licence: args.licence, 'licence-url': args['licence-url'], 'commercial-use': args['commercial-use'], attribution: args.attribution, restrictions: args.restrictions, modification: args.modification, 'account-tier': args['account-tier'], ai: args.ai, ffmpeg: args.ffmpeg || 'ffmpeg' });
    console.log(`Written: ${path.relative(DEFAULT_ROOT, r.out)} (${r.sizeKb.toFixed(1)} KB)`);
    for (const s of r.steps) console.log(` - ${s}`);
    for (const w of r.warnings) console.log(` WARNING: ${w}`);
    const todo = REQUIRED_FIELDS.filter((f) => isTodo(r.entry[f]));
    console.log(`\nRegistered as a CANDIDATE. ${todo.length ? `Still to fill in audio-register/audio-register.json: ${todo.join(', ')}.` : 'All licence fields are filled in.'}`);
    console.log(`Listen to it in the game, then approve it:  npm run audio:approve -- --key ${args.key} --by "Your name"`);
  } else if (command === 'approve') {
    const e = approveAsset(assets, { key: args.key, by: args.by });
    console.log(`${e.key} approved by ${e.approvedBy} on ${e.approvedOn}.`);
  } else {
    console.log('Usage: audio-tool.mjs check [--strict] | import --key <key> --from <file> [--kenney <pack>] [--evidence <file>] | approve --key <key> --by <name>');
    process.exit(command ? 1 : 0);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`audio-tool: ${error.message}`);
    process.exit(1);
  });
}
