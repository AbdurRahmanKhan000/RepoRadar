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
import { buildReport } from '../analysis/scoring';
import { analyzeTrajectory, type TrajectoryResult } from '../analysis/trajectory';
import { buildVerdict, type Verdict } from '../analysis/verdict';
import { daysSince, daysSinceLatestRelease, median } from '../analysis/metrics';
import {
  emptyActivityData,
  type ActivityData,
  type ActivityEndpoint,
  type ActivitySampleMap,
} from '../domain/activity';
import { normalizeActivityData } from '../domain/activity';
import type { AnalysisStage, AnalysisStageTimings, RepositoryReport } from '../domain/report';
import {
  ProviderError,
  formatLanguagePercent,
  normalizeCachedFacts,
  normalizeCachedLanguages,
  toErrorData,
  type EvidenceItem,
  type LanguageBreakdown,
  type OverviewResult,
  type ProviderErrorData,
  type RateLimitInfo,
  type RepoRef,
  type RepositoryFacts,
} from '../domain/repository';
import { getProviderForRef } from '../providers/registry';
import { NotModifiedError, type ProviderFetchResult } from '../providers/types';
import {
  ACTIVITY_TTL_MS,
  CORE_TTL_MS,
  LANGUAGES_TTL_MS,
  SUPPLY_CHAIN_TTL_MS,
  cacheKeyForActivity,
  cacheKeyForLanguages,
  cacheKeyForRepo,
  cacheKeyForSupplyChain,
  type CacheStore,
} from '../storage/cache';
import { SupplyChainService, deferredSupplyChain, unknownSupplyChain } from '../supply-chain/service';
import type { SupplyChainData } from '../supply-chain/types';

/** Batch 3 — request-economy thresholds. The unauthenticated
 *  GitHub budget is 60 requests/hour; a fresh analysis costs at
 *  most 16, so scheduling matters more than speed:
 *   - core activity (7 endpoints) runs in ONE wave
 *     (ACTIVITY_CONCURRENCY = 7, Batch 11): seven small GETs
 *     once per user action is well inside GitHub's secondary
 *     limits (which target sustained/high-concurrency abuse),
 *     and the launch cap is budget-aware — when the reported
 *     remaining budget is smaller than the wave, only that many
 *     endpoints launch and the rest defer honestly. The old
 *     cap of 4 forced two sequential waves and roughly doubled
 *     core latency for no budget benefit (same request count);
 *   - trajectory (commit_activity, 1 request, up to 4 with bounded
 *     budget-guarded 202 retries) runs only when at least
 *     TRAJECTORY_MIN_REMAINING requests remain afterwards;
 *   - supply chain (root listing + up to 5 manifests = up to 6
 *     GitHub requests) runs only when at least
 *     SUPPLY_CHAIN_MIN_REMAINING remain, so it can finish and
 *     still leave a small reserve;
 *   - when the window is already exhausted, no secondary (or
 *     core) live fetch is fired at all — cached data or an
 *     honest deferred/unknown state is returned instead.
 *  Deferred is unknown, never zero, and coverage/verdict treat
 *  it that way. Unknown remaining (no headers) never defers:
 *  we do not guess a budget GitHub did not report. */
export const ACTIVITY_CONCURRENCY = 7;
export const TRAJECTORY_MIN_REMAINING = 3;
export const SUPPLY_CHAIN_MIN_REMAINING = 8;

interface BudgetState {
  /** Latest reported remaining requests, null when unreported. */
  remaining: number | null;
  /** The window is known exhausted / a rate-limit failure was
   *  already observed: firing more live requests cannot help. */
  limited: boolean;
  rateLimit: RateLimitInfo | null;
}

function deferredError(label: string, rateLimit: RateLimitInfo | null): ProviderErrorData {
  return {
    code: 'RATE_LIMITED',
    message: `${label} deferred to save GitHub budget — refresh later.`,
    status: null,
    detail: null,
    rateLimit,
  };
}

