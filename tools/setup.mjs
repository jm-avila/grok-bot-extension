// Grok Bot Extension setup helper, run by install.sh with an absolute node path.
// - creates the extension signing key (<home>/key.pem, mode 600) if missing
// - injects the public key into the copied extension manifest so the extension ID is stable
// - computes the extension ID the same way Chrome does
// - writes the native messaging host manifest(s) allowing only that ID
// - with --firefox-id: also writes Firefox host manifests (--firefox-nm-dir) allowing only that add-on ID
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const HOST_NAME = 'com.grok.chrome_bridge';

export function parseArgs(argv) {
  const o = { nmDirs: [], firefoxNmDirs: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === '--home') { o.home = v; i++; }
    else if (k === '--ext-dir') { o.extDir = v; i++; }
    else if (k === '--host-path') { o.hostPath = v; i++; }
    else if (k === '--nm-dir') { o.nmDirs.push(v); i++; }
    else if (k === '--expect-id') { o.expectId = v; i++; }
    else if (k === '--firefox-id') { o.firefoxId = v; i++; }
    else if (k === '--firefox-nm-dir') { o.firefoxNmDirs.push(v); i++; }
    else if (k === '--print-id' || k === '--public-key') { o.query = k.slice(2); }
    else throw new Error('unknown arg ' + k);
  }
  if (o.query) { if (!o.home) throw new Error('--home is required'); return o; }
  if (!o.home || !o.extDir || !o.hostPath) throw new Error('--home, --ext-dir and --host-path are required');
  if (o.firefoxNmDirs.length && !o.firefoxId) throw new Error('--firefox-nm-dir needs --firefox-id');
  if (o.firefoxId && !GECKO_ID_RE.test(o.firefoxId)) throw new Error('--firefox-id ' + o.firefoxId + ' is not a valid add-on ID');
  return o;
}

// Public half of an existing <home>/key.pem (SPKI DER). Never creates a key.
export function readPublicKey(home) {
  return crypto.createPublicKey(fs.readFileSync(path.join(home, 'key.pem'))).export({ type: 'spki', format: 'der' });
}

// Chrome extension ID = first 32 hex chars of sha256(SPKI DER public key), mapped 0-f -> a-p.
export function extensionId(spkiDer) {
  return crypto.createHash('sha256').update(spkiDer).digest('hex').slice(0, 32)
    .split('').map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

export function loadOrCreateKey(home) {
  const pemPath = path.join(home, 'key.pem');
  let created = false;
  if (!fs.existsSync(pemPath)) {
    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'der' },
    });
    fs.writeFileSync(pemPath, privateKey, { mode: 0o600 });
    created = true;
  }
  fs.chmodSync(pemPath, 0o600);
  const der = crypto.createPublicKey(fs.readFileSync(pemPath)).export({ type: 'spki', format: 'der' });
  return { der, created, pemPath };
}

// Returns a copy of the manifest with "key" (base64 SPKI DER) right after minimum_chrome_version.
export function withKey(manifest, der) {
  const out = {};
  for (const [k, v] of Object.entries(manifest)) {
    if (k === 'key') continue;
    out[k] = v;
    if (k === 'minimum_chrome_version') out.key = der.toString('base64');
  }
  if (!out.key) out.key = der.toString('base64');
  return out;
}

// Firefox add-on IDs: email-like, or a {GUID}.
const GECKO_ID_RE = /^([a-zA-Z0-9._-]*@[a-zA-Z0-9._-]+|\{[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\})$/;

export function hostManifest(id, hostPath) {
  return {
    name: HOST_NAME,
    description: 'Grok Bot Extension native host',
    path: hostPath,
    type: 'stdio',
    allowed_origins: ['chrome-extension://' + id + '/'],
  };
}

// Firefox reads the same host name from its own directory, and allows callers by add-on ID instead of origin.
export function firefoxHostManifest(addonId, hostPath) {
  return {
    name: HOST_NAME,
    description: 'Grok Bot Extension native host',
    path: hostPath,
    type: 'stdio',
    allowed_extensions: [addonId],
  };
}

function writeHostManifests(dirs, manifest) {
  const written = [];
  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, HOST_NAME + '.json');
    fs.writeFileSync(f, JSON.stringify(manifest, null, 2) + '\n');
    written.push(f);
  }
  return written;
}

export function main(argv = process.argv.slice(2)) {
  const o = parseArgs(argv);
  // Read-only queries used by install.sh before it changes anything.
  if (o.query === 'print-id') { console.log(extensionId(readPublicKey(o.home))); return; }
  if (o.query === 'public-key') { console.log(readPublicKey(o.home).toString('base64')); return; }
  const { der, created, pemPath } = loadOrCreateKey(o.home);
  const id = extensionId(der);
  // An upgrade must keep the extension ID Chrome already knows: check before writing anything.
  if (o.expectId && id !== o.expectId) {
    throw new Error('extension ID would change (' + o.expectId + ' -> ' + id + '): ' + pemPath + ' does not match the previous install; nothing written');
  }

  const mPath = path.join(o.extDir, 'manifest.json');
  const m = JSON.parse(fs.readFileSync(mPath, 'utf8'));
  fs.writeFileSync(mPath, JSON.stringify(withKey(m, der), null, 2) + '\n');

  const written = writeHostManifests(o.nmDirs, hostManifest(id, o.hostPath));
  const firefoxWritten = o.firefoxId ? writeHostManifests(o.firefoxNmDirs, firefoxHostManifest(o.firefoxId, o.hostPath)) : [];
  fs.writeFileSync(path.join(o.home, 'extension-id.txt'), id + '\n');
  console.log(JSON.stringify({ id, keyCreated: created, key: pemPath, manifest: mPath, nativeHostManifests: written, firefoxId: o.firefoxId, firefoxNativeHostManifests: firefoxWritten }));
}

// Run main() only when executed directly (realpath: macOS /var -> /private/var, symlinked prefixes).
const self = fs.realpathSync(fileURLToPath(import.meta.url));
if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === self) main();
