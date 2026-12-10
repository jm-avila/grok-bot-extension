// The pre-release name must not come back in user-facing files. Only the migration code and its tests
// (and one CHANGELOG line) may name it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from './helpers.mjs';

const OLD = new RegExp(['ed-chrome', 'ed-bridge', 'ed_chrome', 'com\\.ed\\.', '\\bEd\\b', '\\bED_'].join('|'));
const ALLOWED = new Set(['install.sh', 'uninstall.sh', 'host/protocol.mjs', 'test/migrate.test.mjs', 'test/names.test.mjs']);

test('the old product name appears only in migration code, its tests and one CHANGELOG line', (t) => {
  const r = spawnSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' });
  if (r.status !== 0) { t.skip('not a git checkout'); return; }
  const hits = [];
  for (const f of r.stdout.split('\n').filter(Boolean)) {
    if (ALLOWED.has(f) || !fs.existsSync(path.join(ROOT, f))) continue;
    const text = fs.readFileSync(path.join(ROOT, f), 'utf8');
    if (text.includes('\0')) continue; // binary
    text.split('\n').forEach((line, i) => { if (OLD.test(line)) hits.push(f + ':' + (i + 1) + ': ' + line.trim()); });
  }
  const changelog = hits.filter((h) => h.startsWith('CHANGELOG.md:'));
  assert.ok(changelog.length <= 1, 'at most one CHANGELOG line:\n' + changelog.join('\n'));
  assert.deepEqual(hits.filter((h) => !h.startsWith('CHANGELOG.md:')), []);
});
