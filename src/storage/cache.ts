// Local cache — spec §10.3.
// TTLs (configurable, documented): core repository metadata 12 min
// (spec range 10–15), activity/language data 45 min (spec range
// 30–60). A stale entry is still returned when the network fails, so
// the UI can show "cached from …" instead of nothing — but it is
// always labelled stale, never presented as fresh.
// The CacheStore interface is the seam: chrome.storage.local backs
// it today (small JSON payloads); IndexedDB/Dexie can replace the
// implementation when history grows (Build 5) without touching the
// service or the UI.

export interface CacheEntry<T> {
  value: T;
  fetchedAt: string;
  /** ETag for conditional requests, when the API sent one. */
  etag: string | null;
}

export interface CachedValue<T> {
  entry: CacheEntry<T>;
  /** True when fetchedAt is older than the TTL. */
  stale: boolean;
}

export interface CacheStore {
  get<T>(key: string): Promise<CachedValue<T> | null>;
  getWithTtl<T>(key: string, ttlMs: number, nowMs?: number): Promise<CachedValue<T> | null>;
  set<T>(key: string, entry: CacheEntry<T>): Promise<void>;
  remove(key: string): Promise<void>;
  clear(): Promise<void>;
}

export const CORE_TTL_MS = 12 * 60 * 1000;
export const LANGUAGES_TTL_MS = 45 * 60 * 1000;
/** Activity samples (contributors/commits/releases/issues/PRs/
 *  community profile/CI) are bulkier and slower-moving: 45 min,
 *  inside the spec's 30–60 min range for activity/release data. */
export const ACTIVITY_TTL_MS = 45 * 60 * 1000;

/** Supply-chain data (manifests + OSV + deps.dev) moves at the
 *  same pace as activity: 45 min. The 52-week commit activity
 *  rides inside the activity cache entry. */
export const SUPPLY_CHAIN_TTL_MS = 45 * 60 * 1000;

// GitHub owner/repo names are case-insensitive, so cache keys are
// lowercased: AbdurRahmanKhan000/arkDrop and
// abdurrahmankhan000/arkdrop are the same repository and must
// share one entry, not spend two analyses. Entries written
// before this change under mixed-case keys are migrated on first
// read (see the get() implementations below).
function cacheKey(kind: string, platform: string, owner: string, repo: string): string {
  return `reporadar:cache:v1:${platform.toLowerCase()}:${owner.toLowerCase()}/${repo.toLowerCase()}:${kind}`;
}

export function cacheKeyForRepo(platform: string, owner: string, repo: string): string {
  return cacheKey('repo', platform, owner, repo);
}

export function cacheKeyForLanguages(platform: string, owner: string, repo: string): string {
  return cacheKey('languages', platform, owner, repo);
}

export function cacheKeyForActivity(platform: string, owner: string, repo: string): string {
  return cacheKey('activity', platform, owner, repo);
}

export function cacheKeyForSupplyChain(platform: string, owner: string, repo: string): string {
  return cacheKey('supplychain', platform, owner, repo);
}

function isStale(fetchedAt: string, ttlMs: number, nowMs = Date.now()): boolean {
  const fetchedMs = new Date(fetchedAt).getTime();
  // An unparseable or future timestamp can never prove freshness:
  // NaN age previously compared false against every TTL, so a
  // corrupt entry looked fresh forever.
  if (!Number.isFinite(fetchedMs) || fetchedMs > nowMs) return true;
  return nowMs - fetchedMs > ttlMs;
}

/** Shape-check a raw stored entry. Anything else (older shape,
 *  corruption, a bare value) is treated as no cache at all. */
function asCacheEntry<T>(raw: unknown): CacheEntry<T> | null {
  if (raw === null || typeof raw !== 'object') return null;
  const entry = raw as Partial<CacheEntry<T>>;
  if (!('value' in entry) || typeof entry.fetchedAt !== 'string') return null;
  return {
    value: entry.value as T,
    fetchedAt: entry.fetchedAt,
    etag: typeof entry.etag === 'string' ? entry.etag : null,
  };
}

export class ChromeStorageCache implements CacheStore {
  async get<T>(key: string): Promise<CachedValue<T> | null> {
    const result = await browser.storage.local.get(key);
    const entry = asCacheEntry<T>(result[key]);
    if (entry) return { entry, stale: false };
    // Migrate a pre-lowercase entry for the same repository, if
    // one exists, instead of orphaning the user's cached report.
    const all = await browser.storage.local.get(null);
    const legacyKey = Object.keys(all).find(
      (k) => k !== key && k.toLowerCase() === key.toLowerCase(),
    );
    if (!legacyKey) return null;
    const legacy = asCacheEntry<T>(all[legacyKey]);
    await browser.storage.local.remove(legacyKey);
    if (!legacy) return null;
    await browser.storage.local.set({ [key]: legacy });
    return { entry: legacy, stale: false };
  }

  /** Get with a TTL check — the caller decides fresh vs stale. */
  async getWithTtl<T>(key: string, ttlMs: number, nowMs = Date.now()): Promise<CachedValue<T> | null> {
    const found = await this.get<T>(key);
    if (!found) return null;
    return { entry: found.entry, stale: isStale(found.entry.fetchedAt, ttlMs, nowMs) };
  }

  async set<T>(key: string, entry: CacheEntry<T>): Promise<void> {
    await browser.storage.local.set({ [key]: entry });
  }

  async remove(key: string): Promise<void> {
    await browser.storage.local.remove(key);
  }

  async clear(): Promise<void> {
    const all = await browser.storage.local.get(null);
    const keys = Object.keys(all).filter((k) => k.startsWith('reporadar:cache:'));
    if (keys.length > 0) await browser.storage.local.remove(keys);
  }
}

/** In-memory CacheStore for unit tests (no browser APIs). */
export class InMemoryCache implements CacheStore {
  private readonly store = new Map<string, CacheEntry<unknown>>();

  async get<T>(key: string): Promise<CachedValue<T> | null> {
    const entry = asCacheEntry<T>(this.store.get(key));
    if (entry) return { entry, stale: false };
    // Same mixed-case migration as the Chrome store.
    for (const [legacyKey, raw] of this.store) {
      if (legacyKey !== key && legacyKey.toLowerCase() === key.toLowerCase()) {
        this.store.delete(legacyKey);
        const legacy = asCacheEntry<T>(raw);
        if (!legacy) return null;
        this.store.set(key, legacy as CacheEntry<unknown>);
        return { entry: legacy, stale: false };
      }
    }
    return null;
  }

  async getWithTtl<T>(key: string, ttlMs: number, nowMs = Date.now()): Promise<CachedValue<T> | null> {
    const found = await this.get<T>(key);
    if (!found) return null;
    return { entry: found.entry, stale: isStale(found.entry.fetchedAt, ttlMs, nowMs) };
  }

  async set<T>(key: string, entry: CacheEntry<T>): Promise<void> {
    this.store.set(key, entry as CacheEntry<unknown>);
  }

  async remove(key: string): Promise<void> {
    this.store.delete(key);
  }

  async clear(): Promise<void> {
    this.store.clear();
  }
}
