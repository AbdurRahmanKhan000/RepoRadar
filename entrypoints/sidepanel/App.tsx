// Side panel — state and handlers only (Batch 9 refactor:
// presentational sections live in ./sections.tsx).
// Progressive analysis (Batch 9): one long-lived port per
// analysis streams cached -> core -> trajectory/supplyChain ->
// complete stages; every event carries the requestId, and
// anything not carrying the current requestId is discarded, so
// switching repositories quickly can never render a stale repo.

import { useCallback, useEffect, useRef, useState } from 'react';

import type { VerdictReason } from '../../src/analysis/verdict';
import { formatCountdown, rateLimitWaitUntilMs, resetInLabel } from '../../src/api/rate-limit';
import { canAddToCompare, type CompareEntry } from '../../src/compare/compare';
import type { ConnectionProbeResult } from '../../src/diagnostics/connection';
import type { CategoryScore } from '../../src/domain/report';
import type { ProviderErrorData } from '../../src/domain/repository';
import { compareExportFilename, downloadFile, exportFilename } from '../../src/export/download';
import { toReportJson } from '../../src/export/json';
import { compareToMarkdown, reportToMarkdown } from '../../src/export/markdown';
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
} from '../../src/messaging/messages';
import { APP_VERSION } from '../../src/shared/constants';
import { formatClockTime, formatDateTime } from '../../src/shared/format';
import { errorRetryAction, isRefreshDisabled } from '../../src/shared/rate-limit-ui';
import { ANALYSIS_WATCHDOG_MS, isSameRepo, shouldWatchdogError } from '../../src/shared/panel-guards';
import { useTheme } from '../../src/shared/theme';
import {
  MAX_SAVED_REPOS,
  SAVED_REPOS_STORAGE_KEY,
  SavedReposStore,
  type SavedRepoEntry,
} from '../../src/storage/saved-repos';
import { chromeLocalStore } from '../../src/storage/chrome-store';
import { EvidenceDrawer } from './EvidenceDrawer';
import {
  ActivitySection,
  CategoriesSection,
  CompareSection,
  EvidenceSection,
  LanguagesSection,
  ObservationsSection,
  OverviewSection,
  SavedSection,
  ScoreSection,
  SupplyChainSection,
  TrajectorySection,
  VerdictSection,
  categoryStatusNote,
} from './sections';
import './App.css';

type PanelState =
  | { status: 'idle' }
  | { status: 'loading'; repo: LastRepoRecord }
  | { status: 'ready'; repo: LastRepoRecord; result: AnalysisResultPayload }
  | { status: 'error'; repo: LastRepoRecord; error: ProviderErrorData; hasCachedReport: boolean };

type CompareViewState =
  | { status: 'loading' }
  | { status: 'ready'; entries: CompareEntry[] }
  | { status: 'error'; message: string };

function errorGuidance(error: ProviderErrorData): string {
  switch (error.code) {
    case 'NOT_FOUND':
      return 'Check the owner and repository name — this repository does not exist on GitHub, or it is private.';
    case 'RATE_LIMITED':
      return '';
    case 'NETWORK_ERROR':
      return 'RepoRadar could not reach api.github.com. Check your connection, then refresh.';
    case 'FORBIDDEN':
      return 'GitHub refused this request. The repository may be unavailable to unauthenticated requests.';
    case 'UNSUPPORTED_PLATFORM':
      return error.message;
    default:
      return 'RepoRadar could not load this repository. Try refreshing.';
  }
}

function rateLimitResetLine(
  rateLimit: ProviderErrorData['rateLimit'],
  nowMs: number,
): string {
  const waitUntil = rateLimitWaitUntilMs(rateLimit);
  if (waitUntil === null) return 'GitHub did not report a reset time.';
  if (waitUntil <= nowMs) return 'The rate-limit window has reset — you can try again.';
  return `Resets at ${formatClockTime(waitUntil)} (in ${formatCountdown(waitUntil - nowMs)}).`;
}

let requestCounter = 0;

