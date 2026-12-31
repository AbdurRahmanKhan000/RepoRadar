// Batch 6 — commit-activity 202 retries. Owner live test:
// arkDrop's stats collected, DevCost-Lens' were "unavailable"
// minutes later with the old single 3 s retry. Bounded backoff
// (2 s / 4 s / 8 s, max 4 attempts), budget-guarded so Batch 3
// deferral rules are preserved.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ProviderError, type RateLimitInfo, type RepoRef } from '../../src/domain/repository';
import type { GitHubApiClient } from '../../src/providers/github/client';
import {
  COMMIT_ACTIVITY_202_DELAYS_MS,
  GitHubProvider,
  shouldRetryCommitActivity,
} from '../../src/providers/github/provider';

const REF: RepoRef = { platform: 'github', host: 'github.com', owner: 'o', repo: 'r' };

function info(remaining: number): RateLimitInfo {
  return {
    limit: 60,
    remaining,
    resetAtMs: Date.now() + 1_800_000,
    retryAfterMs: null,
    retryAtMs: null,
    source: 'test',
  };
}

function computing(remaining: number): ProviderError {
  return new ProviderError('INVALID_RESPONSE', 'still computing', {
    status: 202,
    rateLimit: info(remaining),
  });
}

function providerWith(request: ReturnType<typeof vi.fn>): GitHubProvider {
  return new GitHubProvider({ request } as unknown as GitHubApiClient);
}

afterEach(() => {
  vi.useRealTimers();
});

describe('shouldRetryCommitActivity', () => {
  it('allows up to 3 retries with budget, then stops', () => {
    expect(shouldRetryCommitActivity(0, 50)).toBe(true);
    expect(shouldRetryCommitActivity(1, 50)).toBe(true);
    expect(shouldRetryCommitActivity(2, 50)).toBe(true);
    expect(shouldRetryCommitActivity(3, 50)).toBe(false);
    expect(COMMIT_ACTIVITY_202_DELAYS_MS).toEqual([2_000, 4_000, 8_000]);
  });
  it('stops when the reported budget is nearly exhausted', () => {
    expect(shouldRetryCommitActivity(0, 3)).toBe(true);
    expect(shouldRetryCommitActivity(0, 2)).toBe(false);
    expect(shouldRetryCommitActivity(0, 0)).toBe(false);
  });
  it('retries when remaining is unreported, still attempt-bounded', () => {
    expect(shouldRetryCommitActivity(0, null)).toBe(true);
    expect(shouldRetryCommitActivity(0, undefined)).toBe(true);
    expect(shouldRetryCommitActivity(3, null)).toBe(false);
  });
});

describe('getCommitActivity 202 handling', () => {
  it('succeeds after two 202s within the backoff window', async () => {
    vi.useFakeTimers();
    const request = vi
      .fn()
      .mockRejectedValueOnce(computing(50))
      .mockRejectedValueOnce(computing(49))
      .mockResolvedValueOnce({
        data: [{ week: 1_700_000_000, total: 3, days: [3, 0, 0, 0, 0, 0, 0] }],
        etag: null,
        rateLimit: info(48),
        fetchedAt: new Date().toISOString(),
      });
    const promise = providerWith(request).getCommitActivity(REF);
    await vi.advanceTimersByTimeAsync(2_000 + 4_000);
    const result = await promise;
    expect(request).toHaveBeenCalledTimes(3);
    expect(result.data).toEqual([
      { week: 1_700_000_000, total: 3, days: [3, 0, 0, 0, 0, 0, 0] },
    ]);
  });

  it('gives up after 4 attempts and reports unknown (null), not zero', async () => {
    vi.useFakeTimers();
    const request = vi.fn().mockRejectedValue(computing(50));
    const promise = providerWith(request).getCommitActivity(REF);
    await vi.advanceTimersByTimeAsync(2_000 + 4_000 + 8_000);
    const result = await promise;
    expect(request).toHaveBeenCalledTimes(4);
    expect(result.data).toBeNull();
    expect(result.rateLimit?.remaining).toBe(50);
  });

  it('does not spend retries when the budget is nearly exhausted', async () => {
    vi.useFakeTimers();
    const request = vi.fn().mockRejectedValue(computing(2));
    const result = await providerWith(request).getCommitActivity(REF);
    expect(request).toHaveBeenCalledTimes(1);
    expect(result.data).toBeNull();
  });

  it('non-202 errors still throw immediately', async () => {
    const request = vi
      .fn()
      .mockRejectedValue(new ProviderError('NETWORK_ERROR', 'down', { status: null }));
    await expect(providerWith(request).getCommitActivity(REF)).rejects.toThrow('down');
    expect(request).toHaveBeenCalledTimes(1);
  });
});
