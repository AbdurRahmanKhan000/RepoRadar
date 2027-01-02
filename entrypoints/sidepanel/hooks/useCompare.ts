// Compare selection + view state (Refactor R3: extracted from
// App.tsx, behaviour unchanged). At most 3 repositories; entries
// load in parallel (mostly from cache) and a superseded run can
// never overwrite a newer one.

import { useCallback, useRef, useState } from 'react';

import { canAddToCompare, type CompareEntry } from '../../../src/compare/compare';
import {
  isAnalysisCompleteMessage,
  type AnalysisResultPayload,
} from '../../../src/messaging/messages';

export type CompareViewState =
  | { status: 'loading' }
  | { status: 'ready'; entries: CompareEntry[] }
  | { status: 'error'; message: string };

export interface UseCompareResult {
  compareSelected: string[];
  compareLimitMessage: string | null;
  compareView: CompareViewState | null;
  toggleCompare: (repoId: string) => void;
  runCompare: (result: AnalysisResultPayload | null) => void;
  closeCompare: () => void;
  removeFromSelection: (repoId: string) => void;
}

export function useCompare(): UseCompareResult {
  const [compareSelected, setCompareSelected] = useState<string[]>([]);
  const [compareLimitMessage, setCompareLimitMessage] = useState<string | null>(null);
  const [compareView, setCompareView] = useState<CompareViewState | null>(null);
  const compareTokenRef = useRef(0);

  const toggleCompare = useCallback((repoId: string) => {
    setCompareLimitMessage(null);
    setCompareSelected((prev) => {
      if (prev.includes(repoId)) return prev.filter((id) => id !== repoId);
      const check = canAddToCompare(prev, repoId);
      if (!check.allowed) {
        setCompareLimitMessage('Compare is limited to 3 repositories.');
        return prev;
      }
      return [...prev, repoId];
    });
  }, []);

  const removeFromSelection = useCallback((repoId: string) => {
    setCompareSelected((prev) => prev.filter((id) => id !== repoId));
  }, []);

  const closeCompare = useCallback(() => setCompareView(null), []);

  const runCompare = useCallback(
    (result: AnalysisResultPayload | null) => {
      if (compareSelected.length < 2) return;
      const fetchCompareEntry = async (
        owner: string,
        repo: string,
      ): Promise<CompareEntry | null> => {
        if (
          result &&
          result.overview.facts.owner === owner &&
          result.overview.facts.name === repo
        ) {
          return {
            repoId: result.report.repoId,
            overview: result.overview,
            report: result.report,
            activity: result.activity,
          };
        }
        try {
          const response: unknown = await browser.runtime.sendMessage({
            type: 'ANALYZE_REPOSITORY',
            owner,
            repo,
          });
          if (!isAnalysisCompleteMessage(response)) return null;
          return {
            repoId: response.report.repoId,
            overview: response.overview,
            report: response.report,
            activity: response.activity,
          };
        } catch {
          return null;
        }
      };
      const token = ++compareTokenRef.current;
      setCompareView({ status: 'loading' });
      void (async () => {
        // Parallel (Batch 11): at most 3 entries, mostly cached;
        // sequential fetching tripled compare latency for nothing.
        const fetched = await Promise.all(
          compareSelected.map(async (repoId) => {
            const [, ownerRepo] = repoId.split(':');
            const [owner, repo] = (ownerRepo ?? '').split('/');
            if (!owner || !repo) return null;
            return fetchCompareEntry(owner, repo);
          }),
        );
        if (compareTokenRef.current !== token) return; // superseded
        const entries = fetched.filter((e): e is CompareEntry => e !== null);
        if (entries.length < 2) {
          setCompareView({
            status: 'error',
            message: 'Could not load at least two of the selected repositories for comparison.',
          });
          return;
        }
        setCompareView({ status: 'ready', entries });
      })();
    },
    [compareSelected],
  );

  return {
    compareSelected,
    compareLimitMessage,
    compareView,
    toggleCompare,
    runCompare,
    closeCompare,
    removeFromSelection,
  };
}
