// Result assembly: report/overview shapes and the pure
// functions that build them from fetched parts. No fetching,
// no cache, no budget decisions live here.
import { buildReport } from '../analysis/scoring';
import type { TrajectoryResult } from '../analysis/trajectory';
import { buildVerdict, type Verdict } from '../analysis/verdict';
import { daysSince, daysSinceLatestRelease, median } from '../analysis/metrics';
import type { ActivityData, ActivityEndpoint, ActivitySampleMap } from '../domain/activity';
import type { AnalysisStageTimings, RepositoryReport } from '../domain/report';
import {
  formatLanguagePercent,
  type EvidenceItem,
  type LanguageBreakdown,
  type OverviewResult,
  type ProviderErrorData,
  type RateLimitInfo,
  type RepoRef,
  type RepositoryFacts,
} from '../domain/repository';
import { getProviderForRef } from '../providers/registry';
import { unknownSupplyChain } from '../supply-chain/service';
import type { SupplyChainData } from '../supply-chain/types';
import type { BudgetState } from './budget';

export interface ReportResult {
  overview: OverviewResult;
  report: RepositoryReport;
  /** The bounded activity samples the report was scored from.
   *  Build 4 passes this through to the UI for the activity chart
   *  (weekly commits) — the UI never re-fetches it. */
  activity: ActivityData;
  /** Per-endpoint activity failures, for the UI's "what's missing" notes. */
  activityErrors: Partial<Record<ActivityEndpoint, ProviderErrorData>>;
  /** 0.3.0 — trajectory & forecast, computed from the 52-week
   *  commit activity (pure; the health score is untouched). */
  trajectory: TrajectoryResult;
  /** 0.3.0 — supply-chain risk signals. Feeds the verdict only;
   *  it never changes the 0–100 health score. */
  supplyChain: SupplyChainData;
  /** 0.3.0 — adoption signal ("Use it" / "Use with caution" /
   *  "Stay away" / "Not enough data"), a deterministic function
   *  of the report + trajectory + supply chain. */
  verdict: Verdict;
  /** Measured stage timings (Batch 9 diagnostics). */
  timings: AnalysisStageTimings;
}

/** Build one renderable stage result: score + verdict from the
 *  current activity/trajectory/supply-chain state. */
export function makeReportResult(args: {
  overview: OverviewResult;
  activity: ActivityData;
  trajectory: TrajectoryResult;
  supplyChain: SupplyChainData;
  budget: BudgetState;
  timings: AnalysisStageTimings;
  startedAt: number;
  nowMs: number;
}): ReportResult {
  const { overview, activity, trajectory, supplyChain, budget, timings, startedAt, nowMs } = args;
  const scored = buildReport(overview.facts, activity, {
    nowMs,
    evidence: overview.evidence,
    stale: overview.stale,
  });
  return {
    overview: { ...overview, rateLimit: budget.rateLimit },
    report: scored,
    activity,
    activityErrors: activity.errors,
    trajectory,
    supplyChain,
    verdict: buildVerdict(
      verdictInput(overview.facts, activity, scored, supplyChain, trajectory, nowMs),
    ),
    timings: { ...timings, totalMs: Date.now() - startedAt },
  };
}

export function buildOverviewResult(
  ref: RepoRef,
  facts: RepositoryFacts,
  languages: LanguageBreakdown | null,
  opts: {
    fromCache: boolean;
    stale: boolean;
    languagesError: ProviderErrorData | null;
    liveError: ProviderErrorData | null;
    rateLimit: RateLimitInfo | null;
  },
): OverviewResult {
  const evidence: EvidenceItem[] = getProviderForRef(ref).evidenceFor(facts);
  if (languages) {
    evidence.push({
      key: 'languages',
      value:
        languages.entries.map((e) => `${e.name} ${formatLanguagePercent(e)}`).join(', ') ||
        'none reported',
      source: 'GET /repos/{owner}/{repo}/languages',
      observedAt: languages.fetchedAt,
      limitation:
        'Byte counts from GitHub; shares are allocated in tenths by largest remainder so they sum to exactly 100.0%.',
    });
  }
  return {
    // The overview identity is canonical (from the API facts),
    // even when the panel was opened via an old/case-variant URL.
    ref: { ...ref, owner: facts.owner, repo: facts.name },
    facts,
    languages,
    languagesError: opts.languagesError,
    liveError: opts.liveError,
    evidence,
    rateLimit: opts.rateLimit,
    fromCache: opts.fromCache,
    stale: opts.stale,
    fetchedAt: facts.fetchedAt,
  };
}

