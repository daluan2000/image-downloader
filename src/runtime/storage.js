import { config, getStorageKey } from './config.js';

const resetKey = getStorageKey('imageDownloader_reset_generation');
const { sizeFilter, pageSelectionEnabled, pageCheckboxSize } = config.imageDownloader.storageKeys;

export function getScopedStorageKeys({ origin, pathname, hostname }) {
  const page = encodeURIComponent(origin + pathname);
  return {
    sizeFilter: `${sizeFilter}:host:${encodeURIComponent(hostname)}`,
    pageSelectionEnabled: `${pageSelectionEnabled}:page:${page}`,
    pageCheckboxSize: `${pageCheckboxSize}:page:${page}`,
  };
}

export function clearLegacyScopedSettings() {
  for (const key of [sizeFilter, pageSelectionEnabled, pageCheckboxSize].map(getStorageKey)) {
    if (GM_getValue(key) !== undefined) GM_deleteValue(key);
  }
}

export function getResetGeneration() {
  return GM_getValue(resetKey, '');
}

function getVersionedKey(key, generation) {
  return getStorageKey(generation ? `generation:${generation}:${key}` : key);
}

export function getItem(key, defaultValue, generation) {
  const value = GM_getValue(getVersionedKey(key, generation));
  if (value === undefined) return defaultValue;

  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export function setItem(key, value, generation) {
  if (generation !== getResetGeneration()) return false;

  const storageKey = getVersionedKey(key, generation);
  GM_setValue(storageKey, JSON.stringify(value));
  // If another tab reset during the write, remove the now-obsolete value.
  if (generation !== getResetGeneration()) {
    GM_deleteValue(storageKey);
    return false;
  }
  return true;
}

export function watchStorageReset(onReset) {
  GM_addValueChangeListener(resetKey, (_key, _oldValue, _newValue, remote) => {
    if (remote) onReset(getResetGeneration());
  });
}

export function resetStorage() {
  const keys = GM_listValues().filter((key) => key !== resetKey);
  const random = crypto.getRandomValues(new Uint32Array(4));
  const generation = Array.from(random, (value) => value.toString(16).padStart(8, '0')).join('');

  // Switch generations first so stale tabs cannot restore settings or history.
  GM_setValue(resetKey, generation);

  const errors = [];
  for (const key of keys) {
    try {
      GM_deleteValue(key);
    } catch (error) {
      errors.push(error);
    }
  }
  return errors;
}
