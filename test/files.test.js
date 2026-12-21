// The app works offline only if the service worker's list is complete.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';

const root = new URL('..', import.meta.url).pathname;
const listed = [...readFileSync(`${root}sw.js`, 'utf8').matchAll(/^ {2}'([^']+)',$/gm)].map((m) => m[1]).filter((f) => f !== './');

test('every script the app can load is kept for offline use', () => {
  for (const dir of ['app', 'src/core', 'src/demo', 'src/vendor']) {
    for (const f of readdirSync(root + dir)) if (/\.(js|css)$/.test(f)) assert.ok(listed.includes(`${dir}/${f}`), `${dir}/${f} is missing from sw.js`);
  }
});

test('everything in the list exists', () => {
  for (const f of listed) assert.ok(existsSync(root + f), f);
});
