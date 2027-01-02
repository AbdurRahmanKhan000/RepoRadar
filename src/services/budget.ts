// Request-budget policy (Batch 3 thresholds, Batch 11 launch
// cap). Pure state + helpers; the service orchestrates.
import { mergeLatestRateLimit } from '../api/rate-limit';
import type { ProviderErrorData, RateLimitInfo } from '../domain/repository';
import type { ActivityPart } from './result-assembly';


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

export interface BudgetState {
  /** Latest reported remaining requests, null when unreported. */
  remaining: number | null;
  /** The window is known exhausted / a rate-limit failure was
   *  already observed: firing more live requests cannot help. */
  limited: boolean;
  rateLimit: RateLimitInfo | null;
}

export function deferredError(label: string, rateLimit: RateLimitInfo | null): ProviderErrorData {
  return {
    code: 'RATE_LIMITED',
    message: `${label} deferred to save GitHub budget — refresh later.`,
    status: null,
    detail: null,
    rateLimit,
  };
}


export function noteBudget(budget: BudgetState, part: ActivityPart): void {
  budget.rateLimit = mergeLatestRateLimit(budget.rateLimit, part.rateLimit);
  budget.remaining = budget.rateLimit?.remaining ?? budget.remaining;
  if (
    (budget.remaining !== null && budget.remaining <= 0) ||
    part.error?.code === 'RATE_LIMITED'
  ) {
    budget.limited = true;
  }
}