/** One endpoint's outcome, keyed by endpoint (Batch 9 — the
 *  positional index casts are gone). */
export interface ActivityPart<K extends ActivityEndpoint = ActivityEndpoint> {
  endpoint: K;
  data: ActivitySampleMap[K];
  truncated: boolean;
  error: ProviderErrorData | null;
  rateLimit: RateLimitInfo | null;
  diagnostics?: { status: number | null; attempts: number };
}

export type ActivityPartMap = { [K in ActivityEndpoint]: ActivityPart<K> };

/** Typed setter for the keyed part map (R1). Assigning through a
 *  union-typed endpoint otherwise needs an `as never` cast at
 *  every call site; the correlation between endpoint and part
 *  type is asserted once, here. */
export function setActivityPart<K extends ActivityEndpoint>(
  parts: ActivityPartMap,
  endpoint: K,
  part: ActivityPart<K>,
): void {
  // The one audited assertion: TS cannot prove the correlated
  // assignment through a generic key, so it is stated here once
  // instead of `as never` at every call site.
  (parts as Record<ActivityEndpoint, ActivityPart>)[endpoint] = part;
}

export const CORE_ENDPOINTS: ActivityEndpoint[] = [
  'contributors',
  'commits',
  'releases',
  'issues',
  'pulls',
  'communityProfile',
  'ci',
];

export const ENDPOINT_LABELS: Record<ActivityEndpoint, string> = {
  contributors: 'Contributors',
  commits: 'Commits',
  releases: 'Releases',
  issues: 'Issues',
  pulls: 'Pull requests',
  communityProfile: 'Community profile',
  ci: 'CI presence',
  commitActivity: 'Trajectory',
};

export function sampleOf<K extends ActivityEndpoint>(
  activity: ActivityData,
  endpoint: K,
): ActivitySampleMap[K] {
  switch (endpoint) {
    case 'ci':
      return activity.ciWorkflowsPresent as ActivitySampleMap[K];
    default:
      return activity[endpoint as Exclude<K, 'ci'>] as ActivitySampleMap[K];
  }
}


/** Merge endpoint parts into ActivityData with per-endpoint
 *  cached fallback: a failed endpoint keeps its cached sample
 *  (labelled by the cached fetchedAt) instead of going null. */
export function assembleActivity(
  parts: ActivityPartMap,
  cachedActivity: ActivityData | null,
): ActivityData {
  const pick = <K extends ActivityEndpoint>(endpoint: K): ActivitySampleMap[K] => {
    const part = parts[endpoint];
    if (part.error !== null && cachedActivity) {
      const cachedValue = sampleOf(cachedActivity, endpoint);
      if (cachedValue !== null) return cachedValue;
    }
    return part.data;
  };
  const errors: ActivityData['errors'] = {};
  for (const endpoint of Object.keys(parts) as ActivityEndpoint[]) {
    const error = parts[endpoint].error;
    if (error) errors[endpoint] = error;
  }
  const usedCachedSample =
    cachedActivity !== null &&
    (Object.keys(parts) as ActivityEndpoint[]).some(
      (endpoint) =>
        parts[endpoint].error !== null && sampleOf(cachedActivity, endpoint) !== null,
    );
  const truncatedOf = (endpoint: 'contributors' | 'commits' | 'releases' | 'issues' | 'pulls') =>
    parts[endpoint].error
      ? (cachedActivity?.truncated[endpoint] ?? false)
      : parts[endpoint].truncated;
  return {
    contributors: pick('contributors'),
    commits: pick('commits'),
    releases: pick('releases'),
    issues: pick('issues'),
    pulls: pick('pulls'),
    communityProfile: pick('communityProfile'),
    ciWorkflowsPresent: pick('ci'),
    commitActivity: pick('commitActivity'),
    truncated: {
      contributors: truncatedOf('contributors'),
      commits: truncatedOf('commits'),
      releases: truncatedOf('releases'),
      issues: truncatedOf('issues'),
      pulls: truncatedOf('pulls'),
    },
    errors,
    fetchedAt:
      usedCachedSample && cachedActivity ? cachedActivity.fetchedAt : new Date().toISOString(),
  };
}

