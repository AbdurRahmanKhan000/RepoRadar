// Side-panel sections — extracted from App.tsx (Batch 9
// refactor). Presentational only: App owns state and handlers,
// these components render one card each. Pending trajectory /
// supply-chain sections say so explicitly while the live stage
// is still in flight (progressive rendering).

import { lazy, Suspense } from 'react';

import { gradeLabel } from '../../src/analysis/scoring';
import {
  classificationLabel,
  slopeWords,
  type TrajectoryResult,
} from '../../src/analysis/trajectory';
import type { Verdict, VerdictReason } from '../../src/analysis/verdict';
import { buildCompareRows, type CompareEntry } from '../../src/compare/compare';
import type { ActivityData } from '../../src/domain/activity';
import type { AnalysisStageTimings, CategoryScore, RepositoryReport } from '../../src/domain/report';
import type { OverviewResult } from '../../src/domain/repository';
import {
  confidenceLabel,
  formatCompareValue,
  formatCount,
  formatDate,
  formatDateTimeFull,
  formatEvidenceValue,
  formatSavedScore,
  gradeBoundaryNote,
} from '../../src/shared/format';
import { repoUrl } from '../../src/shared/repo-url';
import { riskLabelText } from '../../src/supply-chain/scoring';
import type { SupplyChainData } from '../../src/supply-chain/types';
import { MAX_SAVED_REPOS, type SavedRepoEntry } from '../../src/storage/saved-repos';

const ScoreGauge = lazy(() => import('./charts').then((m) => ({ default: m.ScoreGauge })));
const ActivityChart = lazy(() => import('./charts').then((m) => ({ default: m.ActivityChart })));
const LanguageDonut = lazy(() => import('./charts').then((m) => ({ default: m.LanguageDonut })));
const TrajectoryChart = lazy(() => import('./charts').then((m) => ({ default: m.TrajectoryChart })));

export function categoryStatusNote(category: CategoryScore): string {
  if (category.status === 'partial') return 'partial data';
  if (category.status === 'unknown') return 'not enough data';
  return 'complete';
}

