import assert from 'node:assert/strict';
import test from 'node:test';
import { config, getStorageKey } from '../runtime/config.js';
import {
  clearLegacyScopedSettings,
  getItem,
  getResetGeneration,
  getScopedStorageKeys,
  resetStorage,
  setItem,
  watchStorageReset,
} from '../runtime/storage.js';

const { deepCapture, downloadHistory, gifQualityMode, ...legacyScopedKeys } = config.imageDownloader.storageKeys;

function mockStorage(t) {
  const values = new Map();
  const listeners = new Map();
  const failedDeletes = new Set();
  const api = {
    GM_getValue: (key, fallback) => (values.has(key) ? values.get(key) : fallback),
    GM_setValue: (key, value) => {
      const oldValue = values.get(key);
      values.set(key, value);
      listeners.get(key)?.(key, oldValue, value, false);
    },
    GM_listValues: () => [...values.keys()],
    GM_deleteValue: (key) => {
      if (failedDeletes.has(key)) throw new Error(`Cannot delete ${key}`);
      values.delete(key);
    },
    GM_addValueChangeListener: (key, listener) => listeners.set(key, listener),
  };
  for (const [name, fn] of Object.entries(api)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value: fn, configurable: true, writable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }
  return { values, listeners, failedDeletes };
}

test('page settings share a URL path and size filters share a hostname', () => {
  const keysFor = (url) => getScopedStorageKeys(new URL(url));
  const original = keysFor('https://example.com/gallery?page=1#top');
  assert.deepEqual(keysFor('https://example.com/gallery?page=2#bottom'), original);

  for (const url of [
    'https://example.com/gallery/',
    'https://example.com/album',
    'http://example.com/gallery',
    'https://example.com:8443/gallery',
  ]) {
    const keys = keysFor(url);
    assert.equal(keys.sizeFilter, original.sizeFilter);
    assert.notEqual(keys.pageSelectionEnabled, original.pageSelectionEnabled);
    assert.notEqual(keys.pageCheckboxSize, original.pageCheckboxSize);
  }

  const subdomain = keysFor('https://images.example.com/gallery');
  assert.notEqual(subdomain.sizeFilter, original.sizeFilter);
  assert.notEqual(subdomain.pageSelectionEnabled, original.pageSelectionEnabled);
  assert.notEqual(subdomain.pageCheckboxSize, original.pageCheckboxSize);
});

test('upgrade clears only the retired global settings and keeps scoped and shared data', (t) => {
  const { values } = mockStorage(t);
  const generation = getResetGeneration();
  for (const key of Object.values(legacyScopedKeys)) setItem(key, 'old setting', generation);
  setItem(deepCapture, true, generation);
  setItem(gifQualityMode, 'low', generation);
  setItem(downloadHistory, [{ url: 'https://example.com/image.png' }], generation);

  const pageA = getScopedStorageKeys(new URL('https://example.com/a'));
  const pageB = getScopedStorageKeys(new URL('https://example.com/b'));
  setItem(pageA.pageSelectionEnabled, true, generation);
  setItem(pageA.sizeFilter, { minWidth: 500 }, generation);
  clearLegacyScopedSettings();
  clearLegacyScopedSettings();

  for (const key of Object.values(legacyScopedKeys)) assert.equal(values.has(getStorageKey(key)), false);
  assert.equal(getItem(deepCapture, false, generation), true);
  assert.equal(getItem(gifQualityMode, 'high', generation), 'low');
  assert.equal(getItem(downloadHistory, [], generation).length, 1);
  assert.equal(getItem(pageA.pageSelectionEnabled, false, generation), true);
  assert.equal(getItem(pageB.pageSelectionEnabled, false, generation), false);
  assert.deepEqual(getItem(pageB.sizeFilter, {}, generation), { minWidth: 500 });
});

test('reset removes all settings and history, notifies tabs and rejects stale writes', (t) => {
  const { values, listeners } = mockStorage(t);
  const before = getResetGeneration();
  const pageA = getScopedStorageKeys(new URL('https://example.com/a'));
  const pageB = getScopedStorageKeys(new URL('https://different.example/b'));
  setItem(pageA.pageSelectionEnabled, true, before);
  setItem(pageB.pageCheckboxSize, 36, before);
  setItem(pageB.sizeFilter, { minWidth: 500 }, before);
  setItem(downloadHistory, [{ url: 'https://example.com/image.png' }], before);
  values.set('old-storage-key', 'retired data');

  const notifications = [];
  watchStorageReset((generation) => notifications.push(generation));
  const [resetKey, notify] = [...listeners.entries()][0];
  assert.deepEqual(resetStorage(), []);
  const after = getResetGeneration();
  assert.notEqual(after, before);
  assert.deepEqual([...values.keys()], [resetKey]);
  assert.deepEqual(notifications, []);
  notify(resetKey, before, after, true);
  assert.deepEqual(notifications, [after]);

  assert.equal(setItem(downloadHistory, ['late download'], before), false);
  assert.equal(setItem(pageB.sizeFilter, { minWidth: 500 }, before), false);
  assert.deepEqual(getItem(downloadHistory, [], after), []);
  assert.equal(getItem(pageB.pageCheckboxSize, 18, after), 18);
  assert.equal(setItem(pageA.pageSelectionEnabled, true, after), true);
  assert.equal(getItem(pageA.pageSelectionEnabled, false, after), true);
});

test('a failed deletion cannot restore an obsolete value and is retried on reset', (t) => {
  const { values, failedDeletes } = mockStorage(t);
  const obsoleteKey = getStorageKey(downloadHistory);
  setItem(downloadHistory, ['old download'], getResetGeneration());
  failedDeletes.add(obsoleteKey);

  assert.equal(resetStorage().length, 1);
  assert.equal(values.has(obsoleteKey), true);
  assert.deepEqual(getItem(downloadHistory, [], getResetGeneration()), []);

  failedDeletes.clear();
  assert.deepEqual(resetStorage(), []);
  assert.equal(values.has(obsoleteKey), false);
});

test('a write interrupted by reset removes the obsolete key', (t) => {
  const { values } = mockStorage(t);
  const originalSetValue = globalThis.GM_setValue;
  const staleKey = getStorageKey(downloadHistory);
  t.mock.method(globalThis, 'GM_setValue', (key, value) => {
    if (key === staleKey) resetStorage();
    originalSetValue(key, value);
  });

  assert.equal(setItem(downloadHistory, ['late download'], getResetGeneration()), false);
  assert.equal(values.has(staleKey), false);
  assert.deepEqual(getItem(downloadHistory, [], getResetGeneration()), []);
});