/** Supply-chain placeholder while the live check runs: unknown
 *  + pending, never clean, verdict withholds "Use it". */
export function pendingSupplyChain(nowMs: number): SupplyChainData {
  return {
    ...unknownSupplyChain(new Date(nowMs).toISOString(), null),
    pending: true,
  };
}

/** Assemble the verdict's inputs from the scored report and the
 *  0.3.0 trust layers. Pure given its inputs — the only clock
 *  read is the nowMs the caller passes in. */
export function verdictInput(
  facts: RepositoryFacts,
  activity: ActivityData,
  report: RepositoryReport,
  supplyChain: SupplyChainData,
  trajectory: TrajectoryResult,
  nowMs: number,
): Parameters<typeof buildVerdict>[0] {
  const issues = (activity.issues ?? []).filter((i) => !i.isPullRequest && i.state === 'open');
  const openAges = issues
    .map((i) => daysSince(i.createdAt, nowMs))
    .filter((d): d is number => d !== null);
  const medianOpenIssueAgeDays = median(openAges);
  const releasesKnown = activity.releases !== null;
  const hasEverReleased = releasesKnown && (activity.releases?.length ?? 0) > 0;
  return {
    overallScore: report.overallScore,
    overallScoreRaw: report.overallScoreRaw,
    grade: report.grade,
    coverage: report.coverage,
    coverageRaw: report.coverageRaw,
    confidence: report.confidence,
    provisional: report.provisional,
    archived: facts.archived,
    daysSincePush: daysSince(facts.pushedAt, nowMs),
    daysSinceLatestRelease: daysSinceLatestRelease(activity.releases ?? [], nowMs),
    hasEverReleased,
    releasesKnown,
    medianOpenIssueAgeDays,
    trajectory: trajectory.classification,
    trajectoryDeferred: trajectory.deferred ?? false,
    supplyChain: {
      status: supplyChain.status,
      deferred: supplyChain.deferred ?? false,
      riskLabel: supplyChain.riskLabel,
      // Batch 7: only a confirmed exact-pin runtime finding is a
      // hard warning. Missing confirmation (pre-Batch-7 cache)
      // counts as possible, never confirmed.
      criticalCount: supplyChain.vulnerabilities.filter(
        (v) => v.severity === 'critical' && v.confirmation === 'confirmed' && !v.dev,
      ).length,
      highCount: supplyChain.vulnerabilities.filter(
        (v) => v.severity === 'high' && v.confirmation === 'confirmed' && !v.dev,
      ).length,
      possibleCriticalCount: supplyChain.vulnerabilities.filter(
        (v) => v.severity === 'critical' && v.confirmation !== 'confirmed' && !v.dev,
      ).length,
      possibleHighCount: supplyChain.vulnerabilities.filter(
        (v) => v.severity === 'high' && v.confirmation !== 'confirmed' && !v.dev,
      ).length,
      devCriticalCount: supplyChain.vulnerabilities.filter(
        (v) => v.severity === 'critical' && v.dev && v.confirmation === 'confirmed',
      ).length,
      devHighCount: supplyChain.vulnerabilities.filter(
        (v) => v.severity === 'high' && v.dev && v.confirmation === 'confirmed',
      ).length,
      devPossibleCriticalCount: supplyChain.vulnerabilities.filter(
        (v) => v.severity === 'critical' && v.dev && v.confirmation !== 'confirmed',
      ).length,
      devPossibleHighCount: supplyChain.vulnerabilities.filter(
        (v) => v.severity === 'high' && v.dev && v.confirmation !== 'confirmed',
      ).length,
      totalVulnerabilities: supplyChain.totalVulnerabilities,
      depsScanned: supplyChain.depsScanned,
      depsChecked: supplyChain.depsChecked,
    },
    unknownCategories: report.categories
      .filter((c) => c.status === 'unknown')
      .map((c) => c.label),
  };
}


function activitySamples(activity: ActivityData): unknown[] {
  return [
    activity.contributors,
    activity.commits,
    activity.releases,
    activity.issues,
    activity.pulls,
    activity.communityProfile,
    activity.ciWorkflowsPresent,
    activity.commitActivity,
  ];
}

export function activitySampleCount(activity: ActivityData): number {
  return activitySamples(activity).filter((sample) => sample !== null).length;
}
