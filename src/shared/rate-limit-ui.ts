import {
  formatCountdown,
  isRateLimitExhausted,
  isRateLimitWaitActive,
  rateLimitWaitUntilMs,
} from '../api/rate-limit';
import type {
  ProviderErrorCode,
  ProviderErrorData,
  RateLimitInfo,
} from '../domain/repository';

/**
 * Whether the panel's Refresh button must be disabled.
 *
 * Refresh always forces a live request, so it is disabled while a
 * load is in progress and while a known rate-limit wait is still
 * in the future. Once the reset passes it re-enables — the panel
 * re-renders on a 1s countdown tick, so this is time-aware, not
 * "disabled forever after one RATE_LIMITED". When GitHub reported
 * no reset time at all, Refresh stays enabled: disabling it
 * forever on unknown information would strand the user, and the
 * button title says the reset time is unknown.
 */
export function isRefreshDisabled(options: {
  loading: boolean;
  rateLimit: RateLimitInfo | null | undefined;
  lastErrorCode: ProviderErrorCode | null;
  /** Rate-limit state carried by the last error, when it has one. */
  lastErrorRateLimit?: RateLimitInfo | null;
  nowMs?: number;
}): boolean {
  if (options.loading) return true;
  const nowMs = options.nowMs ?? Date.now();
  if (isRateLimitWaitActive(options.rateLimit, nowMs)) return true;
  if (options.lastErrorCode === 'RATE_LIMITED') {
    return isRateLimitWaitActive(options.lastErrorRateLimit, nowMs);
  }
  // Exhausted budget with a reset already in the past (or no reset
  // reported) must not disable Refresh forever.
  if (options.rateLimit && isRateLimitExhausted(options.rateLimit)) {
    return isRateLimitWaitActive(options.rateLimit, nowMs);
  }
  return false;
}

export interface ErrorRetryAction {
  /** Exact button label — true in the state it is shown in. */
  label: string;
  disabled: boolean;
  /** Whether clicking forces a live request (vs cache-first). */
  forceRefresh: boolean;
  /** Epoch ms the wait ends, when a rate-limit wait is active. */
  waitUntilMs: number | null;
}

/**
 * The error card's primary action, honest in every state:
 *  - Rate-limited with a cached report: "Show cached report"
 *    (cache-first; spends no request).
 *  - Rate-limited, no cache, reset still ahead: disabled
 *    "Wait for reset · 12m 05s" — a click could only fail.
 *  - Rate-limited, reset passed or unreported: "Try again".
 *  - Any other error: "Try again", forcing a live request.
 */
export function errorRetryAction(options: {
  error: ProviderErrorData;
  hasCachedReport: boolean;
  nowMs?: number;
}): ErrorRetryAction {
  const nowMs = options.nowMs ?? Date.now();
  if (options.error.code !== 'RATE_LIMITED') {
    return { label: 'Try again', disabled: false, forceRefresh: true, waitUntilMs: null };
  }
  if (options.hasCachedReport) {
    return {
      label: 'Show cached report',
      disabled: false,
      forceRefresh: false,
      waitUntilMs: rateLimitWaitUntilMs(options.error.rateLimit),
    };
  }
  const waitUntilMs = rateLimitWaitUntilMs(options.error.rateLimit);
  if (waitUntilMs !== null && waitUntilMs > nowMs) {
    return {
      label: `Wait for reset · ${formatCountdown(waitUntilMs - nowMs)}`,
      disabled: true,
      forceRefresh: false,
      waitUntilMs,
    };
  }
  return { label: 'Try again', disabled: false, forceRefresh: false, waitUntilMs };
}

/**
 * Whether the error card's retry should force a live request.
 * Kept for callers that only know the code; the panel uses
 * errorRetryAction, which also knows cache and reset state.
 */
export function tryAgainForceRefresh(errorCode: ProviderErrorCode): boolean {
  return errorCode !== 'RATE_LIMITED';
}