function App() {
  const { resolved: theme, toggle: toggleTheme } = useTheme();
  const [lastRepo, setLastRepoState] = useState<LastRepoRecord | null>(null);
  const setLastRepo = useCallback((record: LastRepoRecord | null) => {
    lastRepoRef.current = record;
    setLastRepoState(record);
  }, []);
  const [state, setState] = useState<PanelState>({ status: 'idle' });
  const [drawerCategory, setDrawerCategory] = useState<CategoryScore | null>(null);
  const drawerTriggerRef = useRef<HTMLButtonElement | null>(null);
  const portRef = useRef<ReturnType<typeof browser.runtime.connect> | null>(null);
  const requestIdRef = useRef<string>('');
  const lastRepoRef = useRef<LastRepoRecord | null>(null);

  const savedStoreRef = useRef<SavedReposStore | null>(null);
  if (!savedStoreRef.current) savedStoreRef.current = new SavedReposStore(chromeLocalStore);
  const [savedRepos, setSavedRepos] = useState<SavedRepoEntry[]>([]);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [compareSelected, setCompareSelected] = useState<string[]>([]);
  const [compareLimitMessage, setCompareLimitMessage] = useState<string | null>(null);
  const [compareView, setCompareView] = useState<CompareViewState | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportBusy, setExportBusy] = useState(false);
  const [supplyChainRetrying, setSupplyChainRetrying] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const compareTokenRef = useRef(0);

  const [connTest, setConnTest] = useState<{
    status: 'idle' | 'loading' | 'done';
    results: ConnectionProbeResult[] | null;
  }>({ status: 'idle', results: null });
  const [diagnosticsCopied, setDiagnosticsCopied] = useState(false);

  const [nowMs, setNowMs] = useState(() => Date.now());
  const result = state.status === 'ready' ? state.result : null;
  const overview = result?.overview ?? null;
  const report = result?.report ?? null;
  const rateLimitWaitUntil =
    state.status === 'error'
      ? rateLimitWaitUntilMs(state.error.rateLimit)
      : overview
        ? rateLimitWaitUntilMs(overview.liveError?.rateLimit ?? overview.rateLimit)
        : null;
  useEffect(() => {
    if (rateLimitWaitUntil === null || rateLimitWaitUntil <= Date.now()) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [rateLimitWaitUntil]);

  const analyze = useCallback((repo: LastRepoRecord, forceRefresh = false) => {
    const requestId = `req-${++requestCounter}-${Date.now()}`;
    requestIdRef.current = requestId;
    portRef.current?.disconnect();
    setState({ status: 'loading', repo });
    setConnTest({ status: 'idle', results: null });
    setDiagnosticsCopied(false);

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

  const runConnectionTest = useCallback(() => {
    setConnTest({ status: 'loading', results: null });
    void browser.runtime
      .sendMessage({ type: 'TEST_CONNECTION' })
      .then((response: unknown) => {
        setConnTest({
          status: 'done',
          results: isMessageOfType(response, 'TEST_CONNECTION_RESULT')
            ? response.results
            : null,
        });
      })
      .catch(() => setConnTest({ status: 'done', results: null }));
  }, []);

  const copyDiagnostics = useCallback(() => {
    if (state.status !== 'error') return;
    const packet = {
      repo: `${state.repo.owner}/${state.repo.repo}`,
      code: state.error.code,
      message: state.error.message,
      detail: state.error.detail,
      rateLimit: state.error.rateLimit,
      time: new Date().toISOString(),
      extensionVersion: APP_VERSION,
    };
    const text = JSON.stringify(packet, null, 2);
    const done = () => setDiagnosticsCopied(true);
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
    } else {
      fallbackCopy(text, done);
    }
  }, [state]);

  function fallbackCopy(text: string, done: () => void): void {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    try {
      document.execCommand('copy');
      done();
    } catch {
      // Clipboard unavailable; the detail line already shows it.
    } finally {
      area.remove();
    }
  }

  // Prefetch the lazy charts chunk while idle (Batch 11) so
  // the gauge/bars are ready when the core score lands, without
  // weighing down first paint.
  useEffect(() => {
    const idleApi = window as unknown as {
      requestIdleCallback?: (cb: () => void) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    const ric = idleApi.requestIdleCallback?.bind(window);
    const handle = ric
      ? ric(() => void import('./charts').catch(() => undefined))
      : window.setTimeout(() => void import('./charts').catch(() => undefined), 500);
    return () => {
      if (ric) idleApi.cancelIdleCallback?.(handle);
      else window.clearTimeout(handle);
    };
  }, []);

  useEffect(() => {
    void browser.storage.local.get(LAST_REPO_STORAGE_KEY).then((stored) => {
      const record = stored[LAST_REPO_STORAGE_KEY];
      if (isLastRepoRecord(record)) {
        setLastRepo(record);
        analyze(record);
      }
    });
    void savedStoreRef.current?.load().then(setSavedRepos).catch(() => undefined);
    const onStorage = (
      changes: Record<string, { newValue?: unknown; oldValue?: unknown }>,
    ) => {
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
      if (changes[SAVED_REPOS_STORAGE_KEY]) {
        void savedStoreRef.current?.load().then(setSavedRepos).catch(() => undefined);
      }
    };
    browser.storage.onChanged.addListener(onStorage);
    return () => browser.storage.onChanged.removeListener(onStorage);
  }, [analyze]);

  const openDrawer = useCallback((category: CategoryScore, trigger: HTMLButtonElement) => {
    drawerTriggerRef.current = trigger;
    setDrawerCategory(category);
  }, []);

  const closeDrawer = useCallback(() => {
    setDrawerCategory(null);
    drawerTriggerRef.current?.focus();
  }, []);

  const openReason = useCallback(
    (reason: VerdictReason, trigger: HTMLButtonElement) => {
      if (!report) return;
      const categoryKeys = ['maintenance', 'community', 'issues', 'releases', 'docs', 'adoption'];
      if (categoryKeys.includes(reason.evidenceKey)) {
        const category = report.categories.find((c) => c.key === reason.evidenceKey);
        if (category) {
          openDrawer(category, trigger);
          return;
        }
      }
      const sectionIds: Record<string, string> = {
        supplyChain: 'supply-chain-section',
        trajectory: 'trajectory-section',
        coverage: 'score-section',
        overallScore: 'score-section',
        daysSincePush: 'overview-section',
        daysSinceLatestRelease: 'overview-section',
        archived: 'overview-section',
        openIssueAge: 'categories-section',
      };
      const id = sectionIds[reason.evidenceKey] ?? 'evidence-section';
      document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    },
    [report, openDrawer],
  );

  const refreshDisabled = isRefreshDisabled({
    loading: state.status === 'loading',
    rateLimit: overview?.rateLimit ?? null,
    lastErrorCode: state.status === 'error' ? state.error.code : null,
    lastErrorRateLimit: state.status === 'error' ? state.error.rateLimit : null,
    nowMs,
  });
  const refreshTitle = refreshDisabled
    ? rateLimitWaitUntil !== null && rateLimitWaitUntil > nowMs
      ? `GitHub rate limit reached — resets at ${formatClockTime(rateLimitWaitUntil)} (in ${formatCountdown(rateLimitWaitUntil - nowMs)})`
      : 'Refresh is unavailable right now'
    : 'Refresh from GitHub';

  const currentRepoId = report ? report.repoId : null;
  const isCurrentSaved =
    currentRepoId !== null && savedRepos.some((e) => e.repoId === currentRepoId.toLowerCase());

  const toggleSaveCurrent = useCallback(() => {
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
  }, [overview, report, currentRepoId, isCurrentSaved]);

  const openSaved = useCallback(
    (entry: SavedRepoEntry) => {
      const record: LastRepoRecord = {
        owner: entry.owner,
        repo: entry.repo,
        url: `https://github.com/${entry.owner}/${entry.repo}`,
        detectedAt: new Date().toISOString(),
      };
      setLastRepo(record);
      setCompareView(null);
      analyze(record);
    },
    [analyze],
  );

  const removeSaved = useCallback((repoId: string) => {
    const store = savedStoreRef.current as SavedReposStore;
    void store
      .remove(repoId)
      .then(() => store.load().then(setSavedRepos))
      .catch(() => undefined);
    setCompareSelected((prev) => prev.filter((id) => id !== repoId));
  }, []);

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

  const fetchCompareEntry = useCallback(
    async (owner: string, repo: string): Promise<CompareEntry | null> => {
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
    },
    [result],
  );

  const runCompare = useCallback(() => {
    if (compareSelected.length < 2) return;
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
  }, [compareSelected, fetchCompareEntry]);

  const exportCurrent = useCallback(
    (format: 'json' | 'md') => {
      if (!result) return;
      setExportError(null);
      setExportBusy(true);
      const { overview: ov, report: rep, activity } = result;
      const filename = exportFilename(ov.facts.owner, ov.facts.name, format);
      const content =
        format === 'json' ? toReportJson(ov, rep, activity) : reportToMarkdown(ov, rep, activity);
      const mimeType = format === 'json' ? 'application/json' : 'text/markdown';
      void downloadFile(filename, content, mimeType).then((downloadResult) => {
        setExportBusy(false);
        if (!downloadResult.ok) setExportError(downloadResult.error);
      });
    },
    [result],
  );

  const exportCompare = useCallback(() => {
    if (compareView?.status !== 'ready') return;
    setExportError(null);
    setExportBusy(true);
    void downloadFile(
      compareExportFilename(),
      compareToMarkdown(compareView.entries),
      'text/markdown',
    ).then((downloadResult) => {
      setExportBusy(false);
      if (!downloadResult.ok) setExportError(downloadResult.error);
    });
  }, [compareView]);

  const facts = overview?.facts ?? null;

  return (
    <main className="sidepanel">
      <p className="visually-hidden" role="status" aria-live="polite">
        {announcement}
      </p>
      <header className="sidepanel-header">
        <img
          className="mark-img"
          src={browser.runtime.getURL('/icon/128.png')}
          alt="RepoRadar logo"
          width={36}
          height={36}
        />
        <div className="header-title">
          <h1>RepoRadar</h1>
          <p className="subtitle">Evidence-based repository intelligence</p>
        </div>
        <button
          type="button"
          className="theme-toggle"
          onClick={toggleTheme}
          aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
        >
          Theme: {theme === 'dark' ? 'Dark' : 'Light'}
        </button>
        {lastRepo && (
          <button
            type="button"
            className="refresh"
            onClick={() => lastRepo && analyze(lastRepo, true)}
            disabled={refreshDisabled}
            title={refreshTitle}
            aria-label={refreshTitle}
          >
            Refresh
          </button>
        )}
      </header>

      {compareView && (
        <CompareSection
          view={compareView}
          exportBusy={exportBusy}
          onExport={exportCompare}
          onClose={() => setCompareView(null)}
        />
      )}

      {state.status === 'idle' && (
        <section className="card" aria-label="No repository detected">
          <h2>No repository detected</h2>
          <p className="muted">
            Open a GitHub repository page, then click “Analyze with RepoRadar”.
          </p>
        </section>
      )}

      {state.status === 'loading' && (
        <section className="card skeleton-card" aria-label="Loading repository" aria-busy="true">
          <h2>
            {state.repo.owner}/{state.repo.repo}
          </h2>
          <p className="muted">Loading repository from GitHub…</p>
          <div className="skeleton skeleton-gauge" aria-hidden="true" />
          <ul className="skeleton-rows" aria-hidden="true">
            {Array.from({ length: 6 }).map((_, i) => (
              <li key={i} className="skeleton skeleton-row" />
            ))}
          </ul>
        </section>
      )}

      {state.status === 'error' && (
        <section className="card error-card" aria-label="Repository could not be loaded" role="alert">
          <h2>
            {state.repo.owner}/{state.repo.repo}
          </h2>
          <p className="error-title">{state.error.message}</p>
          {state.error.code === 'RATE_LIMITED' ? (
            <p className="muted rate-limit-reset" role="status">
              {rateLimitResetLine(state.error.rateLimit, nowMs)}
              {state.hasCachedReport
                ? ' A cached report is available below.'
                : ' No cached report for this repository yet.'}
            </p>
          ) : (
            errorGuidance(state.error) && <p className="muted">{errorGuidance(state.error)}</p>
          )}
          {state.error.detail && (
            <p className="muted small">
              Technical detail: <code>{state.error.detail}</code>
            </p>
          )}
          <div className="actions">
            {(() => {
              const action = errorRetryAction({
                error: state.error,
                hasCachedReport: state.hasCachedReport,
                nowMs,
              });
              return (
                <button
                  type="button"
                  className="primary"
                  disabled={action.disabled}
                  onClick={() => analyze(state.repo, action.forceRefresh)}
                >
                  {action.label}
                </button>
              );
            })()}
            <button
              type="button"
              className="btn"
              onClick={runConnectionTest}
              disabled={connTest.status === 'loading'}
            >
              {connTest.status === 'loading' ? 'Testing…' : 'Test connection'}
            </button>
            <button type="button" className="btn" onClick={copyDiagnostics}>
              {diagnosticsCopied ? 'Copied ✓' : 'Copy diagnostics'}
            </button>
          </div>
          {connTest.status === 'done' && connTest.results && (
            <ul className="muted small conn-results" role="status">
              {connTest.results.map((probe) => (
                <li key={probe.host}>
                  {probe.host}:{' '}
                  {probe.ok
                    ? `reachable (${probe.status}, ${probe.elapsedMs} ms)`
                    : `unreachable — ${probe.error ?? 'unknown error'}`}
                </li>
              ))}
              {connTest.results.some((r) => !r.ok && r.host === 'api.github.com') &&
                connTest.results.some((r) => r.ok && r.host === 'github.com') && (
                  <li>
                    github.com answers but api.github.com does not — the API host looks blocked
                    from this browser, not your whole connection.
                  </li>
                )}
            </ul>
          )}
          {connTest.status === 'done' && !connTest.results && (
            <p className="muted small" role="status">
              The connection test did not return a result. Try again in a moment.
            </p>
          )}
        </section>
      )}

      {result && overview && facts && report && (
        <>
          {overview.stale && (
            <p className="banner" role="status">
              Showing cached data from {formatDateTime(facts.fetchedAt, nowMs)} — the live request
              failed
              {overview.liveError ? `: ${overview.liveError.message}` : '.'}
              {overview.liveError?.code === 'RATE_LIMITED'
                ? ` ${rateLimitResetLine(overview.liveError.rateLimit, nowMs)}`
                : ''}
            </p>
          )}
          {overview.fromCache && !overview.stale && (
            <p className="banner cached" role="status">
              Cached · fetched {formatDateTime(facts.fetchedAt, nowMs)}
            </p>
          )}

          <VerdictSection verdict={result.verdict} onReason={openReason} />
          <ScoreSection
            report={report}
            isCurrentSaved={isCurrentSaved}
            inCompare={currentRepoId !== null && compareSelected.includes(currentRepoId)}
            exportBusy={exportBusy}
            saveMessage={saveMessage}
            exportError={exportError}
            onToggleSave={toggleSaveCurrent}
            onToggleCompare={() => currentRepoId && toggleCompare(currentRepoId)}
            onExport={exportCurrent}
          />
          <TrajectorySection trajectory={result.trajectory} />
          <CategoriesSection
            report={report}
            drawerCategoryKey={drawerCategory?.key ?? null}
            onOpenDrawer={openDrawer}
          />
          <SupplyChainSection
            supplyChain={result.supplyChain}
            retrying={supplyChainRetrying}
            onRetry={retrySupplyChain}
          />
          <ActivitySection activity={result.activity} generatedAt={report.generatedAt} />
          <ObservationsSection report={report} />
          <OverviewSection overview={overview} />
          <LanguagesSection overview={overview} />
          <EvidenceSection
            overview={overview}
            report={report}
            timings={result.timings}
            resetLabel={
              overview.rateLimit?.resetAtMs !== null && overview.rateLimit
                ? resetInLabel(overview.rateLimit)
                : null
            }
          />
        </>
      )}

      <SavedSection
        savedRepos={savedRepos}
        compareSelected={compareSelected}
        compareLimitMessage={compareLimitMessage}
        compareLoading={compareView?.status === 'loading'}
        onOpen={openSaved}
        onRemove={removeSaved}
        onToggleCompare={toggleCompare}
        onRunCompare={runCompare}
      />

      {drawerCategory && report && (
        <EvidenceDrawer category={drawerCategory} evidence={report.evidence} onClose={closeDrawer} />
      )}

      <footer className="muted small">
        A score is an evidence-based heuristic, not proof of quality or safety.
      </footer>
    </main>
  );
}

export { categoryStatusNote };
export default App;
