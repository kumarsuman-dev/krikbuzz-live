import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('PWA manifest, service worker cache versioning, and offline/momentum UI hooks exist', () => {
  const manifest = JSON.parse(readFileSync(new URL('../web/manifest.webmanifest', import.meta.url), 'utf8'));
  assert.equal(manifest.start_url, '/demo');
  assert.equal(manifest.display, 'standalone');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length > 0);

  const sw = readFileSync(new URL('../web/sw.js', import.meta.url), 'utf8');
  assert.match(sw, /krikbuzz-shell-v2/);
  assert.match(sw, /skipWaiting/);
  assert.match(sw, /clients\.claim/);
  assert.match(sw, /x-krikbuzz-offline/);

  const demo = readFileSync(new URL('../web/demo.html', import.meta.url), 'utf8');
  assert.match(demo, /id="momentumChart"/);
  assert.match(demo, /Offline, last updated/);
  assert.match(demo, /indexedDB\.open\('krikbuzz-offline'/);
  assert.match(demo, /prefers-reduced-motion/);
});
