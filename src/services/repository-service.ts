// Repository service — spec §9.4 data flow, steps 3–7.
// The side panel never fetches GitHub directly; it asks this service
// (via the background worker, which owns the service instance).
//   1. Check the local cache; fetch only what is stale or missing.
//   2. Fetch repository metadata + languages in parallel.
//   3. One failed endpoint must NOT prevent the other from rendering
//      (spec §7.1): a languages failure returns the repo with
//      languages=null and a recorded error, never a blank panel.
//   4. A repository failure is fatal for this overview — but if a
//      stale cached copy exists, return it labelled stale instead
//      of failing outright, and surface the live error alongside it.
//   5. Every value returned carries evidence (source, observedAt,
//      limitation) — the scoring engine and the UI consume evidence,
//      never bare numbers.

import { mergeLatestRateLimit } from '../api/rate-limit';
import { analyzeTrajectory, type TrajectoryResult } from '../analysis/trajectory';
import type { AnalysisStage } from '../domain/report';
import type { OverviewResult, RepoRef } from '../domain/repository';
import { cacheKeyForRepo, type CacheStore } from '../storage/cache';
import type { SupplyChainData } from '../supply-chain/types';
import { deferredPart, fetchCommitActivityPart, fetchCoreActivity } from './activity-fetch';
import {
  TRAJECTORY_MIN_REMAINING,
  SUPPLY_CHAIN_MIN_REMAINING,
  type BudgetState,
} from './budget';
import { buildCachedResult, getCachedReportSummary } from './cached-result';
import { fetchOverview, type GetOverviewOptions } from './overview';
import {
  CORE_ENDPOINTS,
  assembleActivity,
  makeReportResult,
  pendingSupplyChain,
  type ReportResult,
} from './result-assembly';
import { createStageEmitter, emptyStageTimings } from './stage-emitter';
import { fetchSupplyChain } from './supply-chain-stage';

export { ACTIVITY_CONCURRENCY, SUPPLY_CHAIN_MIN_REMAINING, TRAJECTORY_MIN_REMAINING } from './budget';
export type { GetOverviewOptions } from './overview';
export {
  assembleActivity,
  pendingSupplyChain,
  setActivityPart,
  verdictInput,
  type ActivityPart,
  type ActivityPartMap,
  type ReportResult,
} from './result-assembly';
export { toErrorData } from '../domain/repository';

export interface GetReportOptions extends GetOverviewOptions {
  /** Epoch ms the report is scored "as of". Defaults to Date.now().
   *  Tests pass a fixed time so reports are deterministic. */
  nowMs?: number;
  /** Batch 9 progressive rendering: called with a renderable
   *  result as each stage lands (cached -> core -> trajectory /
   *  supplyChain -> complete). Core carries the score with the
   *  secondary sections pending; the verdict is recomputed at
   *  every stage and never claims "Use it" while a section is
   *  pending. A throwing callback never fails the analysis. */
  onStage?: (stage: AnalysisStage, result: ReportResult) => void;
}

export class RepositoryService {
  private readonly cache: CacheStore;

  constructor(cache: CacheStore) {
    this.cache = cache;
  }

  /** Whether any cached copy of this repo exists (fresh or
   *  stale). The error card uses it to offer "Show cached
   *  report" only when that promise is actually true. */
  async hasCachedReport(ref: RepoRef): Promise<boolean> {
    const key = cacheKeyForRepo(ref.platform, ref.owner, ref.repo);
    return (await this.cache.get(key)) !== null;
  }

  async getOverview(ref: RepoRef, options: GetOverviewOptions = {}): Promise<OverviewResult> {
    return fetchOverview(this.cache, ref, options);
  }

