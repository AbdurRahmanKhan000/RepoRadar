// Saved repositories — spec §7 FR-11 (Build 5).
// A saved repo is a snapshot of the headline numbers at save time
// (score, grade, coverage, confidence), not a live link: re-opening
// one re-analyzes it from the cache / API, so the numbers shown in
// the list are always labelled with the date they were saved. The
// list is capped at 50 entries; the cap is a hard refusal, not a
// silent eviction — the UI tells the user to remove one first.
// Storage is behind a KeyValueStore interface so unit tests use an
// in-memory store and the panel passes chrome.storage.local.

import { z } from 'zod';

import type { Confidence, Grade } from '../domain/report';

export const SAVED_REPOS_STORAGE_KEY = 'reporadar:savedRepos';

/** Maximum saved repositories. */
export const MAX_SAVED_REPOS = 50;

export interface SavedRepoEntry {
  /** "github:owner/repo" — the repoRefId form, unique per repo. */
  repoId: string;
  owner: string;
  repo: string;
  overallScore: number | null;
  grade: Grade | null;
  coverage: number;
  confidence: Confidence;
  /** When the underlying facts were fetched (ISO). */
  fetchedAt: string;
  /** When the user saved it (ISO). */
  savedAt: string;
}

export interface KeyValueStore {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export type AddSavedResult =
  | { ok: true; added: boolean }
  | { ok: false; reason: 'cap' };

// Batch 10: saved entries are untrusted storage. Every field is
// validated with Zod before use — an out-of-range score, an
// arbitrary grade/confidence string, or an unparseable date must
// never render as fact. Repairs are limited to identity
// normalisation (trim, lowercase repoId, derive repoId from
// owner/repo when it disagrees); anything else invalid drops
// the entry.
const isoDate = z
  .string()
  .refine((v) => Number.isFinite(Date.parse(v)), 'unparseable date');
const namePart = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine(
    (v) => ![...v].some((c) => c.charCodeAt(0) < 32 || /[\s/\\]/.test(c)),
    'invalid name',
  );

const savedRepoEntrySchema = z.object({
  repoId: z.string().trim().min(1).max(220),
  owner: namePart,
  repo: namePart,
  overallScore: z.number().finite().min(0).max(100).nullable(),
  grade: z.enum(['A', 'B', 'C', 'D', 'F']).nullable(),
  coverage: z.number().finite().min(0).max(100),
  confidence: z.enum(['high', 'medium', 'low']),
  fetchedAt: isoDate,
  savedAt: isoDate,
});

/** Validate + repair one untrusted saved entry; null when the
 *  entry cannot be trusted. Exported for tests. */
export function sanitizeSavedRepoEntry(value: unknown): SavedRepoEntry | null {
  const parsed = savedRepoEntrySchema.safeParse(value);
  if (!parsed.success) return null;
  const entry = parsed.data;
  // Identity repair: repoId must agree with owner/repo
  // (case-insensitively); when it does not, owner/repo win.
  const platform = entry.repoId.split(':')[0]?.toLowerCase() || 'github';
  const repoId = `${platform}:${entry.owner.toLowerCase()}/${entry.repo.toLowerCase()}`;
  return { ...entry, repoId };
}

export class SavedReposStore {
  private readonly store: KeyValueStore;

  constructor(store: KeyValueStore) {
    this.store = store;
  }

  async load(): Promise<SavedRepoEntry[]> {
    const result = await this.store.get(SAVED_REPOS_STORAGE_KEY);
    const raw = result[SAVED_REPOS_STORAGE_KEY];
    if (!Array.isArray(raw)) return [];
    // Identity is case-insensitive (Batch 8) and every entry is
    // Zod-validated (Batch 10): dedupe case-variant duplicates,
    // keeping the most recently saved snapshot.
    const byId = new Map<string, SavedRepoEntry>();
    for (const rawEntry of raw) {
      const normalized = sanitizeSavedRepoEntry(rawEntry);
      if (!normalized) continue;
      const existing = byId.get(normalized.repoId);
      if (!existing || Date.parse(normalized.savedAt) >= Date.parse(existing.savedAt)) {
        byId.set(normalized.repoId, normalized);
      }
    }
    // A hand-edited store can exceed the cap; keep the most
    // recently saved MAX_SAVED_REPOS entries.
    return [...byId.values()]
      .sort((a, b) => Date.parse(b.savedAt) - Date.parse(a.savedAt))
      .slice(0, MAX_SAVED_REPOS)
      .sort((a, b) => Date.parse(a.savedAt) - Date.parse(b.savedAt));
  }

  async save(entries: SavedRepoEntry[]): Promise<void> {
    await this.store.set({ [SAVED_REPOS_STORAGE_KEY]: entries });
  }

  async isSaved(repoId: string): Promise<boolean> {
    const entries = await this.load();
    return entries.some((e) => e.repoId === repoId.toLowerCase());
  }

  /** Add a repo, or refresh the saved snapshot if it is already
   *  there (dedup by repoId — saving twice never duplicates).
   *  Returns { ok: false, reason: 'cap' } when a *new* entry would
   *  exceed MAX_SAVED_REPOS; refreshing an existing entry is
   *  always allowed. */
  async add(entry: SavedRepoEntry): Promise<AddSavedResult> {
    const normalized = sanitizeSavedRepoEntry(entry);
    if (!normalized) throw new TypeError('Invalid saved-repo entry');
    const entries = await this.load();
    const index = entries.findIndex((e) => e.repoId === normalized.repoId);
    if (index >= 0) {
      entries[index] = normalized;
      await this.save(entries);
      return { ok: true, added: false };
    }
    if (entries.length >= MAX_SAVED_REPOS) {
      return { ok: false, reason: 'cap' };
    }
    entries.push(normalized);
    await this.save(entries);
    return { ok: true, added: true };
  }

  /** Remove a repo. Returns true when an entry was removed. */
  async remove(repoId: string): Promise<boolean> {
    const entries = await this.load();
    const next = entries.filter((e) => e.repoId !== repoId.toLowerCase());
    if (next.length === entries.length) return false;
    await this.save(next);
    return true;
  }

  async clear(): Promise<void> {
    await this.save([]);
  }
}

/** In-memory KeyValueStore for unit tests. */
export class InMemoryKeyValueStore implements KeyValueStore {
  private readonly data = new Map<string, unknown>();

  async get(key: string): Promise<Record<string, unknown>> {
    const value = this.data.get(key);
    return value === undefined ? {} : { [key]: value };
  }

  async set(items: Record<string, unknown>): Promise<void> {
    for (const [key, value] of Object.entries(items)) {
      this.data.set(key, value);
    }
  }
}
