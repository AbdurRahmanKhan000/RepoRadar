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
import { emptyActivityData, type ActivityData, type ActivityEndpoint } from '../domain/activity';
import { normalizeActivityData } from '../domain/activity';
import type { RepositoryReport } from '../domain/report';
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
import { NotModifiedError } from '../providers/github/client';
import { repositoryEvidence } from '../providers/github/provider';
import { getProviderForRef } from '../providers/registry';
import type { ProviderFetchResult } from '../providers/types';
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
 *   - core activity (7 endpoints) runs first, at most
 *     ACTIVITY_CONCURRENCY at once (a parallel burst invites
 *     GitHub's secondary rate limit);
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
export const ACTIVITY_CONCURRENCY = 4;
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
    const rawCachedRepo = await this.cache.getWithTtl<RepositoryFacts>(repoKey, CORE_TTL_MS);
    const rawCachedLang = await this.cache.getWithTtl<LanguageBreakdown>(langKey, LANGUAGES_TTL_MS);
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
    const overview = await this.getOverview(ref, options);
    const nowMs = options.nowMs ?? Date.now();

    // Budget-aware scheduling (Batch 3): stages run in order —
    // core activity, then trajectory, then supply chain — and
    // each stage sees the latest reported remaining budget.
    // When the overview already hit the rate limit (stale facts
    // + live RATE_LIMITED) or reports an exhausted window, no
    // live secondary/core fetch is fired at all.
    const budget: BudgetState = {
      remaining: overview.rateLimit?.remaining ?? null,
      limited:
        overview.liveError?.code === 'RATE_LIMITED' ||
        (overview.rateLimit?.remaining !== null &&
          overview.rateLimit?.remaining !== undefined &&
          overview.rateLimit.remaining <= 0),
      rateLimit: overview.rateLimit,
    };

    // Activity/supply-chain fetch and cache under the canonical
    // API identity, not the URL spelling that was opened.
    const canonicalRef: RepoRef = {
      ...ref,
      owner: overview.facts.owner,
      repo: overview.facts.name,
    };
    const { activity, deferredTrajectory } = await this.getActivity(canonicalRef, options, budget);
    const supplyChain = await this.getSupplyChain(canonicalRef, options, nowMs, budget);

    const report = buildReport(overview.facts, activity, {
      nowMs,
      evidence: overview.evidence,
      stale: overview.stale,
    });
    const trajectory = analyzeTrajectory(activity.commitActivity, activity.releases, nowMs, {
      releasesTruncated: activity.truncated.releases,
    });
    if (deferredTrajectory && activity.commitActivity === null) {
      trajectory.deferred = true;
    }
    const verdict = buildVerdict(verdictInput(overview.facts, activity, report, supplyChain, trajectory, nowMs));
    // The budget line must show the LAST spend, not the first:
    // overview.rateLimit alone predates up to 14 more requests.
    const latestOverview: OverviewResult = { ...overview, rateLimit: budget.rateLimit };
    return {
      overview: latestOverview,
      report,
      activity,
      activityErrors: activity.errors,
      trajectory,
      supplyChain,
      verdict,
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
    const rawCachedRepo = await this.cache.getWithTtl<RepositoryFacts>(
      cacheKeyForRepo(ref.platform, ref.owner, ref.repo),
      CORE_TTL_MS,
    );
    const sanitizedFacts = rawCachedRepo ? normalizeCachedFacts(rawCachedRepo.entry.value) : null;
    if (!rawCachedRepo || !sanitizedFacts) return null;
    const cachedRepo = {
      ...rawCachedRepo,
      entry: { ...rawCachedRepo.entry, value: sanitizedFacts },
    };
    const rawCachedLang = await this.cache.getWithTtl<LanguageBreakdown>(
      cacheKeyForLanguages(ref.platform, ref.owner, ref.repo),
      LANGUAGES_TTL_MS,
    );
    const sanitizedLang = rawCachedLang ? normalizeCachedLanguages(rawCachedLang.entry.value) : null;
    const cachedLang =
      rawCachedLang && sanitizedLang
        ? { ...rawCachedLang, entry: { ...rawCachedLang.entry, value: sanitizedLang } }
        : null;
    const cachedActivity = await this.cache.getWithTtl<ActivityData>(
      cacheKeyForActivity(ref.platform, ref.owner, ref.repo),
      ACTIVITY_TTL_MS,
    );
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

  /** Fetch the activity samples, from cache when fresh, else live.
   *  Every endpoint is attempted independently and in parallel;
   *  failures are recorded per endpoint in `errors` and fall back
   *  to the cached sample when one exists. Only a complete
   *  success is cached (ACTIVITY_TTL_MS) — a partial/failed
   *  result never overwrites the previous entry (Batch 2).
   *  ETags are not used for activity: the combined entry is one
   *  cache value, and per-endpoint conditional requests would need
   *  per-endpoint cache entries (a Build 5 storage refinement). */
  private async getActivity(
    ref: RepoRef,
    options: GetOverviewOptions,
    budget: BudgetState,
  ): Promise<{ activity: ActivityData; deferredTrajectory: boolean }> {
    const provider = getProviderForRef(ref);
    const activityKey = cacheKeyForActivity(ref.platform, ref.owner, ref.repo);

    // Always read the cache first (force-refresh included) and
    // shape-validate it: the cached samples are the per-endpoint
    // fallback when the live fetch fails. An entry whose every
    // sample is null is a poisoned failure record from an older
    // build, not data — drop it rather than serve it as fresh.
    const cached = await this.cache.getWithTtl<ActivityData>(activityKey, ACTIVITY_TTL_MS);
    let cachedActivity = cached ? normalizeActivityData(cached.entry.value) : null;
    if (cachedActivity && activitySampleCount(cachedActivity) === 0) {
      await this.cache.remove(activityKey);
      cachedActivity = null;
    }
    if (!options.forceRefresh && cached && cachedActivity && !cached.stale) {
      return { activity: cachedActivity, deferredTrajectory: false };
    }

    type Part = {
      endpoint: ActivityEndpoint;
      data: unknown;
      truncated: boolean;
      error: ProviderErrorData | null;
      rateLimit: RateLimitInfo | null;
    };
    const deferredPart = (endpoint: ActivityEndpoint, label: string): Part => ({
      endpoint,
      data: null,
      truncated: false,
      error: deferredError(label, budget.rateLimit),
      rateLimit: budget.rateLimit,
    });

    // Window already exhausted: firing live activity fetches
    // cannot succeed and only delays the honest answer. Serve
    // the cached samples (labelled by their fetchedAt) or an
    // all-unknown activity with deferred errors (Batch 3).
    if (budget.limited) {
      if (cachedActivity) {
        return {
          activity: cachedActivity,
          deferredTrajectory: cachedActivity.commitActivity === null,
        };
      }
      const activity = emptyActivityData(new Date().toISOString());
      const labels: Record<ActivityEndpoint, string> = {
        contributors: 'Contributors',
        commits: 'Commits',
        releases: 'Releases',
        issues: 'Issues',
        pulls: 'Pull requests',
        communityProfile: 'Community profile',
        ci: 'CI presence',
        commitActivity: 'Trajectory',
      };
      for (const endpoint of Object.keys(labels) as ActivityEndpoint[]) {
        activity.errors[endpoint] = deferredError(labels[endpoint], budget.rateLimit);
      }
      return { activity, deferredTrajectory: true };
    }

    options.onProgress?.('activity');
    const sinceIso = new Date(Date.now() - 90 * 86_400_000).toISOString();

    // Core activity first, concurrency-capped, with a budget
    // gate before each launch: once the reported remaining
    // hits zero (or a rate-limit failure is observed), the
    // endpoints not yet launched are deferred, not fired.
    const coreTasks: { endpoint: ActivityEndpoint; label: string; run: () => Promise<Part> }[] = [
      { endpoint: 'contributors', label: 'Contributors', run: () => this.fetchActivityPart('contributors', () => provider.getContributors(ref)) },
      { endpoint: 'commits', label: 'Commits', run: () => this.fetchActivityPart('commits', () => provider.getCommits(ref, { sinceIso })) },
      { endpoint: 'releases', label: 'Releases', run: () => this.fetchActivityPart('releases', () => provider.getReleases(ref)) },
      { endpoint: 'issues', label: 'Issues', run: () => this.fetchActivityPart('issues', () => provider.getIssues(ref)) },
      { endpoint: 'pulls', label: 'Pull requests', run: () => this.fetchActivityPart('pulls', () => provider.getPulls(ref)) },
      { endpoint: 'communityProfile', label: 'Community profile', run: () => this.fetchActivityPart('communityProfile', () => provider.getCommunityProfile(ref)) },
      { endpoint: 'ci', label: 'CI presence', run: () => this.fetchActivityPart('ci', () => provider.getCiPresence(ref)) },
    ];
    const coreResults: Part[] = new Array(coreTasks.length) as Part[];
    let nextTask = 0;
    const noteBudget = (part: Part) => {
      budget.rateLimit = mergeLatestRateLimit(budget.rateLimit, part.rateLimit);
      budget.remaining = budget.rateLimit?.remaining ?? budget.remaining;
      if (
        (budget.remaining !== null && budget.remaining <= 0) ||
        part.error?.code === 'RATE_LIMITED'
      ) {
        budget.limited = true;
      }
    };
    const worker = async () => {
      while (nextTask < coreTasks.length) {
        const index = nextTask++;
        const task = coreTasks[index] as (typeof coreTasks)[number];
        if (budget.limited || (budget.remaining !== null && budget.remaining <= 0)) {
          coreResults[index] = deferredPart(task.endpoint, task.label);
          continue;
        }
        const part = await task.run();
        noteBudget(part);
        coreResults[index] = part;
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(ACTIVITY_CONCURRENCY, coreTasks.length) }, () => worker()),
    );

    // Trajectory is secondary: it runs only when enough budget
    // remains after the core stage (see thresholds). Deferred
    // keeps any cached sample; with none, the trend is unknown.
    let commitPart: Part;
    let deferredTrajectory = false;
    if (
      budget.limited ||
      (budget.remaining !== null && budget.remaining < TRAJECTORY_MIN_REMAINING)
    ) {
      deferredTrajectory = true;
      commitPart = deferredPart('commitActivity', 'Trajectory');
    } else {
      commitPart = await this.fetchActivityPart('commitActivity', () =>
        provider.getCommitActivity(ref),
      );
      noteBudget(commitPart);
    }
    const results = [...coreResults, commitPart];

    const fetchedAt = new Date().toISOString();
    const errors = Object.fromEntries(
      results.filter((r) => r.error).map((r) => [r.endpoint, r.error as ProviderErrorData]),
    ) as ActivityData['errors'];
    const failed = results.some((r) => r.error !== null);

    // Per-endpoint fallback: a failed endpoint keeps its cached
    // sample (labelled by the cached fetchedAt below) instead of
    // going null; a successful endpoint always replaces it.
    const pick = <T,>(result: { data: T | null; error: ProviderErrorData | null }, cachedValue: T | null): T | null =>
      result.error !== null && cachedValue !== null ? cachedValue : result.data;
    const usedCachedSample =
      cachedActivity !== null &&
      results.some((r, i) => r.error !== null && activitySamples(cachedActivity as ActivityData)[i] !== null);

    const activity: ActivityData = {
      contributors: pick(results[0] as never, cachedActivity?.contributors ?? null) as ActivityData['contributors'],
      commits: pick(results[1] as never, cachedActivity?.commits ?? null) as ActivityData['commits'],
      releases: pick(results[2] as never, cachedActivity?.releases ?? null) as ActivityData['releases'],
      issues: pick(results[3] as never, cachedActivity?.issues ?? null) as ActivityData['issues'],
      pulls: pick(results[4] as never, cachedActivity?.pulls ?? null) as ActivityData['pulls'],
      communityProfile: pick(results[5] as never, cachedActivity?.communityProfile ?? null) as ActivityData['communityProfile'],
      ciWorkflowsPresent: pick(results[6] as never, cachedActivity?.ciWorkflowsPresent ?? null) as ActivityData['ciWorkflowsPresent'],
      commitActivity: pick(results[7] as never, cachedActivity?.commitActivity ?? null) as ActivityData['commitActivity'],
      truncated: {
        contributors: results[0]?.error ? (cachedActivity?.truncated.contributors ?? false) : (results[0]?.truncated ?? false),
        commits: results[1]?.error ? (cachedActivity?.truncated.commits ?? false) : (results[1]?.truncated ?? false),
        releases: results[2]?.error ? (cachedActivity?.truncated.releases ?? false) : (results[2]?.truncated ?? false),
        issues: results[3]?.error ? (cachedActivity?.truncated.issues ?? false) : (results[3]?.truncated ?? false),
        pulls: results[4]?.error ? (cachedActivity?.truncated.pulls ?? false) : (results[4]?.truncated ?? false),
      },
      errors,
      // When any sample came from the cache, the honest fetch
      // time is the cached one — never present stale samples as
      // fetched now.
      fetchedAt: usedCachedSample && cachedActivity ? cachedActivity.fetchedAt : fetchedAt,
    };

    // Cache only a complete success. A partial, failed or
    // deferred result is returned (merged with cached samples
    // above) but never written over the previous entry.
    if (!failed) {
      await this.cache.set(activityKey, { value: activity, fetchedAt, etag: null });
    }
    return { activity, deferredTrajectory };
  }

  /** One activity endpoint, failure-isolated. Non-ProviderError
   *  failures (bugs, aborts) still propagate — they are not API
   *  failures the report can label. */
  private async fetchActivityPart<T>(
    endpoint: ActivityEndpoint,
    fetchFn: () => Promise<ProviderFetchResult<T>>,
  ): Promise<{
    endpoint: ActivityEndpoint;
    data: T | null;
    truncated: boolean;
    error: ProviderErrorData | null;
    rateLimit: RateLimitInfo | null;
  }> {
    try {
      const res = await fetchFn();
      return {
        endpoint,
        data: res.data,
        truncated: res.truncated ?? false,
        error: null,
        rateLimit: res.rateLimit,
      };
    } catch (error) {
      if (error instanceof ProviderError) {
        return { endpoint, data: null, truncated: false, error: toErrorData(error), rateLimit: error.rateLimit };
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
    const evidence: EvidenceItem[] = repositoryEvidence(facts);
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
        (v) => v.severity === 'critical' && v.dev,
      ).length,
      devHighCount: supplyChain.vulnerabilities.filter(
        (v) => v.severity === 'high' && v.dev,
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
