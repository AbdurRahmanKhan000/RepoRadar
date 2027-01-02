// Saved-repositories state (Refactor R3: extracted from
// App.tsx, behaviour unchanged). The list itself lives in
// chrome.storage via SavedReposStore; this hook mirrors it into
// React state and keeps it in sync with storage changes (the
// popup can delete entries while the panel is open).

import { useCallback, useEffect, useRef, useState } from 'react';

import type { RepositoryReport } from '../../../src/domain/report';
import type { OverviewResult } from '../../../src/domain/repository';
import { chromeLocalStore } from '../../../src/storage/chrome-store';
import {
  MAX_SAVED_REPOS,
  SAVED_REPOS_STORAGE_KEY,
  SavedReposStore,
  type SavedRepoEntry,
} from '../../../src/storage/saved-repos';

export interface ToggleSaveCurrentArgs {
  overview: OverviewResult | null;
  report: RepositoryReport | null;
  currentRepoId: string | null;
  isCurrentSaved: boolean;
}

export interface UseSavedReposOptions {
  /** Called after an entry is removed (the panel also drops it
   *  from the compare selection). */
  onRemoved?: (repoId: string) => void;
}

export interface UseSavedReposResult {
  savedRepos: SavedRepoEntry[];
  saveMessage: string | null;
  toggleSaveCurrent: (args: ToggleSaveCurrentArgs) => void;
  removeSaved: (repoId: string) => void;
}

export function useSavedRepos(options: UseSavedReposOptions = {}): UseSavedReposResult {
  const savedStoreRef = useRef<SavedReposStore | null>(null);
  if (!savedStoreRef.current) savedStoreRef.current = new SavedReposStore(chromeLocalStore);
  const [savedRepos, setSavedRepos] = useState<SavedRepoEntry[]>([]);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const onRemovedRef = useRef(options.onRemoved);
  onRemovedRef.current = options.onRemoved;

  useEffect(() => {
    void savedStoreRef.current
      ?.load()
      .then(setSavedRepos)
      .catch(() => undefined);
    const onStorage = (changes: Record<string, { newValue?: unknown; oldValue?: unknown }>) => {
      if (changes[SAVED_REPOS_STORAGE_KEY]) {
        void savedStoreRef.current
          ?.load()
          .then(setSavedRepos)
          .catch(() => undefined);
      }
    };
    browser.storage.onChanged.addListener(onStorage);
    return () => browser.storage.onChanged.removeListener(onStorage);
  }, []);

  const toggleSaveCurrent = useCallback(
    ({ overview, report, currentRepoId, isCurrentSaved }: ToggleSaveCurrentArgs) => {
      if (!overview || !report || !currentRepoId) return;
      setSaveMessage(null);
      const store = savedStoreRef.current as SavedReposStore;
      if (isCurrentSaved) {
        void store.remove(currentRepoId).then(() => store.load().then(setSavedRepos));
        return;
      }
      const entry: SavedRepoEntry = {
        repoId: currentRepoId,
        owner: overview.facts.owner,
        repo: overview.facts.name,
        overallScore: report.overallScore,
        grade: report.grade,
        coverage: report.coverage,
        confidence: report.confidence,
        fetchedAt: overview.facts.fetchedAt,
        savedAt: new Date().toISOString(),
      };
      void store.add(entry).then((addResult) => {
        if (!addResult.ok) {
          setSaveMessage(
            `Saved list is full (${MAX_SAVED_REPOS} repositories) — remove one to save another.`,
          );
          return;
        }
        return store.load().then(setSavedRepos);
      });
    },
    [],
  );

  const removeSaved = useCallback((repoId: string) => {
    const store = savedStoreRef.current as SavedReposStore;
    void store
      .remove(repoId)
      .then(() => store.load().then(setSavedRepos))
      .catch(() => undefined);
    onRemovedRef.current?.(repoId);
  }, []);

  return { savedRepos, saveMessage, toggleSaveCurrent, removeSaved };
}
