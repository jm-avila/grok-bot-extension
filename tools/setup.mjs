// Ed Bridge setup helper (run by install.sh with an absolute node path).
// - creates the extension signing key ($ED_CHROME_HOME/key.pem, mode 600) if missing
// - injects the public key into the extension manifest so the extension ID is stable
// - computes the extension ID the same way Chrome does
// - writes the native messaging host manifest(s) allowing only that ID
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HOST_NAME = 'com.ed.chrome_bridge';

function parseArgs(argv) {
  const o = { nmDirs: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === '--home') { o.home = v; i++; }
    else if (k === '--ext-dir') { o.extDir = v; i++; }
    else if (k === '--host-path') { o.hostPath = v; i++; }
    else if (k === '--nm-dir') { o.nmDirs.push(v); i++; }
    else throw new Error('unknown arg ' + k);
  }
  if (!o.home || !o.extDir || !o.hostPath) throw new Error('--home, --ext-dir and --host-path are required');
  return o;
}

// Chrome extension ID = first 32 hex chars of sha256(SPKI DER public key), mapped 0-f -> a-p.
export function extensionId(spkiDer) {
  return crypto.createHash('sha256').update(spkiDer).digest('hex').slice(0, 32)
    .split('').map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

function loadOrCreateKey(home) {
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

function main() {
  const o = parseArgs(process.argv.slice(2));
  const { der, created, pemPath } = loadOrCreateKey(o.home);
  const id = extensionId(der);

  // Inject "key" (public key, base64 SPKI DER) right after minimum_chrome_version.
  const mPath = path.join(o.extDir, 'manifest.json');
  const m = JSON.parse(fs.readFileSync(mPath, 'utf8'));
  const withKey = {};
  for (const [k, v] of Object.entries(m)) {
    if (k === 'key') continue;
    withKey[k] = v;
    if (k === 'minimum_chrome_version') withKey.key = der.toString('base64');
  }
  if (!withKey.key) withKey.key = der.toString('base64');
  fs.writeFileSync(mPath, JSON.stringify(withKey, null, 2) + '\n');

  const hostManifest = {
    name: HOST_NAME,
    description: 'Ed Bridge native host',
    path: o.hostPath,
    type: 'stdio',
    allowed_origins: ['chrome-extension://' + id + '/'],
  };
  const written = [];
  for (const dir of o.nmDirs) {
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, HOST_NAME + '.json');
    fs.writeFileSync(f, JSON.stringify(hostManifest, null, 2) + '\n');
    written.push(f);
  }
  fs.writeFileSync(path.join(o.home, 'extension-id.txt'), id + '\n');
  console.log(JSON.stringify({ id, keyCreated: created, key: pemPath, manifest: mPath, nativeHostManifests: written }));
}

// Run main() only when executed directly (realpath: macOS /var -> /private/var, symlinked prefixes).
const self = fs.realpathSync(fileURLToPath(import.meta.url));
if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === self) main();
