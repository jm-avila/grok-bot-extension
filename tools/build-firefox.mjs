// Grok Bot Extension: Firefox build.
// The Firefox add-on is the same background.js and icons as extension/, with a manifest derived from
// extension/manifest.json, so version, name, icons and permissions can't drift between the two browsers.
//
//   node tools/build-firefox.mjs --out DIR [--xpi FILE]   assemble the add-on into DIR (and zip it as an .xpi)
//   node tools/build-firefox.mjs --print-manifest         print the Firefox manifest
//   node tools/build-firefox.mjs --print-id               print the add-on ID
//
// Prints JSON { id, version, dir, files, xpi } after a build. Writes only the files it lists; other files in DIR stay.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Firefox identifies an add-on by this ID (no key): the native host manifest allows exactly this ID.
export const GECKO_ID = 'grok-bot-extension@grok-chrome.local';
// 140 (ESR): MV3 scripting with world: 'MAIN' (128+), tab groups (139+), data_collection_permissions (140+).
export const MIN_FIREFOX = '140.0';
// Chrome-only manifest keys and permissions. Firefox has no debugger API; background.js falls back to scripting.
const CHROME_ONLY_KEYS = ['key', 'minimum_chrome_version', 'background', 'update_url'];
const CHROME_ONLY_PERMISSIONS = new Set(['debugger']);

export function firefoxManifest(chrome) {
  const out = {};
  for (const [k, v] of Object.entries(chrome)) {
    if (CHROME_ONLY_KEYS.includes(k)) continue;
    out[k] = k === 'permissions' ? v.filter((p) => !CHROME_ONLY_PERMISSIONS.has(p)) : v;
  }
  // Always set: without a fixed ID Firefox makes up one per load, and the native host would refuse it.
  out.browser_specific_settings = {
    gecko: {
      id: GECKO_ID,
      strict_min_version: MIN_FIREFOX,
      // Nothing leaves the computer: commands come from the local native host only.
      data_collection_permissions: { required: ['none'] },
    },
  };
  // Firefox MV3 runs background scripts as an event page; it has no extension service workers.
  out.background = { scripts: [chrome.background.service_worker] };
  return out;
}

export function readChromeManifest(root = ROOT) {
  return JSON.parse(fs.readFileSync(path.join(root, 'extension', 'manifest.json'), 'utf8'));
}

// Files of the Firefox add-on, relative to its root: everything in extension/ (manifest.json replaced).
// Walks by hand: readdirSync's recursive option needs Node 18.17+, and older 18.x silently ignore it.
export function sourceFiles(root = ROOT) {
  const out = [];
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(root, 'extension', rel), { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const f = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walk(f); else if (e.isFile()) out.push(f);
    }
  };
  walk('');
  return out.sort();
}

export function build(outDir, root = ROOT) {
  const manifest = firefoxManifest(readChromeManifest(root));
  const files = sourceFiles(root);
  fs.mkdirSync(outDir, { recursive: true });
  for (const f of files) {
    const dest = path.join(outDir, f);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (f === 'manifest.json') fs.writeFileSync(dest, JSON.stringify(manifest, null, 2) + '\n');
    else fs.copyFileSync(path.join(root, 'extension', f), dest);
  }
  return { id: GECKO_ID, version: manifest.version, dir: outDir, files };
}

// ---- minimal ZIP writer (deflate), enough for an .xpi; no dependencies ----
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
export function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
// entries: [{ name, data: Buffer }]. Fixed timestamp (1980-01-01), so the same input gives the same bytes.
export function zip(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const stored = deflated.length >= data.length;
    const body = stored ? data : deflated;
    const crc = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x0800, 6);
    head.writeUInt16LE(stored ? 0 : 8, 8); head.writeUInt16LE(0, 10); head.writeUInt16LE(0x21, 12);
    head.writeUInt32LE(crc, 14); head.writeUInt32LE(body.length, 18); head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(nameBuf.length, 26); head.writeUInt16LE(0, 28);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(0x0314, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(stored ? 0 : 8, 10); cen.writeUInt16LE(0, 12); cen.writeUInt16LE(0x21, 14);
    cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(body.length, 20); cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28); cen.writeUInt32LE((0o100644 << 16) >>> 0, 38); cen.writeUInt32LE(offset, 42);
    locals.push(head, nameBuf, body);
    centrals.push(cen, nameBuf);
    offset += head.length + nameBuf.length + body.length;
  }
  const central = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

export function writeXpi(dir, files, file) {
  // manifest.json first: some tools only look at the first entries.
  const ordered = ['manifest.json', ...files.filter((f) => f !== 'manifest.json')];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, zip(ordered.map((name) => ({ name, data: fs.readFileSync(path.join(dir, name)) }))));
  return file;
}

export function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === '--out' || k === '--xpi') {
      if (!v || v.startsWith('--')) throw new Error(k + ' needs a value');
      o[k.slice(2)] = path.resolve(v); i++;
    } else if (k === '--print-manifest' || k === '--print-id') o.query = k.slice(2);
    else throw new Error('unknown arg ' + k + ' (use --out DIR [--xpi FILE], --print-manifest or --print-id)');
  }
  if (!o.query && !o.out) throw new Error('--out DIR is required');
  return o;
}

export function main(argv = process.argv.slice(2)) {
  const o = parseArgs(argv);
  if (o.query === 'print-id') { console.log(GECKO_ID); return; }
  if (o.query === 'print-manifest') { console.log(JSON.stringify(firefoxManifest(readChromeManifest()), null, 2)); return; }
  const r = build(o.out);
  if (o.xpi) r.xpi = writeXpi(o.out, r.files, o.xpi);
  console.log(JSON.stringify(r));
}

const self = fs.realpathSync(fileURLToPath(import.meta.url));
if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === self) {
  try { main(); } catch (e) { process.stderr.write('build-firefox: ' + e.message + '\n'); process.exit(1); }
}
