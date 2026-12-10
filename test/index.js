// Makes `node --test test/` work on every Node version from 18 on.
// - Node 18/20 run every file in test/ themselves; this file then does nothing.
// - Node 21+ treat "test/" as a module path and load this index: import all *.test.mjs files here.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const self = fileURLToPath(import.meta.url);
const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entry !== self) {
  const dir = path.dirname(self);
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.test.mjs')).sort()) {
    await import(pathToFileURL(path.join(dir, f)).href);
  }
}
