import { describe, expect, it, vi } from 'vitest';

import { ProviderError, type RateLimitInfo } from '../../src/domain/repository';
import {
  GitHubApiClient,
  isRetryableError,
  SHORT_RETRY_AFTER_MS,
} from '../../src/providers/github/client';
import { GitHubRepositorySchema } from '../../src/providers/github/schemas';

// Batch 1 — rate-limit honesty: retry policy + classification.
// The exhausted primary limit must never be retried before reset;
// a secondary limit (403 + Retry-After, budget remaining) is
// RATE_LIMITED, not FORBIDDEN; non-retryable 4xx are not retried.

function info(overrides: Partial<RateLimitInfo> = {}): RateLimitInfo {
  return {
    limit: 60,
    remaining: 59,
    resetAtMs: Date.now() + 1_800_000,
    retryAfterMs: null,
    retryAtMs: null,
    source: 'test',
    ...overrides,
  };
}

function err(
  code: ProviderError['code'],
  status: number | null,
  rateLimit: RateLimitInfo | null = null,
): ProviderError {
  return new ProviderError(code, 'x', { status, rateLimit });
}

describe('isRetryableError matrix', () => {
  it('retries network failures and 5xx', () => {
    expect(isRetryableError(err('NETWORK_ERROR', null))).toBe(true);
    expect(isRetryableError(err('UNKNOWN', 500))).toBe(true);
    expect(isRetryableError(err('UNKNOWN', 502))).toBe(true);
    expect(isRetryableError(err('UNKNOWN', 503))).toBe(true);
  });

  it('never retries non-retryable 4xx classified UNKNOWN', () => {
    for (const status of [400, 409, 422]) {
      expect(isRetryableError(err('UNKNOWN', status))).toBe(false);
    }
    expect(isRetryableError(err('UNKNOWN', null))).toBe(false);
  });

  it('never retries 404 / 401 / plain 403 / invalid responses', () => {
    expect(isRetryableError(err('NOT_FOUND', 404))).toBe(false);
    expect(isRetryableError(err('UNAUTHORIZED', 401))).toBe(false);
    expect(isRetryableError(err('FORBIDDEN', 403, info()))).toBe(false);
    expect(isRetryableError(err('INVALID_RESPONSE', 200))).toBe(false);
  });

  it('never retries an exhausted primary rate limit before reset', () => {
    const exhausted = info({ remaining: 0, retryAfterMs: 0, retryAtMs: Date.now() });
    expect(isRetryableError(err('RATE_LIMITED', 403, exhausted))).toBe(false);
    expect(isRetryableError(err('RATE_LIMITED', 429, exhausted))).toBe(false);
  });

  it('retries only a 429 with a short Retry-After', () => {
    expect(
      isRetryableError(err('RATE_LIMITED', 429, info({ retryAfterMs: 0 }))),
    ).toBe(true);
    expect(
      isRetryableError(
        err('RATE_LIMITED', 429, info({ retryAfterMs: SHORT_RETRY_AFTER_MS })),
      ),
    ).toBe(true);
    expect(
      isRetryableError(
        err('RATE_LIMITED', 429, info({ retryAfterMs: SHORT_RETRY_AFTER_MS + 1 })),
      ),
    ).toBe(false);
    expect(isRetryableError(err('RATE_LIMITED', 429, info()))).toBe(false);
    // A 403 secondary limit is surfaced, not retried in-client.
    expect(
      isRetryableError(err('RATE_LIMITED', 403, info({ retryAfterMs: 0 }))),
    ).toBe(false);
  });
});

function stubFetch(
  status: number,
  headersInit: Record<string, string>,
): { fetchFn: typeof fetch; calls: () => number } {
  const mock = vi.fn(async () => {
    return new Response(JSON.stringify({ message: 'denied' }), {
      status,
      headers: new Headers(headersInit),
    });
  });
  return { fetchFn: mock as unknown as typeof fetch, calls: () => mock.mock.calls.length };
}

const baseHeaders = (remaining: number) => ({
  'x-ratelimit-limit': '60',
  'x-ratelimit-remaining': String(remaining),
  'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 1800),
});

describe('client classification + retry counts', () => {
  it('403 with Retry-After and budget remaining is RATE_LIMITED (secondary), fetched once', async () => {
    const { fetchFn, calls } = stubFetch(403, { ...baseHeaders(50), 'retry-after': '120' });
    const client = new GitHubApiClient(fetchFn);
    const caught = (await client.request('/repos/o/r', GitHubRepositorySchema).catch(
      (e: unknown) => e,
    )) as ProviderError;
    expect(caught.code).toBe('RATE_LIMITED');
    expect(caught.status).toBe(403);
    expect(caught.rateLimit?.remaining).toBe(50);
    expect(caught.rateLimit?.retryAfterMs).toBe(120_000);
    expect(caught.rateLimit?.retryAtMs).not.toBeNull();
    expect(calls()).toBe(1);
  });

  it('403 secondary limit with HTTP-date Retry-After is RATE_LIMITED with a wait instant', async () => {
    const date = new Date(Date.now() + 90_000).toUTCString();
    const { fetchFn, calls } = stubFetch(403, { ...baseHeaders(50), 'retry-after': date });
    const client = new GitHubApiClient(fetchFn);
    const caught = (await client.request('/repos/o/r', GitHubRepositorySchema).catch(
      (e: unknown) => e,
    )) as ProviderError;
    expect(caught.code).toBe('RATE_LIMITED');
    expect(caught.rateLimit?.retryAfterMs).toBeGreaterThan(80_000);
    expect(caught.rateLimit?.retryAfterMs).toBeLessThanOrEqual(90_000);
    expect(calls()).toBe(1);
  });

  it('exhausted primary limit is fetched exactly once — no retry before reset', async () => {
    const { fetchFn, calls } = stubFetch(403, { ...baseHeaders(0), 'retry-after': '0' });
    const client = new GitHubApiClient(fetchFn);
    const caught = (await client.request('/repos/o/r', GitHubRepositorySchema).catch(
      (e: unknown) => e,
    )) as ProviderError;
    expect(caught.code).toBe('RATE_LIMITED');
    expect(caught.rateLimit?.resetAtMs).not.toBeNull();
    expect(calls()).toBe(1);
  });

  it('422 and 409 are fetched exactly once', async () => {
    for (const status of [422, 409]) {
      const { fetchFn, calls } = stubFetch(status, baseHeaders(59));
      const client = new GitHubApiClient(fetchFn);
      const caught = (await client.request('/repos/o/r', GitHubRepositorySchema).catch(
        (e: unknown) => e,
      )) as ProviderError;
      expect(caught.code).toBe('UNKNOWN');
      expect(caught.status).toBe(status);
      expect(calls()).toBe(1);
    }
  });

  it('429 with a short Retry-After is retried, then surfaces', async () => {
    const { fetchFn, calls } = stubFetch(429, { ...baseHeaders(50), 'retry-after': '0' });
    const client = new GitHubApiClient(fetchFn);
    const caught = (await client.request('/repos/o/r', GitHubRepositorySchema).catch(
      (e: unknown) => e,
    )) as ProviderError;
    expect(caught.code).toBe('RATE_LIMITED');
    expect(calls()).toBe(3);
  });

  it('429 with a long Retry-After is not retried in-client', async () => {
    const { fetchFn, calls } = stubFetch(429, { ...baseHeaders(50), 'retry-after': '600' });
    const client = new GitHubApiClient(fetchFn);
    await expect(client.request('/repos/o/r', GitHubRepositorySchema)).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
    });
    expect(calls()).toBe(1);
  });
});
