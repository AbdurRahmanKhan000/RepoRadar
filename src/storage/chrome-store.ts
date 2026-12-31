// Shared chrome.storage.local adapter (Batch 10: was duplicated
// verbatim in the popup and side panel). WXT provides the
// `browser` global in extension entrypoints; this module is only
// imported from entrypoints, never from unit-tested core code.

import type { KeyValueStore } from './saved-repos';

export const chromeLocalStore: KeyValueStore = {
  get: (key: string) => browser.storage.local.get(key) as Promise<Record<string, unknown>>,
  set: (items: Record<string, unknown>) => browser.storage.local.set(items),
};