export function VerdictSection({
  verdict,
  onReason,
}: {
  verdict: Verdict;
  onReason: (reason: VerdictReason, trigger: HTMLButtonElement) => void;
}) {
  return (
    <section
      className={`card verdict-card verdict-${verdict.label}`}
      aria-label="Adoption verdict"
      id="verdict-section"
    >
      <h2 className="verdict-label">{verdict.title}</h2>
      <p className="muted small">{verdict.subtitle}</p>
      <ul className="verdict-reasons">
        {verdict.reasons.map((reason, i) => (
          <li key={`${reason.evidenceKey}-${i}`}>
            <button
              type="button"
              className="verdict-reason"
              onClick={(event) => onReason(reason, event.currentTarget)}
              title="Show the evidence behind this reason"
            >
              {reason.text}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function ScoreSection({
  report,
  isCurrentSaved,
  inCompare,
  exportBusy,
  saveMessage,
  exportError,
  onToggleSave,
  onToggleCompare,
  onExport,
}: {
  report: RepositoryReport;
  isCurrentSaved: boolean;
  inCompare: boolean;
  exportBusy: boolean;
  saveMessage: string | null;
  exportError: string | null;
  onToggleSave: () => void;
  onToggleCompare: () => void;
  onExport: (format: 'json' | 'md') => void;
}) {
  const boundaryNote = gradeBoundaryNote(report.overallScore, report.overallScoreRaw, report.grade);
  return (
    <section className="card score-card" aria-label="Repository health score" id="score-section">
      <h2 className="visually-hidden">Health score</h2>
      {report.provisional ? (
        <>
          <p className="banner provisional" role="status">
            Not enough data to score — this is a provisional report. Coverage is {report.coverage}
            %, below the 40% minimum for a score.
          </p>
          <p className="score-provisional">Health score: not enough data</p>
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
            <p className="score-meta-line muted small">Score model {report.scoreModelVersion}</p>
            <p className="score-meta-line muted small">Scored {formatDate(report.generatedAt)}</p>
            {boundaryNote && <p className="score-meta-line muted small">{boundaryNote}</p>}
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
        <button type="button" className="btn" onClick={onToggleSave}>
          {isCurrentSaved ? 'Saved ✓ — Remove' : 'Save this repo'}
        </button>
        <button type="button" className="btn" onClick={onToggleCompare} aria-pressed={inCompare}>
          {inCompare ? 'In comparison ✓' : 'Add to compare'}
        </button>
        <button type="button" className="btn" onClick={() => onExport('json')} disabled={exportBusy}>
          Download JSON
        </button>
        <button type="button" className="btn" onClick={() => onExport('md')} disabled={exportBusy}>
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
  );
}

export function TrajectorySection({ trajectory }: { trajectory: TrajectoryResult }) {
  return (
    <section
      className="card"
      aria-label="Trajectory and forecast"
      aria-busy={trajectory.pending === true}
      id="trajectory-section"
    >
      <h2>Trajectory</h2>
      {trajectory.pending && (
        <p className="muted small" role="status">
          Measuring commit history trend…
        </p>
      )}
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
            If this continues, about {trajectory.forecastWeekly} commits a week in 3 months. This
            is a linear projection, not a promise.
          </p>
          <p className="muted small">
            Releases per quarter (last 12 months): {trajectory.releaseCadence.quarters.join(', ')}{' '}
            — trend{' '}
            {trajectory.releaseCadence.trend === 'none'
              ? 'none (no releases in 12 months)'
              : trajectory.releaseCadence.trend}
            .
            {trajectory.releaseCadence.truncated
              ? ' Based on the newest 20 releases — older releases in the last 12 months may be missing, so these counts are minimums.'
              : ''}
          </p>
        </>
      ) : trajectory.pending ? null : trajectory.deferred ? (
        <p className="muted small">
          Trajectory deferred to save GitHub budget — refresh later to measure the trend. The trend
          is unknown, not zero.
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
          Commit history trend is unknown — GitHub&apos;s activity stats could not be collected
          {trajectory.statsStatus ? ` (GitHub answered ${trajectory.statsStatus})` : ''}, so no
          trend is claimed.
        </p>
      )}
    </section>
  );
}

export function CategoriesSection({
  report,
  drawerCategoryKey,
  onOpenDrawer,
}: {
  report: RepositoryReport;
  drawerCategoryKey: string | null;
  onOpenDrawer: (category: CategoryScore, trigger: HTMLButtonElement) => void;
}) {
  return (
    <section className="card" aria-label="Category scores" id="categories-section">
      <h2>Categories</h2>
      <ul
        className="category-rows"
        aria-label="Category scores — select a category to see its evidence"
      >
        {report.categories.map((category) => (
          <li key={category.key}>
            <button
              type="button"
              className="cat-row"
              onClick={(event) => onOpenDrawer(category, event.currentTarget)}
              aria-expanded={drawerCategoryKey === category.key}
              aria-label={`${category.label}, score ${category.score === null ? 'not scored' : `${category.score} out of 100`}, ${categoryStatusNote(category)} — view evidence`}
            >
              <span className="cat-label">
                {category.label}
                <span className="cat-status muted"> — {categoryStatusNote(category)}</span>
              </span>
              <span className="lang-bar" aria-hidden="true">
                <span
                  style={{
                    width: `${Math.min(100, Math.max(0, category.score ?? 0))}%`,
                  }}
                />
              </span>
              <span className="cat-score">{category.score === null ? '—' : category.score}</span>
            </button>
          </li>
        ))}
      </ul>
      {report.sampleNotes.length > 0 && (
        <ul className="muted small sample-notes">
          {report.sampleNotes.map((note, i) => (
            <li key={`${i}-${note}`}>{note}</li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function SupplyChainSection({
  supplyChain,
  retrying,
  onRetry,
}: {
  supplyChain: SupplyChainData;
  retrying: boolean;
  onRetry: () => void;
}) {
  return (
    <section
      className="card"
      aria-label="Supply-chain risk"
      aria-busy={supplyChain.pending === true}
      id="supply-chain-section"
    >
      <h2>Supply chain</h2>
      {supplyChain.pending && supplyChain.status === 'unknown' && (
        <p className="muted" role="status">
          Checking dependencies against the vulnerability database…
        </p>
      )}
      {supplyChain.pending && supplyChain.status !== 'unknown' && (
        <p className="muted small" role="status">
          Re-checking dependencies…
        </p>
      )}
      {supplyChain.status === 'no-manifest' && (
        <p className="muted">No supported dependency manifest found in this repository.</p>
      )}
      {supplyChain.status === 'unknown' && supplyChain.deferred && (
        <p className="muted">
          Supply-chain check deferred to save GitHub budget — refresh later to run it. Dependency
          risk is unknown, not zero.
        </p>
      )}
      {supplyChain.status === 'unknown' && !supplyChain.deferred && !supplyChain.pending && (
        <>
          <p className="muted">
            Supply-chain risk could not be checked
            {supplyChain.error ? `: ${supplyChain.error.message}` : '.'}
          </p>
          <div className="actions">
            <button type="button" className="btn" onClick={onRetry} disabled={retrying}>
              {retrying ? 'Checking…' : 'Retry supply-chain check'}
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
                could not be read, so this covers only the manifests that could. The unread part
                is unknown, not clean.
              </p>
            )}
            <p className="muted small">
              {supplyChain.depsScanned} dependencies scanned ·{' '}
              {supplyChain.depsChecked ?? supplyChain.depsScanned} checked ·{' '}
              {supplyChain.vulnerableDeps} vulnerable · {supplyChain.totalVulnerabilities}{' '}
              vulnerabilities ·{' '}
              {supplyChain.abandonedDeps === null
                ? 'abandoned count unknown'
                : `${supplyChain.abandonedDeps} abandoned (${supplyChain.abandonedChecked ?? supplyChain.depsScanned} of ${supplyChain.depsScanned} checked)`}
            </p>
            {supplyChain.manifests.length > 0 && (
              <p className="muted small">
                Manifests: {supplyChain.manifests.map((m) => m.path).join(', ')}
                {supplyChain.hasLockfile
                  ? ` · lockfile present${supplyChain.lockfiles?.length ? ` (${supplyChain.lockfiles.join(', ')})` : ''}`
                  : supplyChain.manifests.some((m) =>
                        ['npm', 'cargo', 'go', 'rubygems'].includes(m.ecosystem),
                      )
                    ? ' · no lockfile (−5 risk score: installed versions are unpinned)'
                    : // requirements.txt has no standard lockfile, so
                      // its absence is not deducted (Batch 10
                      // calibration: arkBrowse Low 100 was correct,
                      // the bare "no lockfile" wording was not).
                      ' · no lockfile (none standard for this ecosystem; no deduction)'}
                {supplyChain.truncated ? ' · dependency list capped at 50' : ''}
              </p>
            )}
            {supplyChain.vulnerabilities.length > 0 && (
              <ul className="vuln-list">
                {supplyChain.vulnerabilities.map((vuln, i) => (
                  <li
                    key={`${vuln.ecosystem}:${vuln.packageName}:${vuln.id}:${i}`}
                    className="vuln-item"
                  >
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
                        Checked at the range minimum ({vuln.version}); the installed version may be
                        newer and patched.
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {supplyChain.vulnerabilities.length === 0 && (
              <p className="muted small">
                No known vulnerabilities in the dependencies checked. Range specifications are
                checked at their minimum — the installed version may be newer.
              </p>
            )}
            <p className="muted small">
              Sources: OSV vulnerability database + deps.dev + repository root listing
              {supplyChain.modelVersion ? ` · risk model ${supplyChain.modelVersion}` : ''} ·
              observed{' '}
              {formatDateTimeFull(supplyChain.fetchedAt)}
            </p>
          </>
        )}
    </section>
  );
}

export function ActivitySection({
  activity,
  generatedAt,
}: {
  activity: ActivityData;
  generatedAt: string | null;
}) {
  const generatedMs = generatedAt ? new Date(generatedAt).getTime() : NaN;
  return (
    <section className="card" aria-label="Commit activity">
      <h2>Commit activity</h2>
      {activity.commits === null ? (
        <p className="muted small">Commit activity could not be collected.</p>
      ) : (
        <>
          <Suspense fallback={<div className="skeleton skeleton-chart" aria-hidden="true" />}>
            <ActivityChart
              activity={activity}
              nowMs={Number.isFinite(generatedMs) ? generatedMs : Date.now()}
            />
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
  );
}

export function ObservationsSection({ report }: { report: RepositoryReport }) {
  const groups = [
    { key: 'good', heading: 'Good signs', mark: '✓ ', items: report.observations.good },
    { key: 'caution', heading: 'Possible concerns', mark: '! ', items: report.observations.caution },
    { key: 'unknown', heading: 'Could not be concluded', mark: '? ', items: report.observations.unknown },
  ].filter((g) => g.items.length > 0);
  if (groups.length === 0) return null;
  return (
    <section className="card" aria-label="Observations">
      <h2>What the evidence shows</h2>
      {groups.map((group) => (
        <div key={group.key}>
          <h3 className={`obs-heading ${group.key}`}>
            <span aria-hidden="true">{group.mark}</span>
            {group.heading}
          </h3>
          <ul className="obs">
            {group.items.map((item, i) => (
              <li key={`${i}-${item}`}>{item}</li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}

export function OverviewSection({ overview }: { overview: OverviewResult }) {
  const facts = overview.facts;
  return (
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
        Created {formatDate(facts.createdAt)} · Updated {formatDate(facts.updatedAt)} · Last push{' '}
        {formatDate(facts.pushedAt)}
      </p>
    </section>
  );
}

export function LanguagesSection({ overview }: { overview: OverviewResult }) {
  return (
    <section className="card" aria-label="Languages">
      <h2>Languages</h2>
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
  );
}

export function EvidenceSection({
  overview,
  report,
  timings,
  resetLabel,
}: {
  overview: OverviewResult;
  report: RepositoryReport | null;
  timings: AnalysisStageTimings | null;
  resetLabel: string | null;
}) {
  const facts = overview.facts;
  const timingParts = timings
    ? (
        [
          ['cache', timings.cacheMs],
          ['overview', timings.overviewMs],
          ['core', timings.coreMs],
          ['trajectory', timings.trajectoryMs],
          ['supply chain', timings.supplyChainMs],
          ['total', timings.totalMs],
        ] as const
      )
        .filter(([, ms]) => ms !== null)
        .map(([label, ms]) => `${label} ${Math.round(ms as number)} ms`)
    : [];
  return (
    <section className="card" aria-label="Evidence and rate limit" id="evidence-section">
      <h2>Evidence</h2>
      <p className="muted small">
        Fetched {formatDateTimeFull(facts.fetchedAt)} from api.github.com · Score model{' '}
        {report?.scoreModelVersion ?? 'unknown'}
      </p>
      {timingParts.length > 0 && (
        <p className="muted small">Stage timings: {timingParts.join(' · ')}</p>
      )}
      <ul className="evidence">
        {overview.evidence.map((item, i) => (
          <li key={`${item.key}-${i}`}>
            <strong>{item.key}:</strong> {formatEvidenceValue(item.value)}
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
          {resetLabel ? ` · resets in ${resetLabel}` : ''}
        </p>
      )}
    </section>
  );
}

export function CompareSection({
  view,
  exportBusy,
  onExport,
  onClose,
}: {
  view:
    | { status: 'loading' }
    | { status: 'ready'; entries: CompareEntry[] }
    | { status: 'error'; message: string };
  exportBusy: boolean;
  onExport: () => void;
  onClose: () => void;
}) {
  return (
    <section className="card compare-card" aria-label="Repository comparison">
      <h2>Compare</h2>
      {view.status === 'loading' && <p className="muted">Loading the selected repositories…</p>}
      {view.status === 'error' && (
        <p className="error-title" role="alert">
          {view.message}
        </p>
      )}
      {view.status === 'ready' && (
        <>
          <div className="compare-table-wrap">
            <table className="compare-table">
              <thead>
                <tr>
                  <th scope="col">Metric</th>
                  {view.entries.map((entry, i) => (
                    <th scope="col" key={`${entry.repoId}-${i}`}>
                      {entry.overview.facts.fullName}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {buildCompareRows(view.entries).map((row) => (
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
            Every column uses the same metric definitions. A score is an evidence-based heuristic,
            not proof of quality or safety — check coverage and confidence next to each score.
          </p>
          <div className="actions">
            <button type="button" className="btn" onClick={onExport} disabled={exportBusy}>
              Download comparison (Markdown)
            </button>
            <button type="button" className="btn" onClick={onClose}>
              Back to report
            </button>
          </div>
        </>
      )}
      {view.status !== 'ready' && (
        <button type="button" className="btn" onClick={onClose}>
          Back to report
        </button>
      )}
    </section>
  );
}

export function SavedSection({
  savedRepos,
  compareSelected,
  compareLimitMessage,
  compareLoading,
  onOpen,
  onRemove,
  onToggleCompare,
  onRunCompare,
}: {
  savedRepos: SavedRepoEntry[];
  compareSelected: string[];
  compareLimitMessage: string | null;
  compareLoading: boolean;
  onOpen: (entry: SavedRepoEntry) => void;
  onRemove: (repoId: string) => void;
  onToggleCompare: (repoId: string) => void;
  onRunCompare: () => void;
}) {
  if (savedRepos.length === 0) return null;
  return (
    <section className="card" aria-label="Saved repositories">
      <h2>
        Saved repositories ({savedRepos.length}/{MAX_SAVED_REPOS})
      </h2>
      {savedRepos.length >= MAX_SAVED_REPOS && (
        <p className="muted small" role="status">
          Saved list is full — remove a repository to save another.
        </p>
      )}
      <ul className="saved-list">
        {savedRepos.map((entry, i) => (
          <li key={`${entry.repoId}-${i}`} className="saved-item">
            <button
              type="button"
              className="saved-open"
              onClick={() => onOpen(entry)}
              title={`Open ${entry.owner}/${entry.repo} in the panel`}
            >
              {entry.owner}/{entry.repo}
            </button>
            <span className="saved-score">
              {formatSavedScore(entry.overallScore, entry.grade)} · {formatDate(entry.savedAt)}
            </span>
            <label className="compare-check">
              <input
                type="checkbox"
                checked={compareSelected.includes(entry.repoId)}
                onChange={() => onToggleCompare(entry.repoId)}
                aria-label={`Select ${entry.owner}/${entry.repo} for comparison`}
              />
              Compare
            </label>
            <button
              type="button"
              className="btn small-btn"
              onClick={() => onRemove(entry.repoId)}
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
        onClick={onRunCompare}
        disabled={compareSelected.length < 2 || compareLoading}
      >
        Compare ({compareSelected.length} selected)
      </button>
    </section>
  );
}
