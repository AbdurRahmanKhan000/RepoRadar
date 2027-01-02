// Supply-chain stage: cache-first, budget-gated, never throws
// for network/API failures (unknown is the honest result).
import { mergeLatestRateLimit } from '../api/rate-limit';
import type { RepoRef } from '../domain/repository';
import { getProviderForRef } from '../providers/registry';
import {
  SUPPLY_CHAIN_TTL_MS,
  cacheKeyForSupplyChain,
  type CacheStore,
} from '../storage/cache';
import { SupplyChainService, deferredSupplyChain, unknownSupplyChain } from '../supply-chain/service';
import type { SupplyChainData } from '../supply-chain/types';
import { SUPPLY_CHAIN_MIN_REMAINING, type BudgetState } from './budget';
import type { GetOverviewOptions } from './overview';

export async function fetchSupplyChain(
  cache: CacheStore,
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
  const cached = await cache.getWithTtl<SupplyChainData>(supplyKey, SUPPLY_CHAIN_TTL_MS);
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
    if (cached) await cache.remove(supplyKey);
    return data;
  }
  if (data.status === 'partial') {
    // A partial result is shown (it is newer evidence) but
    // never cached as a complete one, and never overwrites a
    // previous good entry (Batch 7).
    return data;
  }
  await cache.set(supplyKey, { value: data, fetchedAt: data.fetchedAt, etag: null });
  return data;
}
