// Side-panel analysis state (Refactor R3: extracted from
// App.tsx, behaviour unchanged).
// Progressive analysis (Batch 9): one long-lived port per
// analysis streams cached -> core -> trajectory/supplyChain ->
// complete stages; every event carries the requestId, and
// anything not carrying the current requestId is discarded, so
// switching repositories quickly can never render a stale repo.

import { useCallback, useEffect, useRef, useState } from 'react';

import type { ProviderErrorData } from '../../../src/domain/repository';
import {
  ANALYSIS_PORT_NAME,
  LAST_REPO_STORAGE_KEY,
  isAnalysisCompleteMessage,
  isAnalysisErrorMessage,
  isAnalysisStageMessage,
  isLastRepoRecord,
  isMessageOfType,
  type AnalysisResultPayload,
  type LastRepoRecord,
} from '../../../src/messaging/messages';
import {
  ANALYSIS_WATCHDOG_MS,
  isSameRepo,
  shouldWatchdogError,
} from '../../../src/shared/panel-guards';

export type PanelState =
  | { status: 'idle' }
  | { status: 'loading'; repo: LastRepoRecord }
  | { status: 'ready'; repo: LastRepoRecord; result: AnalysisResultPayload }
  | { status: 'error'; repo: LastRepoRecord; error: ProviderErrorData; hasCachedReport: boolean };

export interface UseAnalysisOptions {
  /** Called synchronously when a new analysis starts (the panel
   *  resets its diagnostics surface). */
  onAnalyzeStart?: () => void;
}

export interface UseAnalysisResult {
  lastRepo: LastRepoRecord | null;
  setLastRepo: (record: LastRepoRecord | null) => void;
  state: PanelState;
  result: AnalysisResultPayload | null;
  announcement: string;
  supplyChainRetrying: boolean;
  analyze: (repo: LastRepoRecord, forceRefresh?: boolean) => void;
  retrySupplyChain: () => void;
}

let requestCounter = 0;

