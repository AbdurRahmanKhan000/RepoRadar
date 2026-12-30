import { describe, expect, it } from 'vitest';

import { errorRetryAction, isRefreshDisabled, tryAgainForceRefresh } from '../../src/shared/rate-limit-ui';
import type { ProviderErrorData } from '../../src/domain/repository';

const freshLimit = { limit: 60, remaining: 59, resetAtMs: Date.now() + 3_600_000, retryAfterMs: null, source: 'x-ratelimit-* headers' };
const exhaustedLimit = { limit: 60, remaining: 0, resetAtMs: Date.now() + 900_000, retryAfterMs: null, source: 'x-ratelimit-* headers' };

describe('rate-limit UI rules', () => {
  it('enables Refresh when loading is finished and requests remain', () => {
    expect(isRefreshDisabled({ loading: false, rateLimit: freshLimit, lastErrorCode: null })).toBe(false);
  });

  it('disables Refresh while loading', () => {
    expect(isRefreshDisabled({ loading: true, rateLimit: freshLimit, lastErrorCode: null })).toBe(true);
  });

  it('disables Refresh when the last known rate limit is exhausted', () => {
    expect(isRefreshDisabled({ loading: false, rateLimit: exhaustedLimit, lastErrorCode: null })).toBe(true);
  });

  it('does not disable Refresh forever after a rate-limit failure with no reported reset', () => {
    expect(isRefreshDisabled({ loading: false, rateLimit: null, lastErrorCode: 'RATE_LIMITED' })).toBe(false);
    expect(
      isRefreshDisabled({ loading: false, rateLimit: null, lastErrorCode: 'RATE_LIMITED', lastErrorRateLimit: null }),
    ).toBe(false);
  });

  it('keeps Refresh enabled after other errors', () => {
    expect(isRefreshDisabled({ loading: false, rateLimit: freshLimit, lastErrorCode: 'NETWORK_ERROR' })).toBe(false);
  });

  it('Try again forces a live request for ordinary errors', () => {
    expect(tryAgainForceRefresh('NOT_FOUND')).toBe(true);
    expect(tryAgainForceRefresh('NETWORK_ERROR')).toBe(true);
    expect(tryAgainForceRefresh('UNKNOWN')).toBe(true);
  });

  it('Try again is cache-first after a rate-limit failure', () => {
    expect(tryAgainForceRefresh('RATE_LIMITED')).toBe(false);
  });
});

describe('refresh re-enables after the reset passes', () => {
  const now = 1_000_000_000;
  const limited = {
    limit: 60,
    remaining: 0,
    resetAtMs: now + 12 * 60_000,
    retryAfterMs: null,
    retryAtMs: null,
    source: 'test',
  };

  it('disabled before reset, enabled at and after reset (error path)', () => {
    const opts = { loading: false, rateLimit: null, lastErrorCode: 'RATE_LIMITED' as const, lastErrorRateLimit: limited };
    expect(isRefreshDisabled({ ...opts, nowMs: now })).toBe(true);
    expect(isRefreshDisabled({ ...opts, nowMs: now + 12 * 60_000 })).toBe(false);
    expect(isRefreshDisabled({ ...opts, nowMs: now + 13 * 60_000 })).toBe(false);
  });

  it('disabled before reset, enabled after reset (overview path)', () => {
    expect(isRefreshDisabled({ loading: false, rateLimit: limited, lastErrorCode: null, nowMs: now })).toBe(true);
    expect(
      isRefreshDisabled({ loading: false, rateLimit: limited, lastErrorCode: null, nowMs: now + 12 * 60_000 }),
    ).toBe(false);
  });

  it('a future primary reset with budget remaining does not disable Refresh', () => {
    const normal = { ...limited, remaining: 59 };
    expect(isRefreshDisabled({ loading: false, rateLimit: normal, lastErrorCode: null, nowMs: now })).toBe(false);
  });
});

describe('errorRetryAction — honest label in every state', () => {
  const now = 1_000_000_000;
  const limitedError: ProviderErrorData = {
    code: 'RATE_LIMITED',
    message: 'GitHub API rate limit reached.',
    status: 403,
    detail: null,
    rateLimit: {
      limit: 60,
      remaining: 0,
      resetAtMs: now + 12 * 60_000 + 5_000,
      retryAfterMs: null,
      retryAtMs: null,
      source: 'test',
    },
  };

  it('rate-limited with cache: Show cached report, enabled, cache-first', () => {
    const action = errorRetryAction({ error: limitedError, hasCachedReport: true, nowMs: now });
    expect(action.label).toBe('Show cached report');
    expect(action.disabled).toBe(false);
    expect(action.forceRefresh).toBe(false);
  });

  it('rate-limited without cache before reset: disabled Wait for reset with countdown', () => {
    const action = errorRetryAction({ error: limitedError, hasCachedReport: false, nowMs: now });
    expect(action.label).toBe('Wait for reset · 12m 05s');
    expect(action.disabled).toBe(true);
    expect(action.forceRefresh).toBe(false);
    expect(action.waitUntilMs).toBe(now + 12 * 60_000 + 5_000);
  });

  it('rate-limited without cache after reset: Try again, enabled', () => {
    const action = errorRetryAction({
      error: limitedError,
      hasCachedReport: false,
      nowMs: now + 13 * 60_000,
    });
    expect(action.label).toBe('Try again');
    expect(action.disabled).toBe(false);
  });

  it('rate-limited with unreported reset: Try again, enabled (never stranded)', () => {
    const action = errorRetryAction({
      error: { ...limitedError, rateLimit: null },
      hasCachedReport: false,
      nowMs: now,
    });
    expect(action.label).toBe('Try again');
    expect(action.disabled).toBe(false);
    expect(action.waitUntilMs).toBeNull();
  });

  it('ordinary errors: Try again forcing a live request', () => {
    const action = errorRetryAction({
      error: { code: 'NETWORK_ERROR', message: 'x', status: null, detail: null, rateLimit: null },
      hasCachedReport: false,
      nowMs: now,
    });
    expect(action).toEqual({ label: 'Try again', disabled: false, forceRefresh: true, waitUntilMs: null });
  });
});
