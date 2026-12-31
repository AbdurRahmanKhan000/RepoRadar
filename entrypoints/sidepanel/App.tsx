import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';

import type { ActivityData } from '../../src/domain/activity';
import { gradeLabel } from '../../src/analysis/scoring';
import {
  classificationLabel,
  slopeWords,
  type TrajectoryResult,
} from '../../src/analysis/trajectory';
import type { Verdict, VerdictReason } from '../../src/analysis/verdict';
import type { ConnectionProbeResult } from '../../src/diagnostics/connection';
import type { CategoryScore, RepositoryReport } from '../../src/domain/report';
import type { OverviewResult, ProviderErrorData, RateLimitInfo } from '../../src/domain/repository';
import { formatCountdown, rateLimitWaitUntilMs, resetInLabel } from '../../src/api/rate-limit';
import { APP_VERSION, SCORE_MODEL_VERSION } from '../../src/shared/constants';
import { errorRetryAction, isRefreshDisabled } from '../../src/shared/rate-limit-ui';
import { buildCompareRows, canAddToCompare, type CompareEntry } from '../../src/compare/compare';
import { compareExportFilename, downloadFile, exportFilename } from '../../src/export/download';
import { toReportJson } from '../../src/export/json';
import { compareToMarkdown, reportToMarkdown } from '../../src/export/markdown';
import { repoUrl } from '../../src/shared/repo-url';
import { useTheme } from '../../src/shared/theme';
import { riskLabelText } from '../../src/supply-chain/scoring';
import type { SupplyChainData } from '../../src/supply-chain/types';
import {
  MAX_SAVED_REPOS,
  SAVED_REPOS_STORAGE_KEY,
  SavedReposStore,
  type SavedRepoEntry,
} from '../../src/storage/saved-repos';
import {
  LAST_REPO_STORAGE_KEY,
  type LastRepoRecord,
} from '../../src/messaging/messages';
import { EvidenceDrawer } from './EvidenceDrawer';
import './App.css';

// Charts are lazy-loaded so the Recharts bundle does not weigh down
// the panel's first paint; a skeleton shows until the chunk arrives.
const ScoreGauge = lazy(() => import('./charts').then((m) => ({ default: m.ScoreGauge })));
const ActivityChart = lazy(() => import('./charts').then((m) => ({ default: m.ActivityChart })));
const LanguageDonut = lazy(() => import('./charts').then((m) => ({ default: m.LanguageDonut })));
const TrajectoryChart = lazy(() => import('./charts').then((m) => ({ default: m.TrajectoryChart })));

type PanelState =
  | { status: 'idle' }
  | { status: 'loading'; repo: LastRepoRecord }
  | {
      status: 'ready';
      overview: OverviewResult;
      report: RepositoryReport;
      activity: ActivityData;
      trajectory: TrajectoryResult;
      supplyChain: SupplyChainData;
      verdict: Verdict;
    }
  | { status: 'error'; repo: LastRepoRecord; error: ProviderErrorData; hasCachedReport: boolean };

type CompareViewState =
  | { status: 'loading' }
  | { status: 'ready'; entries: CompareEntry[] }
  | { status: 'error'; message: string };

/** chrome.storage.local behind the KeyValueStore interface the
 *  SavedReposStore expects. */
const chromeLocalStore = {
  get: (key: string) => browser.storage.local.get(key) as Promise<Record<string, unknown>>,
  set: (items: Record<string, unknown>) => browser.storage.local.set(items),
};

function formatCompareValue(rowKey: string, value: number | string | null): string {
  if (value === null) return '—';
  if (rowKey === 'coverage' || rowKey === 'issueClosure') return `${value}%`;
  return String(value);
}

function confidenceLabel(confidence: RepositoryReport['confidence']): string {
  return confidence === 'high' ? 'High confidence' : confidence === 'medium' ? 'Medium confidence' : 'Low confidence';
}

