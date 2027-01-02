// Side panel — view composition only (Refactor R3: state and
// handlers live in ./hooks/*; presentational sections in
// ./sections.tsx). Behaviour and rendering are unchanged from
// the pre-R3 component.

import { useCallback, useEffect, useRef, useState } from 'react';

import type { VerdictReason } from '../../src/analysis/verdict';
import { formatCountdown, rateLimitWaitUntilMs, resetInLabel } from '../../src/api/rate-limit';
import type { CategoryScore } from '../../src/domain/report';
import type { ProviderErrorData } from '../../src/domain/repository';
import type { LastRepoRecord } from '../../src/messaging/messages';
import { getIdleCallbackApi } from '../../src/shared/browser-api';
import { formatClockTime, formatDateTime } from '../../src/shared/format';
import { errorRetryAction, isRefreshDisabled } from '../../src/shared/rate-limit-ui';
import { useTheme } from '../../src/shared/theme';
import type { SavedRepoEntry } from '../../src/storage/saved-repos';
import { EvidenceDrawer } from './EvidenceDrawer';
import { useAnalysis } from './hooks/useAnalysis';
import { useCompare } from './hooks/useCompare';
import { useDiagnostics } from './hooks/useDiagnostics';
import { useExport } from './hooks/useExport';
import { useSavedRepos } from './hooks/useSavedRepos';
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

function rateLimitResetLine(rateLimit: ProviderErrorData['rateLimit'], nowMs: number): string {
  const waitUntil = rateLimitWaitUntilMs(rateLimit);
  if (waitUntil === null) return 'GitHub did not report a reset time.';
  if (waitUntil <= nowMs) return 'The rate-limit window has reset — you can try again.';
  return `Resets at ${formatClockTime(waitUntil)} (in ${formatCountdown(waitUntil - nowMs)}).`;
}

function App() {
  const { resolved: theme, toggle: toggleTheme } = useTheme();
  const { connTest, diagnosticsCopied, runConnectionTest, copyDiagnostics, resetDiagnostics } =
    useDiagnostics();
  const {
    lastRepo,
    setLastRepo,
    state,
    result,
    announcement,
    supplyChainRetrying,
    analyze,
    retrySupplyChain,
  } = useAnalysis({ onAnalyzeStart: resetDiagnostics });
  const {
    compareSelected,
    compareLimitMessage,
    compareView,
    toggleCompare,
    runCompare,
    closeCompare,
    removeFromSelection,
  } = useCompare();
  const { savedRepos, saveMessage, toggleSaveCurrent, removeSaved } = useSavedRepos({
    onRemoved: removeFromSelection,
  });
  const { exportError, exportBusy, exportCurrent, exportCompare } = useExport();

  const [drawerCategory, setDrawerCategory] = useState<CategoryScore | null>(null);
  const drawerTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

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

  // Prefetch the lazy charts chunk while idle (Batch 11) so
  // the gauge/bars are ready when the core score lands, without
  // weighing down first paint.
  useEffect(() => {
    const idleApi = getIdleCallbackApi();
    const ric = idleApi.requestIdleCallback?.bind(window);
    const handle = ric
      ? ric(() => void import('./charts').catch(() => undefined))
      : window.setTimeout(() => void import('./charts').catch(() => undefined), 500);
    return () => {
      if (ric) idleApi.cancelIdleCallback?.(handle);
      else window.clearTimeout(handle);
    };
  }, []);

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

  const openSaved = useCallback(
    (entry: SavedRepoEntry) => {
      const record: LastRepoRecord = {
        owner: entry.owner,
        repo: entry.repo,
        url: `https://github.com/${entry.owner}/${entry.repo}`,
        detectedAt: new Date().toISOString(),
      };
      setLastRepo(record);
      closeCompare();
      analyze(record);
    },
    [analyze, setLastRepo, closeCompare],
  );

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
          onExport={() => exportCompare(compareView)}
          onClose={closeCompare}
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
        <section
          className="card error-card"
          aria-label="Repository could not be loaded"
          role="alert"
        >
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
            <button type="button" className="btn" onClick={() => copyDiagnostics(state)}>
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
                    github.com answers but api.github.com does not — the API host looks blocked from
                    this browser, not your whole connection.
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
            onToggleSave={() =>
              toggleSaveCurrent({ overview, report, currentRepoId, isCurrentSaved })
            }
            onToggleCompare={() => currentRepoId && toggleCompare(currentRepoId)}
            onExport={(format) => exportCurrent(result, format)}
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
        onRunCompare={() => runCompare(result)}
      />

      {drawerCategory && report && (
        <EvidenceDrawer
          category={drawerCategory}
          evidence={report.evidence}
          onClose={closeDrawer}
        />
      )}

      <footer className="muted small">
        A score is an evidence-based heuristic, not proof of quality or safety.
      </footer>
    </main>
  );
}

export { categoryStatusNote };
export default App;