export interface GetOverviewOptions {
  forceRefresh?: boolean;
  onProgress?: (stage: string) => void;
}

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
    const provider = getProviderForRef(ref);
    const repoKey = cacheKeyForRepo(ref.platform, ref.owner, ref.repo);
    const langKey = cacheKeyForLanguages(ref.platform, ref.owner, ref.repo);

    // Always read the cache first, even on force-refresh: the
    // cached copy is the fallback when the live request fails.
    // Force-refresh only skips the "fresh enough" shortcut below.
    const [rawCachedRepo, rawCachedLang] = (await this.cache.getManyWithTtl([
      { key: repoKey, ttlMs: CORE_TTL_MS },
      { key: langKey, ttlMs: LANGUAGES_TTL_MS },
    ])) as [
      Awaited<ReturnType<CacheStore['getWithTtl']>> & { entry: { value: RepositoryFacts } } | null,
      Awaited<ReturnType<CacheStore['getWithTtl']>> & { entry: { value: LanguageBreakdown } } | null,
    ];
    // Cached values are untrusted (Batch 8): validate/repair
    // counts, dates, canonical identity, watchers provenance and
    // language percentages; an unrepairable entry is no cache.
    const sanitizedFacts = rawCachedRepo ? normalizeCachedFacts(rawCachedRepo.entry.value) : null;
    const cachedRepo =
      rawCachedRepo && sanitizedFacts
        ? { ...rawCachedRepo, entry: { ...rawCachedRepo.entry, value: sanitizedFacts } }
        : null;
    const sanitizedLang = rawCachedLang ? normalizeCachedLanguages(rawCachedLang.entry.value) : null;
    const cachedLang =
      rawCachedLang && sanitizedLang
        ? { ...rawCachedLang, entry: { ...rawCachedLang.entry, value: sanitizedLang } }
        : null;

    const repoFresh = !options.forceRefresh && cachedRepo !== null && !cachedRepo.stale;
    const langFresh = !options.forceRefresh && cachedLang !== null && !cachedLang.stale;

    if (repoFresh && langFresh) {
      return this.buildResult(ref, cachedRepo.entry.value, cachedLang.entry.value, {
        fromCache: true,
        stale: false,
        languagesError: null,
        liveError: null,
        rateLimit: null,
      });
    }

    // Repository + languages fetch in PARALLEL when both are
    // needed (Batch 3): they are independent, and running them
    // sequentially only added latency. Each outcome is handled
    // separately below, so one failure never blanks the other.
    options.onProgress?.('repository');
    type RepoOutcome =
      | { facts: RepositoryFacts; rateLimit: RateLimitInfo | null; error: null }
      | { facts: null; rateLimit: RateLimitInfo | null; error: ProviderError };
    type LangOutcome =
      | { languages: LanguageBreakdown; rateLimit: RateLimitInfo | null; error: null; usedStale: boolean }
      | { languages: LanguageBreakdown | null; rateLimit: RateLimitInfo | null; error: ProviderErrorData; usedStale: boolean };

    const fetchRepo = async (): Promise<RepoOutcome> => {
      if (repoFresh) return { facts: cachedRepo.entry.value, rateLimit: null, error: null };
      try {
        const etag = cachedRepo?.entry.etag ?? undefined;
        const res = await provider.getRepository(ref, { etag });
        await this.cache.set(repoKey, { value: res.data, fetchedAt: res.fetchedAt, etag: res.etag });
        return { facts: res.data, rateLimit: res.rateLimit, error: null };
      } catch (error) {
        if (error instanceof NotModifiedError && cachedRepo) {
          // 304: the cached body is still current, and the
          // revalidation itself is fresh evidence — update
          // fetchedAt/ETag so the next open does not revalidate
          // again, and do not label the result stale.
          const facts = { ...cachedRepo.entry.value, fetchedAt: error.fetchedAt };
          await this.cache.set(repoKey, {
            value: facts,
            fetchedAt: error.fetchedAt,
            etag: error.etag ?? cachedRepo.entry.etag,
          });
          return { facts, rateLimit: error.rateLimit, error: null };
        }
        if (error instanceof ProviderError) {
          return { facts: null, rateLimit: error.rateLimit, error };
        }
        throw error;
      }
    };

    const fetchLanguages = async (): Promise<LangOutcome> => {
      if (langFresh) {
        return { languages: cachedLang.entry.value, rateLimit: null, error: null, usedStale: false };
      }
      try {
        const etag = cachedLang?.entry.etag ?? undefined;
        const res = await provider.getLanguages(ref, { etag });
        await this.cache.set(langKey, { value: res.data, fetchedAt: res.fetchedAt, etag: res.etag });
        return { languages: res.data, rateLimit: res.rateLimit, error: null, usedStale: false };
      } catch (error) {
        if (error instanceof NotModifiedError && cachedLang) {
          // 304: same freshness refresh as the repository entry.
          const languages = { ...cachedLang.entry.value, fetchedAt: error.fetchedAt };
          await this.cache.set(langKey, {
            value: languages,
            fetchedAt: error.fetchedAt,
            etag: error.etag ?? cachedLang.entry.etag,
          });
          return { languages, rateLimit: error.rateLimit, error: null, usedStale: false };
        }
        if (error instanceof ProviderError) {
          // Keep any stale cached languages as a labelled fallback.
          return {
            languages: cachedLang?.entry.value ?? null,
            rateLimit: error.rateLimit,
            error: toErrorData(error),
            usedStale: cachedLang?.stale ?? false,
          };
        }
        throw error;
      }
    };

    const [repoOutcome, langOutcome] = await Promise.all([fetchRepo(), fetchLanguages()]);
    const rateLimit = mergeLatestRateLimit(repoOutcome.rateLimit, langOutcome.rateLimit);

    if (repoOutcome.facts === null) {
      // No live facts. With a stale cached copy, return it labelled
      // stale with the live error attached — the UI shows cached data
      // with a warning instead of failing outright. Without one, fail.
      if (cachedRepo && repoOutcome.error) {
        return this.buildResult(ref, cachedRepo.entry.value, langOutcome.languages, {
          fromCache: true,
          stale: true,
          languagesError: langOutcome.error,
          liveError: toErrorData(repoOutcome.error),
          rateLimit,
        });
      }
      throw repoOutcome.error ?? new ProviderError('UNKNOWN', 'Repository could not be loaded.');
    }

    // Canonical write-through: when the API identity differs
    // from the requested spelling (rename/case), also store
    // under the canonical keys so the next open by the real
    // name hits this cache instead of spending again.
    const canonicalRepoKey = cacheKeyForRepo(
      ref.platform,
      repoOutcome.facts.owner,
      repoOutcome.facts.name,
    );
    if (canonicalRepoKey !== repoKey) {
      await this.cache.set(canonicalRepoKey, {
        value: repoOutcome.facts,
        fetchedAt: repoOutcome.facts.fetchedAt,
        etag: cachedRepo?.entry.etag ?? null,
      });
      if (langOutcome.languages) {
        await this.cache.set(
          cacheKeyForLanguages(ref.platform, repoOutcome.facts.owner, repoOutcome.facts.name),
          {
            value: langOutcome.languages,
            fetchedAt: langOutcome.languages.fetchedAt,
            etag: cachedLang?.entry.etag ?? null,
          },
        );
      }
    }

    options.onProgress?.('done');
    return this.buildResult(ref, repoOutcome.facts, langOutcome.languages, {
      fromCache: repoFresh && langFresh,
      stale: langOutcome.usedStale,
      languagesError: langOutcome.error,
      liveError: null,
      rateLimit,
    });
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
    const timings: AnalysisStageTimings = {
      cacheMs: null,
      overviewMs: null,
      coreMs: null,
      trajectoryMs: null,
      supplyChainMs: null,
      totalMs: null,
    };
    const emit = (stage: AnalysisStage, result: ReportResult) => {
      try {
        options.onStage?.(stage, result);
      } catch {
        // A broken progress listener never fails the analysis.
      }
    };

    // Cache-first paint (Batch 9): if a previous analysis is
    // cached, emit it immediately so the panel shows a score in
    // milliseconds while fresh data loads behind it. Zero
    // network; the live stages below replace it as they land.
    let cachedHasStats = false;
    if (options.onStage) {
      const cacheStarted = Date.now();
      const cached = await this.buildCachedResult(ref, options.nowMs ?? Date.now(), timings);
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

    const report = () =>
      buildReport(overview.facts, activity, {
        nowMs,
        evidence: overview.evidence,
        stale: overview.stale,
      });
    const makeResult = (
      trajectory: TrajectoryResult,
      supplyChain: SupplyChainData,
    ): ReportResult => {
      const scored = report();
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
    };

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
      ? this.fetchCommitActivityPart(canonicalRef, earlyTrajectoryBudget)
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
      ? this.getSupplyChain(canonicalRef, options, nowMs, earlySupplyBudget)
      : null;
    earlySupply?.catch(() => undefined);
    const earlyTrajectoryStarted = Date.now();

    // --- Core stage: overview + 7 activity endpoints. This is
    // the first renderable score; trajectory and supply chain
    // are pending placeholders (unknown, never clean), so the
    // core verdict can be caution/stay-away but never "Use it".
    const coreStarted = Date.now();
    const core = await this.getCoreActivity(canonicalRef, options, budget);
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
              ? await this.fetchCommitActivityPart(canonicalRef, budget)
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
          ? await this.getSupplyChain(canonicalRef, options, nowMs, supplyBudget)
          : await this.getSupplyChain(canonicalRef, options, nowMs, budget);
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

  /** Build a renderable result purely from cache (Batch 9
   *  cache-first paint). Null when no cached repository +
   *  activity exist — a score without activity would mislead.
   *  Supply chain may be absent: it renders pending. */
  private async buildCachedResult(
    ref: RepoRef,
    nowMs: number,
    timings: AnalysisStageTimings,
  ): Promise<ReportResult | null> {
    const [rawRepo, rawLang, rawActivity, rawSupply] = (await this.cache.getManyWithTtl([
      { key: cacheKeyForRepo(ref.platform, ref.owner, ref.repo), ttlMs: CORE_TTL_MS },
      { key: cacheKeyForLanguages(ref.platform, ref.owner, ref.repo), ttlMs: LANGUAGES_TTL_MS },
      { key: cacheKeyForActivity(ref.platform, ref.owner, ref.repo), ttlMs: ACTIVITY_TTL_MS },
      { key: cacheKeyForSupplyChain(ref.platform, ref.owner, ref.repo), ttlMs: SUPPLY_CHAIN_TTL_MS },
    ])) as [
      { entry: { value: RepositoryFacts }; stale: boolean } | null,
      { entry: { value: LanguageBreakdown }; stale: boolean } | null,
      { entry: { value: ActivityData }; stale: boolean } | null,
      { entry: { value: SupplyChainData }; stale: boolean } | null,
    ];
    const facts = rawRepo ? normalizeCachedFacts(rawRepo.entry.value) : null;
    if (!rawRepo || !facts) return null;
    let activityEntry = rawActivity;
    let supplyEntry = rawSupply;
    if (!activityEntry && (facts.owner !== ref.owner || facts.name !== ref.repo)) {
      // Activity/supply are cached under the canonical identity.
      [activityEntry, supplyEntry] = (await this.cache.getManyWithTtl([
        { key: cacheKeyForActivity(ref.platform, facts.owner, facts.name), ttlMs: ACTIVITY_TTL_MS },
        { key: cacheKeyForSupplyChain(ref.platform, facts.owner, facts.name), ttlMs: SUPPLY_CHAIN_TTL_MS },
      ])) as [
        { entry: { value: ActivityData }; stale: boolean } | null,
        { entry: { value: SupplyChainData }; stale: boolean } | null,
      ];
    }
    if (!activityEntry) return null;
    const activity = normalizeActivityData(activityEntry.entry.value);
    if (activitySampleCount(activity) === 0) return null;
    const languages = rawLang ? normalizeCachedLanguages(rawLang.entry.value) : null;
    const stale = rawRepo.stale || activityEntry.stale;
    const overview = this.buildResult(ref, facts, languages, {
      fromCache: true,
      stale,
      languagesError: null,
      liveError: null,
      rateLimit: null,
    });
    const report = buildReport(facts, activity, {
      nowMs,
      evidence: overview.evidence,
      stale,
    });
    const trajectory = analyzeTrajectory(activity.commitActivity, activity.releases, nowMs, {
      releasesTruncated: activity.truncated.releases,
    });
    const supplyChain =
      supplyEntry && supplyEntry.entry.value?.status !== 'unknown'
        ? supplyEntry.entry.value
        : pendingSupplyChain(nowMs);
    return {
      overview,
      report,
      activity,
      activityErrors: activity.errors,
      trajectory,
      supplyChain,
      verdict: buildVerdict(
        verdictInput(facts, activity, report, supplyChain, trajectory, nowMs),
      ),
      timings,
    };
  }


  /**
   * Cache-only score summary for the popup (Batch 3). Reads
   * only the local cache — ZERO network requests, always. The
   * popup used to run a full analysis (~16 GitHub requests of
   * the 60/hour budget) just to show a score. Returns null
   * when no cached repository exists; the popup then says
   * "open analysis to score" honestly instead of spending.
   */
  async getCachedReportSummary(
    ref: RepoRef,
    nowMs: number = Date.now(),
  ): Promise<{ overview: OverviewResult; report: RepositoryReport } | null> {
    const [rawCachedRepo, rawCachedLang, cachedActivity] = (await this.cache.getManyWithTtl([
      { key: cacheKeyForRepo(ref.platform, ref.owner, ref.repo), ttlMs: CORE_TTL_MS },
      { key: cacheKeyForLanguages(ref.platform, ref.owner, ref.repo), ttlMs: LANGUAGES_TTL_MS },
      { key: cacheKeyForActivity(ref.platform, ref.owner, ref.repo), ttlMs: ACTIVITY_TTL_MS },
    ])) as [
      { entry: { value: RepositoryFacts }; stale: boolean } | null,
      { entry: { value: LanguageBreakdown }; stale: boolean } | null,
      { entry: { value: ActivityData }; stale: boolean } | null,
    ];
    const sanitizedFacts = rawCachedRepo ? normalizeCachedFacts(rawCachedRepo.entry.value) : null;
    if (!rawCachedRepo || !sanitizedFacts) return null;
    const cachedRepo = {
      ...rawCachedRepo,
      entry: { ...rawCachedRepo.entry, value: sanitizedFacts },
    };
    const sanitizedLang = rawCachedLang ? normalizeCachedLanguages(rawCachedLang.entry.value) : null;
    const cachedLang =
      rawCachedLang && sanitizedLang
        ? { ...rawCachedLang, entry: { ...rawCachedLang.entry, value: sanitizedLang } }
        : null;
    const activity = cachedActivity
      ? normalizeActivityData(cachedActivity.entry.value)
      : emptyActivityData(cachedRepo.entry.value.fetchedAt);
    const overview = this.buildResult(
      ref,
      cachedRepo.entry.value,
      cachedLang?.entry.value ?? null,
      {
        fromCache: true,
        stale: cachedRepo.stale || (cachedLang?.stale ?? false),
        languagesError: null,
        liveError: null,
        rateLimit: null,
      },
    );
    const report = buildReport(overview.facts, activity, {
      nowMs,
      evidence: overview.evidence,
      stale: overview.stale,
    });
    return { overview, report };
  }

  /**
   * Supply-chain risk signals, cache-first (45 min) like
   * activity. NEVER throws for network/API failures: any failure
   * returns an 'unknown' result, so the panel shows "could not
   * be checked" instead of failing the whole report. Public so
   * the background worker can retry just this section.
   */
  async getSupplyChain(
    ref: RepoRef,
    options: GetOverviewOptions & { budgetOverride?: boolean },
    nowMs: number,
    budget?: BudgetState,
  ): Promise<SupplyChainData> {
    const provider = getProviderForRef(ref);
    const supplyKey = cacheKeyForSupplyChain(ref.platform, ref.owner, ref.repo);

    // Always read the cache first (force-refresh included): a
    // previous good result is the fallback when the live check
    // fails. A cached 'unknown' is a poisoned entry written by
    // an older build — it is not data, so it neither satisfies
    // freshness nor serves as a fallback.
    const cached = await this.cache.getWithTtl<SupplyChainData>(supplyKey, SUPPLY_CHAIN_TTL_MS);
    const cachedGood =
      cached && cached.entry.value?.status !== 'unknown' ? cached : null;
    if (!options.forceRefresh && cachedGood && !cachedGood.stale) {
      return cachedGood.entry.value;
    }

    // Budget gate (Batch 3): supply chain costs up to 6 GitHub
    // requests (root listing + ≤5 manifests). When the window
    // is exhausted, or fewer than SUPPLY_CHAIN_MIN_REMAINING
    // requests remain, defer it — cached data if we have it,
    // an honest deferred/unknown state if not — instead of
    // spending the last of the budget. An explicit user retry
    // of this section (budgetOverride) may still spend.
    if (
      budget &&
      !options.budgetOverride &&
      (budget.limited ||
        (budget.remaining !== null && budget.remaining < SUPPLY_CHAIN_MIN_REMAINING))
    ) {
      if (cachedGood) return cachedGood.entry.value;
      return deferredSupplyChain(new Date(nowMs).toISOString(), budget.rateLimit);
    }

    options.onProgress?.('supplyChain');
    let data: SupplyChainData;
    try {
      const service = new SupplyChainService(provider);
      data = await service.analyze(ref, nowMs);
    } catch (error) {
      // A bug or an unexpected failure in the supply-chain path
      // must still not blank the report — unknown, with the error
      // recorded, is the honest result.
      data = unknownSupplyChain(new Date(nowMs).toISOString(), {
        code: 'UNKNOWN',
        message: 'Supply-chain risk could not be checked.',
        status: null,
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        rateLimit: null,
      });
    }
    if (budget) {
      budget.rateLimit = mergeLatestRateLimit(budget.rateLimit, data.rateLimit);
      budget.remaining = budget.rateLimit?.remaining ?? budget.remaining;
      if (budget.remaining !== null && budget.remaining <= 0) budget.limited = true;
    }
    if (data.status === 'unknown') {
      // Never cache a failure: it would pose as a fresh result
      // for 45 minutes. Keep any previous good entry untouched
      // and return it (its fetchedAt labels its age); with no
      // previous entry, return the unknown uncached so the next
      // open retries.
      if (cachedGood) return cachedGood.entry.value;
      if (cached) await this.cache.remove(supplyKey);
      return data;
    }
    if (data.status === 'partial') {
      // A partial result is shown (it is newer evidence) but
      // never cached as a complete one, and never overwrites a
      // previous good entry (Batch 7).
      return data;
    }
    await this.cache.set(supplyKey, { value: data, fetchedAt: data.fetchedAt, etag: null });
    return data;
  }

  /** Core activity stage (Batch 9): the 7 scoring endpoints,
   *  from cache when fresh, else live with a concurrency cap
   *  and per-launch budget gate. Commit activity (trajectory)
   *  is NOT here — it runs concurrently with supply chain
   *  after the core score renders. Results are keyed by
   *  endpoint; failures fall back per-endpoint to cached
   *  samples. Also reads the cached supply chain in parallel
   *  so the core stage can show it while the live check runs. */
  private async getCoreActivity(
    ref: RepoRef,
    options: GetOverviewOptions,
    budget: BudgetState,
  ): Promise<{
    activity: ActivityData;
    parts: ActivityPartMap;
    cachedActivity: ActivityData | null;
    cachedSupplyChain: SupplyChainData | null;
    activityKey: string;
    /** Core came from a fresh cache entry: a present commit-
     *  activity sample needs no live stats request. */
    freshCache: boolean;
  }> {
    const provider = getProviderForRef(ref);
    const activityKey = cacheKeyForActivity(ref.platform, ref.owner, ref.repo);
    const [cached, cachedSupply] = (await this.cache.getManyWithTtl([
      { key: activityKey, ttlMs: ACTIVITY_TTL_MS },
      {
        key: cacheKeyForSupplyChain(ref.platform, ref.owner, ref.repo),
        ttlMs: SUPPLY_CHAIN_TTL_MS,
      },
    ])) as [
      { entry: { value: ActivityData }; stale: boolean } | null,
      { entry: { value: SupplyChainData }; stale: boolean } | null,
    ];
    const cachedSupplyChain =
      cachedSupply && cachedSupply.entry.value?.status !== 'unknown'
        ? cachedSupply.entry.value
        : null;
    let cachedActivity = cached ? normalizeActivityData(cached.entry.value) : null;
    if (cachedActivity && activitySampleCount(cachedActivity) === 0) {
      await this.cache.remove(activityKey);
      cachedActivity = null;
    }
    const cachedPart = <K extends ActivityEndpoint>(endpoint: K): ActivityPart<K> => ({
      endpoint,
      data: cachedActivity ? sampleOf(cachedActivity, endpoint) : null,
      truncated:
        cachedActivity && endpoint in cachedActivity.truncated
          ? cachedActivity.truncated[endpoint as keyof ActivityData['truncated']]
          : false,
      error: null,
      rateLimit: null,
    });
    const allCachedParts = (): ActivityPartMap => ({
      contributors: cachedPart('contributors'),
      commits: cachedPart('commits'),
      releases: cachedPart('releases'),
      issues: cachedPart('issues'),
      pulls: cachedPart('pulls'),
      communityProfile: cachedPart('communityProfile'),
      ci: cachedPart('ci'),
      commitActivity: cachedPart('commitActivity'),
    });

    if (!options.forceRefresh && cached && cachedActivity && !cached.stale) {
      // Fresh cache: core is instant. Trajectory still runs its
      // stage (it will read the same cached sample via the
      // assembled activity and skip the live fetch only when
      // the sample exists — see fetchCommitActivityPart caller:
      // a fresh cached sample needs no stats request).
      const parts = allCachedParts();
      return {
        activity: assembleActivity(parts, cachedActivity),
        parts,
        cachedActivity,
        cachedSupplyChain,
        activityKey,
        freshCache: true,
      };
    }

    if (budget.limited) {
      const parts = allCachedParts();
      if (!cachedActivity) {
        for (const endpoint of CORE_ENDPOINTS) {
          setActivityPart(parts, endpoint, deferredPart(endpoint, ENDPOINT_LABELS[endpoint], budget));
        }
        parts.commitActivity = deferredPart('commitActivity', 'Trajectory', budget);
      }
      return {
        activity: assembleActivity(parts, cachedActivity),
        parts,
        cachedActivity,
        cachedSupplyChain,
        activityKey,
        freshCache: false,
      };
    }

    options.onProgress?.('activity');
    const sinceIso = new Date(Date.now() - 90 * 86_400_000).toISOString();
    const tasks: { endpoint: ActivityEndpoint; run: () => Promise<ActivityPart> }[] = [
      { endpoint: 'contributors', run: () => this.fetchActivityPart('contributors', () => provider.getContributors(ref)) },
      { endpoint: 'commits', run: () => this.fetchActivityPart('commits', () => provider.getCommits(ref, { sinceIso })) },
      { endpoint: 'releases', run: () => this.fetchActivityPart('releases', () => provider.getReleases(ref)) },
      { endpoint: 'issues', run: () => this.fetchActivityPart('issues', () => provider.getIssues(ref)) },
      { endpoint: 'pulls', run: () => this.fetchActivityPart('pulls', () => provider.getPulls(ref)) },
      { endpoint: 'communityProfile', run: () => this.fetchActivityPart('communityProfile', () => provider.getCommunityProfile(ref)) },
      { endpoint: 'ci', run: () => this.fetchActivityPart('ci', () => provider.getCiPresence(ref)) },
    ];
    const parts = allCachedParts();
    let nextTask = 0;
    const worker = async () => {
      while (nextTask < tasks.length) {
        const task = tasks[nextTask++] as (typeof tasks)[number];
        if (budget.limited || (budget.remaining !== null && budget.remaining <= 0)) {
          setActivityPart(
            parts,
            task.endpoint,
            deferredPart(task.endpoint, ENDPOINT_LABELS[task.endpoint], budget),
          );
          continue;
        }
        const part = await task.run();
        noteBudget(budget, part);
        setActivityPart(parts, task.endpoint, part);
      }
    };
    // Budget-aware launch cap (Batch 11): never launch more
    // concurrent core requests than the reported remaining
    // budget can pay for. Unknown remaining launches the full
    // wave; per-launch checks in the worker still defer when a
    // response reports the window exhausted mid-wave.
    const launchCap =
      budget.remaining === null
        ? ACTIVITY_CONCURRENCY
        : Math.max(1, Math.min(ACTIVITY_CONCURRENCY, budget.remaining));
    await Promise.all(
      Array.from({ length: Math.min(launchCap, tasks.length) }, () => worker()),
    );
    return {
      activity: assembleActivity(parts, cachedActivity),
      parts,
      cachedActivity,
      cachedSupplyChain,
      activityKey,
      freshCache: false,
    };
  }

  /** Trajectory stage fetch: one stats request (plus bounded
   *  202 retries inside the provider), concurrent with supply
   *  chain. A fresh cached sample is not re-fetched by the
   *  caller path when core came from fresh cache and the
   *  sample exists — handled by returning the cached part. */
  private async fetchCommitActivityPart(
    ref: RepoRef,
    budget: BudgetState,
  ): Promise<ActivityPart<'commitActivity'>> {
    const provider = getProviderForRef(ref);
    const part = await this.fetchActivityPart('commitActivity', () =>
      provider.getCommitActivity(ref),
    );
    noteBudget(budget, part);
    return part;
  }

  /** One activity endpoint, failure-isolated. Non-ProviderError
   *  failures (bugs, aborts) still propagate — they are not API
   *  failures the report can label. */
  private async fetchActivityPart<K extends ActivityEndpoint>(
    endpoint: K,
    fetchFn: () => Promise<ProviderFetchResult<ActivitySampleMap[K]>>,
  ): Promise<ActivityPart<K>> {
    try {
      const res = await fetchFn();
      return {
        endpoint,
        data: res.data,
        truncated: res.truncated ?? false,
        error: null,
        rateLimit: res.rateLimit,
        diagnostics: res.diagnostics,
      };
    } catch (error) {
      if (error instanceof ProviderError) {
        return {
          endpoint,
          data: null,
          truncated: false,
          error: toErrorData(error),
          rateLimit: error.rateLimit,
          diagnostics: { status: error.status, attempts: 1 },
        };
      }
      throw error;
    }
  }

  private buildResult(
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
}

export { toErrorData } from '../domain/repository';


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

const CORE_ENDPOINTS: ActivityEndpoint[] = [
  'contributors',
  'commits',
  'releases',
  'issues',
  'pulls',
  'communityProfile',
  'ci',
];

const ENDPOINT_LABELS: Record<ActivityEndpoint, string> = {
  contributors: 'Contributors',
  commits: 'Commits',
  releases: 'Releases',
  issues: 'Issues',
  pulls: 'Pull requests',
  communityProfile: 'Community profile',
  ci: 'CI presence',
  commitActivity: 'Trajectory',
};

function deferredPart<K extends ActivityEndpoint>(
  endpoint: K,
  label: string,
  budget: BudgetState,
): ActivityPart<K> {
  return {
    endpoint,
    data: null,
    truncated: false,
    error: deferredError(label, budget.rateLimit),
    rateLimit: budget.rateLimit,
  };
}

function noteBudget(budget: BudgetState, part: ActivityPart): void {
  budget.rateLimit = mergeLatestRateLimit(budget.rateLimit, part.rateLimit);
  budget.remaining = budget.rateLimit?.remaining ?? budget.remaining;
  if (
    (budget.remaining !== null && budget.remaining <= 0) ||
    part.error?.code === 'RATE_LIMITED'
  ) {
    budget.limited = true;
  }
}

function sampleOf<K extends ActivityEndpoint>(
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

/** The eight activity samples in endpoint order. */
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

function activitySampleCount(activity: ActivityData): number {
  return activitySamples(activity).filter((sample) => sample !== null).length;
}