function formatDate(iso: string | null): string {
  if (!iso) return 'unknown';
  return new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

/** Date + time + relative age, for cache banners: a date alone
 *  ("fetched Dec 30, 2026") does not let the user judge how
 *  stale the cached report is. */
function formatDateTime(iso: string | null, nowMs: number): string {
  if (!iso) return 'unknown';
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return 'unknown';
  const when = new Date(then).toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit',
  });
  const ageMs = Math.max(0, nowMs - then);
  const minutes = Math.floor(ageMs / 60_000);
  const age =
    minutes < 1 ? 'just now'
    : minutes < 60 ? `${minutes}m ago`
    : minutes < 24 * 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m ago`
    : `${Math.floor(minutes / (24 * 60))}d ago`;
  return `${when} (${age})`;
}

function formatCount(n: number | null): string {
  // Unknown stays unknown — never rendered as 0.
  if (n === null || !Number.isFinite(n)) return 'unknown';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function errorGuidance(error: ProviderErrorData): string {
  switch (error.code) {
    case 'NOT_FOUND':
      return 'Check the owner and repository name — this repository does not exist on GitHub, or it is private.';
    case 'RATE_LIMITED':
      // The reset line under the title carries the specifics;
      // repeating the limit here was the screenshot's triple copy.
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

function formatClockTime(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

/** "Resets at 11:42 PM (in 12m 05s)" — or an honest unknown. */
function rateLimitResetLine(rateLimit: RateLimitInfo | null, nowMs: number): string {
  const waitUntil = rateLimitWaitUntilMs(rateLimit);
  if (waitUntil === null) return 'GitHub did not report a reset time.';
  if (waitUntil <= nowMs) return 'The rate-limit window has reset — you can try again.';
  return `Resets at ${formatClockTime(waitUntil)} (in ${formatCountdown(waitUntil - nowMs)}).`;
}

function categoryStatusNote(category: CategoryScore): string {
  if (category.status === 'partial') return 'partial data';
  if (category.status === 'unknown') return 'not enough data';
  return 'complete';
}

function App() {
  const { resolved: theme, toggle: toggleTheme } = useTheme();
  const [lastRepo, setLastRepo] = useState<LastRepoRecord | null>(null);
  const [state, setState] = useState<PanelState>({ status: 'idle' });
  const [drawerCategory, setDrawerCategory] = useState<CategoryScore | null>(null);
  const drawerTriggerRef = useRef<HTMLButtonElement | null>(null);

  // Build 5 — save / compare / export.
  const savedStoreRef = useRef<SavedReposStore | null>(null);
  if (!savedStoreRef.current) savedStoreRef.current = new SavedReposStore(chromeLocalStore);
  const [savedRepos, setSavedRepos] = useState<SavedRepoEntry[]>([]);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [compareSelected, setCompareSelected] = useState<string[]>([]);
  const [compareLimitMessage, setCompareLimitMessage] = useState<string | null>(null);
  const [compareView, setCompareView] = useState<CompareViewState | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportBusy, setExportBusy] = useState(false);

  // Fixes 0.2.1 — connection diagnostics on the error card.
  const [connTest, setConnTest] = useState<{
    status: 'idle' | 'loading' | 'done';
    results: ConnectionProbeResult[] | null;
  }>({ status: 'idle', results: null });
  const [diagnosticsCopied, setDiagnosticsCopied] = useState(false);

  // Rate-limit countdown: tick once a second while a known wait
  // is active, so the reset line counts down live and Refresh /
  // the retry button re-enable the moment the window resets.
  const [nowMs, setNowMs] = useState(() => Date.now());
  const rateLimitWaitUntil =
    state.status === 'error'
      ? rateLimitWaitUntilMs(state.error.rateLimit)
      : state.status === 'ready'
        ? rateLimitWaitUntilMs(state.overview.liveError?.rateLimit ?? state.overview.rateLimit)
        : null;
  useEffect(() => {
    if (rateLimitWaitUntil === null || rateLimitWaitUntil <= Date.now()) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [rateLimitWaitUntil]);

  const analyze = useCallback((repo: LastRepoRecord, forceRefresh = false) => {
    setState({ status: 'loading', repo });
    setConnTest({ status: 'idle', results: null });
    setDiagnosticsCopied(false);
    void browser.runtime
      .sendMessage({ type: 'ANALYZE_REPOSITORY', owner: repo.owner, repo: repo.repo, forceRefresh })
      .then((response: unknown) => {
        const res = response as
          | {
              type: 'ANALYSIS_COMPLETE';
              overview: OverviewResult;
              report: RepositoryReport;
              activity: ActivityData;
              trajectory: TrajectoryResult;
              supplyChain: SupplyChainData;
              verdict: Verdict;
            }
          | {
              type: 'ANALYSIS_ERROR';
              code: ProviderErrorData['code'];
              message: string;
              detail?: string | null;
              status?: number | null;
              rateLimit?: RateLimitInfo | null;
              hasCachedReport?: boolean;
            }
          | undefined;
        if (!res) {
          setState({
            status: 'error',
            repo,
            error: { code: 'UNKNOWN', message: 'No response from the background worker.', status: null, detail: null, rateLimit: null },
            hasCachedReport: false,
          });
          return;
        }
        if (res.type === 'ANALYSIS_COMPLETE') {
          setState({
            status: 'ready',
            overview: res.overview,
            report: res.report,
            activity: res.activity,
            trajectory: res.trajectory,
            supplyChain: res.supplyChain,
            verdict: res.verdict,
          });
        } else {
          setState({
            status: 'error',
            repo,
            error: {
              code: res.code,
              message: res.message,
              status: res.status ?? null,
              detail: res.detail ?? null,
              rateLimit: res.rateLimit ?? null,
            },
            hasCachedReport: res.hasCachedReport ?? false,
          });
        }
      })
      .catch(() => {
        setState({
          status: 'error',
          repo,
          error: { code: 'UNKNOWN', message: 'Could not reach the background worker.', status: null, detail: null, rateLimit: null },
          hasCachedReport: false,
        });
      });
  }, []);

  /** 0.3.0 — retry just the supply-chain check (fresh OSV /
   *  deps.dev lookups) and merge the result into the ready state.
   *  The verdict is not recomputed here: a retried supply chain
   *  could change it, so the retry also re-runs the analysis
   *  cache-first — which is cheap, because the report itself is
   *  cached. Simpler and always consistent: retry = full refresh
   *  of the supply chain + a cache-first re-analysis. */
  const [supplyChainRetrying, setSupplyChainRetrying] = useState(false);
  const retrySupplyChain = useCallback(() => {
    if (state.status !== 'ready' || !lastRepo) return;
    setSupplyChainRetrying(true);
    const repo = lastRepo;
    void browser.runtime
      .sendMessage({
        type: 'RETRY_SUPPLY_CHAIN',
        owner: repo.owner,
        repo: repo.repo,
        branch: state.overview.facts.defaultBranch,
      })
      .then((response: unknown) => {
        const res = response as
          | { type: 'SUPPLY_CHAIN_RESULT'; supplyChain: SupplyChainData }
          | undefined;
        setSupplyChainRetrying(false);
        if (res?.type !== 'SUPPLY_CHAIN_RESULT') return;
        // Re-run the analysis cache-first so the verdict is
        // recomputed against the fresh supply-chain data.
        analyze(repo, false);
      })
      .catch(() => setSupplyChainRetrying(false));
  }, [state, lastRepo, analyze]);

  /** Probe api.github.com + github.com from the background worker
   *  and show the raw outcome per host. A blocked API host shows
   *  up here as "api.github.com: unreachable" while github.com
   *  answers — that is the difference between a blocked host and
   *  a dead connection. */
  const runConnectionTest = useCallback(() => {
    setConnTest({ status: 'loading', results: null });
    void browser.runtime
      .sendMessage({ type: 'TEST_CONNECTION' })
      .then((response: unknown) => {
        const res = response as
          | { type: 'TEST_CONNECTION_RESULT'; results: ConnectionProbeResult[] }
          | undefined;
        setConnTest({
          status: 'done',
          results: res?.type === 'TEST_CONNECTION_RESULT' ? res.results : null,
        });
      })
      .catch(() => setConnTest({ status: 'done', results: null }));
  }, []);

  /** Copy a diagnostics packet for support: repo, error, raw
   *  detail, time, extension version. No tokens or personal data. */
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
      // Clipboard unavailable; the detail line above already shows it.
    } finally {
      area.remove();
    }
  }

  useEffect(() => {
    void browser.storage.local.get(LAST_REPO_STORAGE_KEY).then((result) => {
      const record = result[LAST_REPO_STORAGE_KEY] as LastRepoRecord | undefined;
      if (record) {
        setLastRepo(record);
        analyze(record);
      }
    });
    void savedStoreRef.current?.load().then(setSavedRepos).catch(() => undefined);
    const onStorage = (changes: Record<string, { newValue?: unknown }>) => {
      const change = changes[LAST_REPO_STORAGE_KEY];
      if (change?.newValue) {
        const record = change.newValue as LastRepoRecord;
        setLastRepo(record);
        analyze(record);
      }
      const savedChange = changes[SAVED_REPOS_STORAGE_KEY];
      if (savedChange) {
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

  const overview = state.status === 'ready' ? state.overview : null;
  const report = state.status === 'ready' ? state.report : null;
  const activity = state.status === 'ready' ? state.activity : null;
  const trajectory = state.status === 'ready' ? state.trajectory : null;
  const supplyChain = state.status === 'ready' ? state.supplyChain : null;
  const verdict = state.status === 'ready' ? state.verdict : null;
  const facts = overview?.facts ?? null;

  /** 0.3.0 — a verdict reason opens the evidence behind it:
   *  a category key opens that category's evidence drawer; a
   *  section key scrolls to the section that holds the evidence. */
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

  // Refresh forces a live request, so it is disabled only while a
  // known rate-limit wait is still ahead; the countdown tick
  // re-enables it when the window resets.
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

  // --- Build 5: save / compare / export handlers ---

  const currentRepoId = report && overview ? report.repoId : null;
  const isCurrentSaved = currentRepoId !== null && savedRepos.some((e) => e.repoId === currentRepoId.toLowerCase());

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
    void store.add(entry).then((result) => {
      if (!result.ok) {
        setSaveMessage(
          `Saved list is full (${MAX_SAVED_REPOS} repositories) — remove one to save another.`,
        );
        return;
      }
      return store.load().then(setSavedRepos);
    });
  }, [overview, report, currentRepoId, isCurrentSaved]);

  /** Open a saved repo in the panel: re-analyze it in place
   *  (cache-first, so no wasted API calls). */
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

  /** Fetch one repo's full analysis (cache-first) for the compare
   *  table. The current repo reuses the already-loaded result. */
  const fetchCompareEntry = useCallback(
    async (owner: string, repo: string): Promise<CompareEntry | null> => {
      if (state.status === 'ready' && state.overview.facts.owner === owner && state.overview.facts.name === repo) {
        return { repoId: state.report.repoId, overview: state.overview, report: state.report, activity: state.activity };
      }
      try {
        const response = (await browser.runtime.sendMessage({
          type: 'ANALYZE_REPOSITORY',
          owner,
          repo,
        })) as
          | { type: 'ANALYSIS_COMPLETE'; overview: OverviewResult; report: RepositoryReport; activity: ActivityData }
          | { type: 'ANALYSIS_ERROR'; message: string }
          | undefined;
        if (!response || response.type !== 'ANALYSIS_COMPLETE') return null;
        return { repoId: response.report.repoId, overview: response.overview, report: response.report, activity: response.activity };
      } catch {
        return null;
      }
    },
    [state],
  );

  const runCompare = useCallback(() => {
    if (compareSelected.length < 2) return;
    setCompareView({ status: 'loading' });
    void (async () => {
      const entries: CompareEntry[] = [];
      for (const repoId of compareSelected) {
        const [, ownerRepo] = repoId.split(':');
        const [owner, repo] = (ownerRepo ?? '').split('/');
        if (!owner || !repo) continue;
        const entry = await fetchCompareEntry(owner, repo);
        if (entry) entries.push(entry);
      }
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
      if (!overview || !report || !activity) return;
      setExportError(null);
      setExportBusy(true);
      const filename = exportFilename(overview.facts.owner, overview.facts.name, format);
      const content =
        format === 'json'
          ? toReportJson(overview, report, activity)
          : reportToMarkdown(overview, report, activity);
      const mimeType = format === 'json' ? 'application/json' : 'text/markdown';
      void downloadFile(filename, content, mimeType).then((result) => {
        setExportBusy(false);
        if (!result.ok) setExportError(result.error);
      });
    },
    [overview, report, activity],
  );

  const exportCompare = useCallback(() => {
    if (compareView?.status !== 'ready') return;
    setExportError(null);
    setExportBusy(true);
    void downloadFile(compareExportFilename(), compareToMarkdown(compareView.entries), 'text/markdown').then(
      (result) => {
        setExportBusy(false);
        if (!result.ok) setExportError(result.error);
      },
    );
  }, [compareView]);

  return (
    <main className="sidepanel">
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
        <section className="card compare-card" aria-label="Repository comparison">
          <h2>Compare</h2>
          {compareView.status === 'loading' && <p className="muted">Loading the selected repositories…</p>}
          {compareView.status === 'error' && (
            <p className="error-title" role="alert">
              {compareView.message}
            </p>
          )}
          {compareView.status === 'ready' && (
            <>
              <div className="compare-table-wrap">
                <table className="compare-table">
                  <thead>
                    <tr>
                      <th scope="col">Metric</th>
                      {compareView.entries.map((entry) => (
                        <th scope="col" key={entry.repoId}>
                          {entry.overview.facts.fullName}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {buildCompareRows(compareView.entries).map((row) => (
                      <tr key={row.key}>
                        <th scope="row">{row.label}</th>
                        {row.values.map((value, i) => (
                          <td key={i} className={row.best[i] ? 'best' : undefined}>
                            {formatCompareValue(row.key, value)}
                            {row.best[i] ? ' ★ Best' : ''}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="muted small">
                Every column uses the same metric definitions. A score is an evidence-based
                heuristic, not proof of quality or safety — check coverage and confidence next to
                each score.
              </p>
              <div className="actions">
                <button type="button" className="btn" onClick={exportCompare} disabled={exportBusy}>
                  Download comparison (Markdown)
                </button>
                <button type="button" className="btn" onClick={() => setCompareView(null)}>
                  Back to report
                </button>
              </div>
            </>
          )}
          {compareView.status !== 'ready' && (
            <button type="button" className="btn" onClick={() => setCompareView(null)}>
              Back to report
            </button>
          )}
        </section>
      )}

      {state.status === 'idle' && (
        <section className="card" aria-label="No repository detected">
          <p className="muted">
            No repository detected yet. Open a GitHub repository page, then click “Analyze with
            RepoRadar”.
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
            <button type="button" className="btn" onClick={runConnectionTest} disabled={connTest.status === 'loading'}>
              {connTest.status === 'loading' ? 'Testing…' : 'Test connection'}
            </button>
            <button type="button" className="btn" onClick={copyDiagnostics}>
              {diagnosticsCopied ? 'Copied ✓' : 'Copy diagnostics'}
            </button>
          </div>
          {connTest.status === 'done' && connTest.results && (
            <ul className="muted small conn-results" role="status">
              {connTest.results.map((result) => (
                <li key={result.host}>
                  {result.host}:{' '}
                  {result.ok
                    ? `reachable (${result.status}, ${result.elapsedMs} ms)`
                    : `unreachable — ${result.error ?? 'unknown error'}`}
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

      {overview && facts && (
        <>
          {overview.stale && (
            <p className="banner" role="status">
              Showing cached data from {formatDateTime(facts.fetchedAt, nowMs)} — the live request failed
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

          {/* 0.3.0 — verdict banner: the adoption signal, above
              the gauge. Every reason is a button that opens the
              evidence behind it. */}
          {verdict && (
            <section
              className={`card verdict-card verdict-${verdict.label}`}
              aria-label="Adoption verdict"
              id="verdict-section"
            >
              <p className="verdict-label">{verdict.title}</p>
              <p className="muted small">{verdict.subtitle}</p>
              <ul className="verdict-reasons">
                {verdict.reasons.map((reason) => (
                  <li key={reason.text}>
                    <button
                      type="button"
                      className="verdict-reason"
                      onClick={(event) => openReason(reason, event.currentTarget)}
                      title="Show the evidence behind this reason"
                    >
                      {reason.text}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {report && (
            <section className="card score-card" aria-label="Repository health score" id="score-section">
              {report.provisional ? (
                <>
                  <p className="banner provisional" role="status">
                    Not enough data to score — this is a provisional report. Coverage is{' '}
                    {report.coverage}%, below the 40% minimum for a score.
                  </p>
                  <h2>Health score: not enough data</h2>
                </>
              ) : (
                <div className="score-hero">
                  <Suspense fallback={<div className="skeleton skeleton-gauge" aria-hidden="true" />}>
                    <ScoreGauge
                      score={report.overallScore as number}
                      grade={report.grade as string}
                      gradeText={gradeLabel(report.grade)}
                    />
                  </Suspense>
                  <div className="score-meta">
                    <p className="score-meta-line">
                      Coverage <strong>{report.coverage}%</strong>
                    </p>
                    <p className="score-meta-line">{confidenceLabel(report.confidence)}</p>
                    <p className="score-meta-line muted small">
                      Score model {report.scoreModelVersion}
                    </p>
                    <p className="score-meta-line muted small">
                      Scored {formatDate(report.generatedAt)}
                    </p>
                  </div>
                </div>
              )}
              {report.provisional && (
                <p className="muted small">
                  Coverage {report.coverage}% · {confidenceLabel(report.confidence)} · Score model{' '}
                  {report.scoreModelVersion}
                </p>
              )}
              <div className="actions" aria-label="Save, compare and export this report">
                <button type="button" className="btn" onClick={toggleSaveCurrent}>
                  {isCurrentSaved ? 'Saved ✓ — Remove' : 'Save this repo'}
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => currentRepoId && toggleCompare(currentRepoId)}
                  aria-pressed={currentRepoId !== null && compareSelected.includes(currentRepoId)}
                >
                  {currentRepoId !== null && compareSelected.includes(currentRepoId)
                    ? 'In comparison ✓'
                    : 'Add to compare'}
                </button>
                <button type="button" className="btn" onClick={() => exportCurrent('json')} disabled={exportBusy}>
                  Download JSON
                </button>
                <button type="button" className="btn" onClick={() => exportCurrent('md')} disabled={exportBusy}>
                  Download Markdown
                </button>
              </div>
              {saveMessage && (
                <p className="muted small" role="status">
                  {saveMessage}
                </p>
              )}
              {exportError && (
                <p className="error-title small" role="alert">
                  Export failed: {exportError}
                </p>
              )}
            </section>
          )}

          {/* 0.3.0 — Trajectory: 52 weeks of commit activity,
              trend line, and the 3-month projection. */}
          {trajectory && (
            <section className="card" aria-label="Trajectory and forecast" id="trajectory-section">
              <h3>Trajectory</h3>
              {trajectory.status === 'ok' ? (
                <>
                  <p>
                    <strong>{classificationLabel(trajectory.classification)}</strong>
                    {' — '}
                    {slopeWords(trajectory.slope, trajectory.classification)}
                  </p>
                  <Suspense fallback={<div className="skeleton skeleton-chart" aria-hidden="true" />}>
                    <TrajectoryChart trajectory={trajectory} />
                  </Suspense>
                  <p className="muted small">
                    {trajectory.restarted
                      ? 'Activity restarted after a quiet period.'
                      : trajectory.momentum === null
                        ? 'Momentum could not be measured — there is no earlier activity to compare against.'
                        : `Recent activity is ${trajectory.momentum}× the previous two months.`}
                  </p>
                  <p className="muted small">
                    If this continues, about {trajectory.forecastWeekly} commits a week in 3
                    months. This is a linear projection, not a promise.
                  </p>
                  <p className="muted small">
                    Releases per quarter (last 12 months):{' '}
                    {trajectory.releaseCadence.quarters.join(', ')} — trend{' '}
                    {trajectory.releaseCadence.trend === 'none'
                      ? 'none (no releases in 12 months)'
                      : trajectory.releaseCadence.trend}
                    .
                    {trajectory.releaseCadence.truncated
                      ? ' Based on the newest 20 releases — older releases in the last 12 months may be missing, so these counts are minimums.'
                      : ''}
                  </p>
                </>
              ) : trajectory.deferred ? (
                <p className="muted small">
                  Trajectory deferred to save GitHub budget — refresh later to measure the trend.
                  The trend is unknown, not zero.
                </p>
              ) : trajectory.status === 'insufficient' ? (
                <p className="muted small">
                  {trajectory.insufficientReason === 'no-activity'
                    ? `GitHub reports ${trajectory.weeksUsed} complete weeks with no commits — there is no activity trend to measure.`
                    : trajectory.insufficientReason === 'short-history'
                      ? `Activity history is too short to measure a trend — commits span only ${trajectory.historySpanWeeks} ${trajectory.historySpanWeeks === 1 ? 'week' : 'weeks'} (${trajectory.activeWeeks} active), so no classification or forecast is claimed yet.`
                      : `Not enough weekly data to measure a trend yet — only ${trajectory.weeksUsed} complete ${trajectory.weeksUsed === 1 ? 'week' : 'weeks'} of commit activity (12 needed).`}
                </p>
              ) : (
                <p className="muted small">
                  Commit history trend is unknown — GitHub&apos;s activity stats could not be
                  collected, so no trend is claimed.
                </p>
              )}
            </section>
          )}

          {/* 0.3.0 — Categories now live in their own section,
              after the trajectory (Verdict → gauge → Trajectory →
              categories → Supply chain → observations → evidence). */}
          {report && (
            <section className="card" aria-label="Category scores" id="categories-section">
              <h3>Categories</h3>
              <ul className="category-rows" aria-label="Category scores — select a category to see its evidence">
                {report.categories.map((category) => (
                  <li key={category.key}>
                    <button
                      type="button"
                      className="cat-row"
                      onClick={(event) => openDrawer(category, event.currentTarget)}
                      aria-expanded={drawerCategory?.key === category.key}
                      aria-label={`${category.label}, score ${category.score === null ? 'not scored' : `${category.score} out of 100`}, ${categoryStatusNote(category)} — view evidence`}
                    >
                      <span className="cat-label">
                        {category.label}
                        <span className="cat-status muted"> — {categoryStatusNote(category)}</span>
                      </span>
                      <span className="lang-bar" aria-hidden="true">
                        <span style={{ width: `${category.score ?? 0}%` }} />
                      </span>
                      <span className="cat-score">
                        {category.score === null ? '—' : category.score}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
              {report.sampleNotes.length > 0 && (
                <ul className="muted small sample-notes">
                  {report.sampleNotes.map((note) => (
                    <li key={note}>{note}</li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {/* 0.3.0 — Supply chain: dependency risk signals. This
              never changes the health score — it feeds the verdict. */}
          {supplyChain && (
            <section className="card" aria-label="Supply-chain risk" id="supply-chain-section">
              <h3>Supply chain</h3>
              {supplyChain.status === 'no-manifest' && (
                <p className="muted">
                  No supported dependency manifest found in this repository.
                </p>
              )}
              {supplyChain.status === 'unknown' && supplyChain.deferred && (
                <p className="muted">
                  Supply-chain check deferred to save GitHub budget — refresh later to run it.
                  Dependency risk is unknown, not zero.
                </p>
              )}
              {supplyChain.status === 'unknown' && !supplyChain.deferred && (
                <>
                  <p className="muted">
                    Supply-chain risk could not be checked
                    {supplyChain.error ? `: ${supplyChain.error.message}` : '.'}
                  </p>
                  <div className="actions">
                    <button
                      type="button"
                      className="btn"
                      onClick={retrySupplyChain}
                      disabled={supplyChainRetrying}
                    >
                      {supplyChainRetrying ? 'Checking…' : 'Retry supply-chain check'}
                    </button>
                  </div>
                </>
              )}
              {(supplyChain.status === 'ok' || supplyChain.status === 'partial') &&
                supplyChain.riskScore !== null &&
                supplyChain.riskLabel && (
                <>
                  <p>
                    <strong>Risk: {riskLabelText(supplyChain.riskLabel)}</strong>
                    {' · '}
                    {supplyChain.riskScore} / 100
                    {supplyChain.provisional ? ' (provisional)' : ''}
                  </p>
                  {supplyChain.status === 'partial' && (
                    <p className="muted small">
                      Partial check — {(supplyChain.failedManifests ?? []).join(', ') || 'a manifest'}{' '}
                      could not be read, so this covers only the manifests that could. The
                      unread part is unknown, not clean.
                    </p>
                  )}
                  <p className="muted small">
                    {supplyChain.depsScanned} dependencies scanned ·{' '}
                    {supplyChain.depsChecked ?? supplyChain.depsScanned} checked ·{' '}
                    {supplyChain.vulnerableDeps} vulnerable ·{' '}
                    {supplyChain.totalVulnerabilities} vulnerabilities ·{' '}
                    {supplyChain.abandonedDeps === null
                      ? 'abandoned count unknown'
                      : `${supplyChain.abandonedDeps} abandoned (${supplyChain.abandonedChecked ?? supplyChain.depsScanned} of ${supplyChain.depsScanned} checked)`}
                  </p>
                  {supplyChain.manifests.length > 0 && (
                    <p className="muted small">
                      Manifests: {supplyChain.manifests.map((m) => m.path).join(', ')}
                      {supplyChain.hasLockfile
                        ? ` · lockfile present${supplyChain.lockfiles?.length ? ` (${supplyChain.lockfiles.join(', ')})` : ''}`
                        : ' · no lockfile'}
                      {supplyChain.truncated ? ' · dependency list capped at 50' : ''}
                    </p>
                  )}
                  {supplyChain.vulnerabilities.length > 0 && (
                    <ul className="vuln-list">
                      {supplyChain.vulnerabilities.map((vuln) => (
                        <li key={`${vuln.ecosystem}:${vuln.packageName}:${vuln.id}`} className="vuln-item">
                          <strong>
                            {vuln.packageName}
                            {vuln.versionSpec
                              ? `@${vuln.versionSpec}`
                              : vuln.version
                                ? `@${vuln.version}`
                                : ''}
                          </strong>
                          {' — '}
                          {vuln.id}{' '}
                          <span className={`sev-badge sev-${vuln.severity}`}>
                            {vuln.severity === 'unknown'
                              ? 'Unknown severity'
                              : vuln.severity.charAt(0).toUpperCase() + vuln.severity.slice(1)}
                            {vuln.cvssScore !== null ? ` · CVSS ${vuln.cvssScore}` : ''}
                          </span>{' '}
                          {vuln.confirmation !== 'confirmed' && (
                            <span className="sev-badge sev-possible">Possible — range allows it</span>
                          )}{' '}
                          {vuln.dev && <span className="sev-badge sev-dev">Dev dependency</span>}
                          <p className="muted small">{vuln.summary}</p>
                          {vuln.confirmation !== 'confirmed' && (
                            <p className="muted small">
                              Checked at the range minimum ({vuln.version}); the installed
                              version may be newer and patched.
                            </p>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                  {supplyChain.vulnerabilities.length === 0 && (
                    <p className="muted small">
                      No known vulnerabilities in the dependencies checked. Range
                      specifications are checked at their minimum — the installed version
                      may be newer.
                    </p>
                  )}
                  <p className="muted small">
                    Sources: OSV vulnerability database + deps.dev + repository root listing · observed{' '}
                    {new Date(supplyChain.fetchedAt).toLocaleString()}
                  </p>
                </>
              )}
            </section>
          )}

          {activity && (
            <section className="card" aria-label="Commit activity">
              <h3>Commit activity</h3>
              {activity.commits === null ? (
                <p className="muted small">Commit activity could not be collected.</p>
              ) : (
                <>
                  <Suspense fallback={<div className="skeleton skeleton-chart" aria-hidden="true" />}>
                    <ActivityChart activity={activity} nowMs={new Date(report?.generatedAt ?? Date.now()).getTime()} />
                  </Suspense>
                  {activity.truncated.commits && (
                    <p className="muted small">
                      Commit sample capped at 100 commits — the chart shows a sample, not the full
                      history.
                    </p>
                  )}
                </>
              )}
            </section>
          )}

          {report && (report.observations.good.length > 0 || report.observations.caution.length > 0 || report.observations.unknown.length > 0) && (
            <section className="card" aria-label="Observations">
              <h3>What the evidence shows</h3>
              {report.observations.good.length > 0 && (
                <>
                  <h4 className="obs-heading good"><span aria-hidden="true">✓ </span>Good signs</h4>
                  <ul className="obs">
                    {report.observations.good.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </>
              )}
              {report.observations.caution.length > 0 && (
                <>
                  <h4 className="obs-heading caution"><span aria-hidden="true">! </span>Possible concerns</h4>
                  <ul className="obs">
                    {report.observations.caution.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </>
              )}
              {report.observations.unknown.length > 0 && (
                <>
                  <h4 className="obs-heading unknown"><span aria-hidden="true">? </span>Could not be concluded</h4>
                  <ul className="obs">
                    {report.observations.unknown.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </>
              )}
            </section>
          )}

          <section className="card" aria-label="Repository overview" id="overview-section">
            <h2>
              <a href={repoUrl({ owner: facts.owner, repo: facts.name })} target="_blank" rel="noreferrer">
                {facts.owner}/{facts.name}
              </a>
            </h2>
            {facts.description && <p className="description">{facts.description}</p>}
            <p className="badges">
              {facts.archived && <span className="badge warn">Archived</span>}
              {facts.disabled && <span className="badge warn">Disabled</span>}
              {facts.isTemplate && <span className="badge">Template</span>}
              {facts.sizeKb === 0 && facts.pushedAt === null && (
                <span className="badge warn">Empty repository</span>
              )}
              {facts.isFork && <span className="badge">Fork</span>}
              {facts.licenseSpdxId && facts.licenseSpdxId !== 'NOASSERTION' && (
                <span className="badge">{facts.licenseSpdxId}</span>
              )}
              {facts.primaryLanguage && <span className="badge">{facts.primaryLanguage}</span>}
              <span className="badge">Default branch: {facts.defaultBranch}</span>
            </p>
            <dl className="metrics">
              <div>
                <dt>Stars</dt>
                <dd>{formatCount(facts.stars)}</dd>
              </div>
              <div>
                <dt>Forks</dt>
                <dd>{formatCount(facts.forks)}</dd>
              </div>
              <div>
                <dt>Watchers</dt>
                <dd>{formatCount(facts.watchers)}</dd>
              </div>
              <div>
                <dt>Open issues*</dt>
                <dd>{formatCount(facts.openIssuesCount)}</dd>
              </div>
            </dl>
            <p className="muted small">
              * GitHub counts open issues and open pull requests together in this number.
            </p>
            <p className="muted small">
              Created {formatDate(facts.createdAt)} · Updated {formatDate(facts.updatedAt)} · Last
              push {formatDate(facts.pushedAt)}
            </p>
          </section>

          <section className="card" aria-label="Languages">
            <h3>Languages</h3>
            {overview.languagesError && (
              <p className="muted small" role="status">
                Language data unavailable: {overview.languagesError.message}
              </p>
            )}
            {overview.languages && overview.languages.entries.length > 0 ? (
              <Suspense fallback={<div className="skeleton skeleton-chart" aria-hidden="true" />}>
                <LanguageDonut languages={overview.languages} />
              </Suspense>
            ) : (
              !overview.languagesError && <p className="muted small">No language data reported.</p>
            )}
          </section>

          <section className="card" aria-label="Evidence and rate limit" id="evidence-section">
            <h3>Evidence</h3>
            <p className="muted small">
              Fetched {new Date(facts.fetchedAt).toLocaleString()} from api.github.com · Score model{' '}
              {report?.scoreModelVersion ?? SCORE_MODEL_VERSION}
            </p>
            <ul className="evidence">
              {overview.evidence.map((item) => (
                <li key={item.key}>
                  <strong>{item.key}:</strong> {String(item.value)}
                  <span className="muted"> — {item.source}</span>
                  {item.limitation && <span className="muted"> ({item.limitation})</span>}
                </li>
              ))}
            </ul>
            {overview.rateLimit && overview.rateLimit.remaining !== null && (
              <p className="muted small">
                GitHub API: {overview.rateLimit.remaining}
                {overview.rateLimit.limit !== null ? ` / ${overview.rateLimit.limit}` : ''} requests
                remaining
                {overview.rateLimit.resetAtMs !== null
                  ? ` · resets in ${resetInLabel(overview.rateLimit)}`
                  : ''}
              </p>
            )}
          </section>
        </>
      )}

      {savedRepos.length > 0 && (
        <section className="card" aria-label="Saved repositories">
          <h3>
            Saved repositories ({savedRepos.length}/{MAX_SAVED_REPOS})
          </h3>
          {savedRepos.length >= MAX_SAVED_REPOS && (
            <p className="muted small" role="status">
              Saved list is full — remove a repository to save another.
            </p>
          )}
          <ul className="saved-list">
            {savedRepos.map((entry) => (
              <li key={entry.repoId} className="saved-item">
                <button type="button" className="saved-open" onClick={() => openSaved(entry)} title={`Open ${entry.owner}/${entry.repo} in the panel`}>
                  {entry.owner}/{entry.repo}
                </button>
                <span className="saved-score">
                  {entry.overallScore === null
                    ? 'Not enough data'
                    : `${entry.overallScore} · ${entry.grade ?? ''}`}
                  {' · '}
                  {formatDate(entry.savedAt)}
                </span>
                <label className="compare-check">
                  <input
                    type="checkbox"
                    checked={compareSelected.includes(entry.repoId)}
                    onChange={() => toggleCompare(entry.repoId)}
                    aria-label={`Select ${entry.owner}/${entry.repo} for comparison`}
                  />
                  Compare
                </label>
                <button
                  type="button"
                  className="btn small-btn"
                  onClick={() => removeSaved(entry.repoId)}
                  aria-label={`Remove ${entry.owner}/${entry.repo} from saved repositories`}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
          {compareLimitMessage && (
            <p className="muted small" role="status">
              {compareLimitMessage}
            </p>
          )}
          {compareSelected.length > 0 && (
            <p className="muted small" role="status">
              {compareSelected.length} selected for comparison
              {compareSelected.length < 2 ? ' — select at least 2 to compare' : ''}.
            </p>
          )}
          <button
            type="button"
            className="primary"
            onClick={runCompare}
            disabled={compareSelected.length < 2 || compareView?.status === 'loading'}
          >
            Compare ({compareSelected.length} selected)
          </button>
        </section>
      )}

      {drawerCategory && report && (
        <EvidenceDrawer category={drawerCategory} evidence={report.evidence} onClose={closeDrawer} />
      )}

      <footer className="muted small">
        A score is an evidence-based heuristic, not proof of quality or safety.
      </footer>
    </main>
  );
}

export default App;