  /**
   * Full analysis: the Build 2 overview plus the Build 3 scored
   * report, plus the 0.3.0 trust layers (trajectory + supply
   * chain + verdict). Activity endpoints are fetched in parallel;
   * each one is independent — a failure yields null signals for
   * the signals it feeds (coverage drops, the report never goes
   * blank). A repo failure still throws unless getOverview
   * returned stale cached facts, in which case the report is
   * built on them and labelled stale. The scoring itself is pure
   * (buildReport takes nowMs). The trust layers are pure too —
   * and they NEVER change the 0–100 health score: supply chain
   * and trajectory feed the verdict only.
   *
   * Per-analysis request budget (fresh, no cache; Batch 3
   * measured): GitHub repo 1 + languages 1 (parallel) + core
   * activity 7 + commit_activity 1 + root listing 1 + manifest
   * contents ≤ 5 = at most 16, typical 11 (one manifest).
   * Budget-aware scheduling (see thresholds above) defers the
   * secondary stages when the reported remaining budget is low,
   * and fires nothing secondary when the window is exhausted.
   * OSV: 1 batch + ≤20 detail fetches. deps.dev: ≤10 lookups.
   * Activity + supply chain are cached 45 min and the overview
   * 12/45 min, so a cached reopen costs 0 requests; the popup
   * is cache-only and always costs 0.
   */
  async getReport(ref: RepoRef, options: GetReportOptions = {}): Promise<ReportResult> {
    const startedAt = Date.now();
    const timings = emptyStageTimings();
    const emit = createStageEmitter(options.onStage);

    // Cache-first paint (Batch 9): if a previous analysis is
    // cached, emit it immediately so the panel shows a score in
    // milliseconds while fresh data loads behind it. Zero
    // network; the live stages below replace it as they land.
    let cachedHasStats = false;
    if (options.onStage) {
      const cacheStarted = Date.now();
      const cached = await buildCachedResult(this.cache, ref, options.nowMs ?? Date.now(), timings);
      timings.cacheMs = Date.now() - cacheStarted;
      cachedHasStats = cached?.activity.commitActivity != null;
      if (cached) emit('cached', cached);
    }

    const overviewStarted = Date.now();
    const overview = await this.getOverview(ref, options);
    timings.overviewMs = Date.now() - overviewStarted;
    const nowMs = options.nowMs ?? Date.now();

    // Budget-aware scheduling (Batch 3): core activity first,
    // then the secondary stages. When the overview already hit
    // the rate limit or reports an exhausted window, no live
    // secondary/core fetch is fired at all.
    const budget: BudgetState = {
      remaining: overview.rateLimit?.remaining ?? null,
      limited:
        overview.liveError?.code === 'RATE_LIMITED' ||
        (overview.rateLimit?.remaining !== null &&
          overview.rateLimit?.remaining !== undefined &&
          overview.rateLimit.remaining <= 0),
      rateLimit: overview.rateLimit,
    };
    const canonicalRef: RepoRef = {
      ...ref,
      owner: overview.facts.owner,
      repo: overview.facts.name,
    };

    const makeResult = (
      trajectory: TrajectoryResult,
      supplyChain: SupplyChainData,
    ): ReportResult =>
      makeReportResult({ overview, activity, trajectory, supplyChain, budget, timings, startedAt, nowMs });

    // --- Early secondary launch (Batch 11): when the reported
    // budget provably covers core (7) plus a secondary stage's
    // reserve, start that stage concurrently WITH core instead
    // of after it — total time drops by a whole stage latency.
    // Gates are the Batch 3 thresholds applied to the post-core
    // remaining (remaining - 7): trajectory needs >= 3 after
    // core (launch at >= 10), supply chain >= 8 (launch at
    // >= 15). Unknown remaining never early-launches: we do not
    // guess a budget GitHub did not report. Stage events still
    // emit after core, in order.
    // Snapshot budget: an early secondary failure (e.g. stats
    // rate-limited) must never mark the shared budget limited
    // before core launches and defer the whole core stage.
    const earlyTrajectoryBudget: BudgetState | null =
      !budget.limited &&
      budget.remaining !== null &&
      budget.remaining >= CORE_ENDPOINTS.length + TRAJECTORY_MIN_REMAINING &&
      (options.forceRefresh || !cachedHasStats)
        ? { ...budget }
        : null;
    const earlyTrajectory = earlyTrajectoryBudget
      ? fetchCommitActivityPart(canonicalRef, earlyTrajectoryBudget)
      : null;
    const earlySupplyBudget: BudgetState | null =
      !budget.limited &&
      budget.remaining !== null &&
      budget.remaining >= CORE_ENDPOINTS.length + SUPPLY_CHAIN_MIN_REMAINING
        ? { ...budget, remaining: budget.remaining - CORE_ENDPOINTS.length }
        : null;
    // If core throws (a bug, not an API failure), the early
    // promises must not surface as unhandled rejections.
    earlyTrajectory?.catch(() => undefined);
    const earlySupplyStarted = Date.now();
    const earlySupply = earlySupplyBudget
      ? fetchSupplyChain(this.cache, canonicalRef, options, nowMs, earlySupplyBudget)
      : null;
    earlySupply?.catch(() => undefined);
    const earlyTrajectoryStarted = Date.now();

    // --- Core stage: overview + 7 activity endpoints. This is
    // the first renderable score; trajectory and supply chain
    // are pending placeholders (unknown, never clean), so the
    // core verdict can be caution/stay-away but never "Use it".
    const coreStarted = Date.now();
    const core = await fetchCoreActivity(this.cache, canonicalRef, options, budget);
    timings.coreMs = Date.now() - coreStarted;
    let activity = core.activity;
    let trajectory: TrajectoryResult = {
      ...analyzeTrajectory(activity.commitActivity, activity.releases, nowMs, {
        releasesTruncated: activity.truncated.releases,
      }),
      pending: true,
    };
    let supplyChain: SupplyChainData = core.cachedSupplyChain
      ? { ...core.cachedSupplyChain, pending: true }
      : pendingSupplyChain(nowMs);
    emit('core', makeResult(trajectory, supplyChain));

    // --- Secondary stages, concurrent (Batch 9): trajectory
    // (stats retries included) no longer blocks supply chain or
    // vice versa, and neither blocks the core score above.
    // Budget gates are decided once, from the post-core
    // remaining, reserving for both: trajectory needs
    // TRAJECTORY_MIN_REMAINING, supply chain
    // SUPPLY_CHAIN_MIN_REMAINING (Batch 3 thresholds unchanged).
    const trajectoryAllowed =
      !budget.limited &&
      (budget.remaining === null || budget.remaining >= TRAJECTORY_MIN_REMAINING);
    const supplyAllowed =
      !budget.limited &&
      (budget.remaining === null || budget.remaining >= SUPPLY_CHAIN_MIN_REMAINING);

    const trajectoryTask = (async (): Promise<void> => {
      const stageStarted = earlyTrajectory ? earlyTrajectoryStarted : Date.now();
      const part =
        core.freshCache && core.cachedActivity?.commitActivity !== null && core.cachedActivity && !earlyTrajectory
          ? core.parts.commitActivity
          : earlyTrajectory
            ? await earlyTrajectory
            : trajectoryAllowed
              ? await fetchCommitActivityPart(canonicalRef, budget)
              : deferredPart('commitActivity', 'Trajectory', budget);
      if (earlyTrajectoryBudget) {
        budget.rateLimit = mergeLatestRateLimit(budget.rateLimit, earlyTrajectoryBudget.rateLimit);
        budget.remaining = budget.rateLimit?.remaining ?? budget.remaining;
        if (budget.remaining !== null && budget.remaining <= 0) budget.limited = true;
      }
      activity = assembleActivity(
        { ...core.parts, commitActivity: part },
        core.cachedActivity,
      );
      trajectory = analyzeTrajectory(activity.commitActivity, activity.releases, nowMs, {
        releasesTruncated: activity.truncated.releases,
      });
      if (!trajectoryAllowed && activity.commitActivity === null) {
        trajectory.deferred = true;
      }
      if (part.diagnostics) {
        trajectory.statsStatus = part.diagnostics.status;
        trajectory.statsAttempts = part.diagnostics.attempts;
      }
      timings.trajectoryMs = Date.now() - stageStarted;
      // Cache the merged activity when the CORE endpoints all
      // succeeded. A null commit-activity sample (202 still
      // computing) is cached with the core data, but the
      // trajectory stage re-fetches stats whenever the cached
      // sample is null — previously the null was served as
      // fresh for 45 minutes and never retried (owner:
      // trajectory unknown on 3/3 repos, Batch 9).
      const complete = CORE_ENDPOINTS.every(
        (endpoint) => core.parts[endpoint].error === null,
      );
      if (complete) {
        await this.cache.set(core.activityKey, {
          value: activity,
          fetchedAt: activity.fetchedAt,
          etag: null,
        });
      }
      emit('trajectory', makeResult(trajectory, supplyChain));
    })();

    const supplyTask = (async (): Promise<void> => {
      const stageStarted = earlySupply ? earlySupplyStarted : Date.now();
      // getSupplyChain re-checks the budget gate itself; pass a
      // snapshot so the concurrent trajectory spend cannot
      // retroactively defer a stage already admitted. Its own
      // manifest fetches still stop at an exhausted window.
      const supplyBudget: BudgetState = earlySupplyBudget ?? { ...budget };
      supplyChain = earlySupply
        ? await earlySupply
        : supplyAllowed || core.cachedSupplyChain
          ? await fetchSupplyChain(this.cache, canonicalRef, options, nowMs, supplyBudget)
          : await fetchSupplyChain(this.cache, canonicalRef, options, nowMs, budget);
      budget.rateLimit = mergeLatestRateLimit(budget.rateLimit, supplyBudget.rateLimit);
      budget.remaining = budget.rateLimit?.remaining ?? budget.remaining;
      if (budget.remaining !== null && budget.remaining <= 0) budget.limited = true;
      timings.supplyChainMs = Date.now() - stageStarted;
      emit('supplyChain', makeResult(trajectory, supplyChain));
    })();

    await Promise.all([trajectoryTask, supplyTask]);
    timings.totalMs = Date.now() - startedAt;
    const final = makeResult(trajectory, supplyChain);
    emit('complete', final);
    return final;
  }

  async getCachedReportSummary(ref: RepoRef, nowMs: number = Date.now()) {
    return getCachedReportSummary(this.cache, ref, nowMs);
  }

  /** Supply-chain retry entry point for the background worker;
   *  see fetchSupplyChain for the budget/cache policy. */
  async getSupplyChain(
    ref: RepoRef,
    options: GetOverviewOptions & { budgetOverride?: boolean },
    nowMs: number,
    budget?: BudgetState,
  ): Promise<SupplyChainData> {
    return fetchSupplyChain(this.cache, ref, options, nowMs, budget);
  }
}
