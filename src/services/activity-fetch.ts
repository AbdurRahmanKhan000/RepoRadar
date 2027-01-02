// Activity fetching: the 7 core endpoints (one budget-aware
// wave, per-endpoint cached fallback) and the trajectory
// stats fetch. Failure-isolated per endpoint.
import { normalizeActivityData, type ActivityData, type ActivityEndpoint, type ActivitySampleMap } from '../domain/activity';
import { ProviderError, toErrorData, type RepoRef } from '../domain/repository';
import { getProviderForRef } from '../providers/registry';
import type { ProviderFetchResult } from '../providers/types';
import {
  ACTIVITY_TTL_MS,
  SUPPLY_CHAIN_TTL_MS,
  cacheKeyForActivity,
  cacheKeyForSupplyChain,
  type CacheStore,
} from '../storage/cache';
import type { SupplyChainData } from '../supply-chain/types';
import { ACTIVITY_CONCURRENCY, deferredError, noteBudget, type BudgetState } from './budget';
import type { GetOverviewOptions } from './overview';
import {
  CORE_ENDPOINTS,
  ENDPOINT_LABELS,
  activitySampleCount,
  assembleActivity,
  sampleOf,
  setActivityPart,
  type ActivityPart,
  type ActivityPartMap,
} from './result-assembly';

export function deferredPart<K extends ActivityEndpoint>(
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


/** Core activity stage (Batch 9): the 7 scoring endpoints,
 *  from cache when fresh, else live with a concurrency cap
 *  and per-launch budget gate. Commit activity (trajectory)
 *  is NOT here — it runs concurrently with supply chain
 *  after the core score renders. Results are keyed by
 *  endpoint; failures fall back per-endpoint to cached
 *  samples. Also reads the cached supply chain in parallel
 *  so the core stage can show it while the live check runs. */
export async function fetchCoreActivity(
  cache: CacheStore,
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
  const [cached, cachedSupply] = (await cache.getManyWithTtl([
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
    await cache.remove(activityKey);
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
    { endpoint: 'contributors', run: () => fetchActivityPart('contributors', () => provider.getContributors(ref)) },
    { endpoint: 'commits', run: () => fetchActivityPart('commits', () => provider.getCommits(ref, { sinceIso })) },
    { endpoint: 'releases', run: () => fetchActivityPart('releases', () => provider.getReleases(ref)) },
    { endpoint: 'issues', run: () => fetchActivityPart('issues', () => provider.getIssues(ref)) },
    { endpoint: 'pulls', run: () => fetchActivityPart('pulls', () => provider.getPulls(ref)) },
    { endpoint: 'communityProfile', run: () => fetchActivityPart('communityProfile', () => provider.getCommunityProfile(ref)) },
    { endpoint: 'ci', run: () => fetchActivityPart('ci', () => provider.getCiPresence(ref)) },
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
export async function fetchCommitActivityPart(
  ref: RepoRef,
  budget: BudgetState,
): Promise<ActivityPart<'commitActivity'>> {
  const provider = getProviderForRef(ref);
  const part = await fetchActivityPart('commitActivity', () =>
    provider.getCommitActivity(ref),
  );
  noteBudget(budget, part);
  return part;
}

/** One activity endpoint, failure-isolated. Non-ProviderError
 *  failures (bugs, aborts) still propagate — they are not API
 *  failures the report can label. */
export async function fetchActivityPart<K extends ActivityEndpoint>(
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