export function useAnalysis(options: UseAnalysisOptions = {}): UseAnalysisResult {
  const [lastRepo, setLastRepoState] = useState<LastRepoRecord | null>(null);
  const lastRepoRef = useRef<LastRepoRecord | null>(null);
  const setLastRepo = useCallback((record: LastRepoRecord | null) => {
    lastRepoRef.current = record;
    setLastRepoState(record);
  }, []);
  const [state, setState] = useState<PanelState>({ status: 'idle' });
  const [supplyChainRetrying, setSupplyChainRetrying] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const portRef = useRef<ReturnType<typeof browser.runtime.connect> | null>(null);
  const requestIdRef = useRef<string>('');
  // Latest callback without destabilising `analyze` (the storage
  // effect below keys off its identity, as before R3).
  const onAnalyzeStartRef = useRef(options.onAnalyzeStart);
  onAnalyzeStartRef.current = options.onAnalyzeStart;

  const result = state.status === 'ready' ? state.result : null;

  const analyze = useCallback((repo: LastRepoRecord, forceRefresh = false) => {
    const requestId = `req-${++requestCounter}-${Date.now()}`;
    requestIdRef.current = requestId;
    portRef.current?.disconnect();
    setState({ status: 'loading', repo });
    onAnalyzeStartRef.current?.();

    const port = browser.runtime.connect({ name: ANALYSIS_PORT_NAME });
    portRef.current = port;
    const isCurrent = () => requestIdRef.current === requestId;
    // Watchdog (Batch 11): if no stage renders within the
    // bound, the background worker is wedged — show an honest
    // error with retry instead of an eternal skeleton. A
    // rendered score is never replaced (shouldWatchdogError).
    const watchdog = window.setTimeout(() => {
      if (!isCurrent()) return;
      setState((prev) =>
        shouldWatchdogError(prev.status)
          ? {
              status: 'error',
              repo,
              error: {
                code: 'UNKNOWN',
                message: 'RepoRadar took too long to respond. Try refreshing.',
                status: null,
                detail: `No analysis stage within ${ANALYSIS_WATCHDOG_MS}ms`,
                rateLimit: null,
              },
              hasCachedReport: false,
            }
          : prev,
      );
    }, ANALYSIS_WATCHDOG_MS);
    const clearWatchdog = () => window.clearTimeout(watchdog);
    port.onMessage.addListener((message: unknown) => {
      if (!isCurrent()) return; // stale repo/response: discard
      if (isAnalysisStageMessage(message)) {
        if (message.requestId !== requestId) return;
        clearWatchdog();
        setState({ status: 'ready', repo, result: message.result });
        if (message.stage === 'core') {
          setAnnouncement(
            `Score ready for ${repo.owner}/${repo.repo}. Checking trajectory and dependencies.`,
          );
        }
        return;
      }
      if (isAnalysisCompleteMessage(message)) {
        if (message.requestId !== undefined && message.requestId !== requestId) return;
        const { overview, report, activity, trajectory, supplyChain, verdict, timings } = message;
        clearWatchdog();
        setState({
          status: 'ready',
          repo,
          result: { overview, report, activity, trajectory, supplyChain, verdict, timings },
        });
        setAnnouncement(`Analysis complete for ${repo.owner}/${repo.repo}: ${verdict.title}.`);
        port.disconnect();
        return;
      }
      if (isAnalysisErrorMessage(message)) {
        if (message.requestId !== undefined && message.requestId !== requestId) return;
        setState((prev) =>
          // A cached/core result already on screen stays: a late
          // failure must not blank a rendered score.
          prev.status === 'ready'
            ? prev
            : {
                status: 'error',
                repo,
                error: {
                  code: message.code,
                  message: message.message,
                  status: message.status ?? null,
                  detail: message.detail ?? null,
                  rateLimit: message.rateLimit ?? null,
                },
                hasCachedReport: message.hasCachedReport ?? false,
              },
        );
        port.disconnect();
      }
    });
    port.onDisconnect.addListener(() => {
      clearWatchdog();
      if (!isCurrent()) return;
      setState((prev) =>
        prev.status === 'loading'
          ? {
              status: 'error',
              repo,
              error: {
                code: 'UNKNOWN',
                message: 'No response from the background worker.',
                status: null,
                detail: null,
                rateLimit: null,
              },
              hasCachedReport: false,
            }
          : prev,
      );
    });
    port.postMessage({
      type: 'ANALYZE_REPOSITORY',
      owner: repo.owner,
      repo: repo.repo,
      forceRefresh,
      requestId,
    });
  }, []);

  const retrySupplyChain = useCallback(() => {
    if (!result || !lastRepo) return;
    setSupplyChainRetrying(true);
    const repo = lastRepo;
    void browser.runtime
      .sendMessage({
        type: 'RETRY_SUPPLY_CHAIN',
        owner: repo.owner,
        repo: repo.repo,
        branch: result.overview.facts.defaultBranch,
      })
      .then((response: unknown) => {
        setSupplyChainRetrying(false);
        if (!isMessageOfType(response, 'SUPPLY_CHAIN_RESULT')) return;
        // Repo switched while retrying: never yank the panel back.
        if (!isSameRepo(lastRepoRef.current, repo)) return;
        // Re-run cache-first so the verdict recomputes against
        // the fresh supply-chain data.
        analyze(repo, false);
      })
      .catch(() => setSupplyChainRetrying(false));
  }, [result, lastRepo, analyze]);

  // Initial repository + live context tracking: the content
  // script writes the detected repo to storage; clearing it
  // (leaving the repository page) drops the stale context.
  useEffect(() => {
    void browser.storage.local.get(LAST_REPO_STORAGE_KEY).then((stored) => {
      const record = stored[LAST_REPO_STORAGE_KEY];
      if (isLastRepoRecord(record)) {
        setLastRepo(record);
        analyze(record);
      }
    });
    const onStorage = (changes: Record<string, { newValue?: unknown; oldValue?: unknown }>) => {
      const change = changes[LAST_REPO_STORAGE_KEY];
      if (change) {
        if (isLastRepoRecord(change.newValue)) {
          setLastRepo(change.newValue);
          analyze(change.newValue);
        } else if (change.oldValue !== undefined) {
          // Context cleared (left the repository page): drop the
          // stale repo instead of analysing it forever.
          requestIdRef.current = '';
          portRef.current?.disconnect();
          setLastRepo(null);
          setState({ status: 'idle' });
        }
      }
    };
    browser.storage.onChanged.addListener(onStorage);
    return () => browser.storage.onChanged.removeListener(onStorage);
  }, [analyze, setLastRepo]);

  return {
    lastRepo,
    setLastRepo,
    state,
    result,
    announcement,
    supplyChainRetrying,
    analyze,
    retrySupplyChain,
  };
}
