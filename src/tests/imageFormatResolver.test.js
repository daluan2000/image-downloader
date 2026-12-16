import test from 'node:test';
import assert from 'node:assert/strict';

import { ImageFormatResolver } from '../images/imageFormatResolver.js';

test('an extensionless SVG stays unavailable while probing and a raster or unreadable image becomes selectable', async (t) => {
  t.mock.method(globalThis, 'fetch', async (src) => {
    if (src.endsWith('/svg')) return new Response('<svg/>', { headers: { 'Content-Type': 'image/svg+xml' } });
    if (src.endsWith('/png')) return new Response('', { headers: { 'Content-Type': 'image/png' } });
    throw new TypeError('Cross-origin response unavailable');
  });
  const source = 'https://example.test';
  const urls = ['/svg', '/png', '/blocked'].map((path) => source + path);
  const completed = [];
  let resolveAll;
  const done = new Promise((resolve) => { resolveAll = resolve; });
  const resolver = new ImageFormatResolver((src) => {
    completed.push(src);
    if (completed.length === urls.length) resolveAll();
  });

  assert.equal(resolver.canSelect(source + '/icon.svg#icon', '', true), false);
  assert.equal(resolver.canSelect('data:image/svg+xml,%3Csvg%3E', '', true), false);
  assert.equal(resolver.canSelect('data:image/gif;base64,R0lGODlh', '', true), true);
  for (const url of urls) assert.equal(resolver.canSelect(url, '', true), false);
  await done;
  assert.deepEqual(urls.map((url) => resolver.canSelect(url, '', true)), [false, true, true]);
  assert.equal(globalThis.fetch.mock.callCount(), urls.length);
});
