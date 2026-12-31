// Batch 3 — request economy. Each audit finding gets a proof:
//  10. popup summary is cache-only (zero provider calls);
//  11. budget-aware scheduling (defer secondary, skip when
//      limited, concurrency cap);
//  12. root-listing manifest discovery + truncation honesty;
//  13. latest observed rate limit surfaces in the overview;
//  14. client timeout; repo+languages parallel.
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { mergeLatestRateLimit } from '../../src/api/rate-limit';
import { ProviderError, type RateLimitInfo, type RepoRef } from '../../src/domain/repository';
import { GitHubApiClient } from '../../src/providers/github/client';
import { normalizeRootListing } from '../../src/providers/github/provider';
import {
  ACTIVITY_CONCURRENCY,
  RepositoryService,
} from '../../src/services/repository-service';
import { InMemoryCache } from '../../src/storage/cache';
import { SupplyChainService } from '../../src/supply-chain/service';
import { FIXED_NOW, activeRepo } from './scoring-fixtures';

const fakeProvider = vi.hoisted(() => ({
  platform: 'github',
  hosts: ['github.com'],
  label: 'GitHub',
  parseRepoFromUrl: () => ref,
  getRepository: vi.fn(),
  getLanguages: vi.fn(),
  getContributors: vi.fn(),
  getCommits: vi.fn(),
  getReleases: vi.fn(),
  getIssues: vi.fn(),
  getPulls: vi.fn(),
  getCommunityProfile: vi.fn(),
  getCiPresence: vi.fn(),
  getCommitActivity: vi.fn(),
  getRootListing: vi.fn(),
  getFileContent: vi.fn(),
  evidenceFor: () => [],
}));

vi.mock('../../src/providers/registry', () => ({
  getProviderForHost: () => fakeProvider,
  getProviderForRef: () => fakeProvider,
}));

const ref: RepoRef = { platform: 'github', host: 'github.com', owner: 'test', repo: 'repo' };
const fetchedAt = new Date(FIXED_NOW).toISOString();

function limit(remaining: number): RateLimitInfo {
  return { limit: 60, remaining, resetAtMs: FIXED_NOW + 3_600_000, retryAfterMs: null, retryAtMs: null, source: 'test' };
}
function result<T>(data: T, remaining = 50) {
  return { data, etag: null, rateLimit: limit(remaining), notModified: false, fetchedAt };
}

const ALL_PROVIDER_METHODS = [
  'getRepository', 'getLanguages', 'getContributors', 'getCommits', 'getReleases',
  'getIssues', 'getPulls', 'getCommunityProfile', 'getCiPresence',
  'getCommitActivity', 'getRootListing', 'getFileContent',
] as const;

function setup(remainingAfterOverview = 50, remainingAfterCore = 43) {
  const { facts, activity } = activeRepo();
  const languages = {
    entries: [{ name: 'TypeScript', bytes: 100, percent: 100 }],
    totalBytes: 100,
    fetchedAt,
  };
  for (const m of ALL_PROVIDER_METHODS) fakeProvider[m].mockReset();
  fakeProvider.getRepository.mockResolvedValue(result(facts, remainingAfterOverview));
  fakeProvider.getLanguages.mockResolvedValue(result(languages, remainingAfterOverview));
  fakeProvider.getContributors.mockResolvedValue(result(activity.contributors, remainingAfterCore));
  fakeProvider.getCommits.mockResolvedValue(result(activity.commits, remainingAfterCore));
  fakeProvider.getReleases.mockResolvedValue(result(activity.releases, remainingAfterCore));
  fakeProvider.getIssues.mockResolvedValue(result(activity.issues, remainingAfterCore));
  fakeProvider.getPulls.mockResolvedValue(result(activity.pulls, remainingAfterCore));
  fakeProvider.getCommunityProfile.mockResolvedValue(result(activity.communityProfile, remainingAfterCore));
  fakeProvider.getCiPresence.mockResolvedValue(result(activity.ciWorkflowsPresent, remainingAfterCore));
  fakeProvider.getCommitActivity.mockResolvedValue(
    result(
      Array.from({ length: 52 }, (_, i) => ({ week: 1_700_000_000 + i * 604_800, total: 10, days: [0, 0, 0, 0, 0, 0, 0] })),
      remainingAfterCore - 1,
    ),
  );
  fakeProvider.getRootListing.mockResolvedValue(
    result({ entries: [], truncated: false }, remainingAfterCore - 2),
  );
  fakeProvider.getFileContent.mockRejectedValue(new ProviderError('NOT_FOUND', 'no file'));
  return { service: new RepositoryService(new InMemoryCache()), facts, activity, languages };
}

function providerCallCount(): number {
  return ALL_PROVIDER_METHODS.reduce((sum, m) => sum + fakeProvider[m].mock.calls.length, 0);
}

describe('finding 10 — popup summary is cache-only', () => {
  it('returns null with zero provider calls when nothing is cached', async () => {
    const { service } = setup();
    expect(await service.getCachedReportSummary(ref, FIXED_NOW)).toBeNull();
    expect(providerCallCount()).toBe(0);
  });

  it('scores from cache alone, still zero provider calls', async () => {
    const { facts, activity, languages } = setup();
    const cache = new InMemoryCache();
    await cache.set('reporadar:cache:v1:github:test/repo:repo', { value: facts, fetchedAt, etag: null });
    await cache.set('reporadar:cache:v1:github:test/repo:languages', { value: languages, fetchedAt, etag: null });
    await cache.set('reporadar:cache:v1:github:test/repo:activity', { value: activity, fetchedAt, etag: null });
    const service = new RepositoryService(cache);
    const summary = await service.getCachedReportSummary(ref, FIXED_NOW);
    expect(summary).not.toBeNull();
    expect(summary?.report.overallScore).not.toBeNull();
    expect(summary?.overview.fromCache).toBe(true);
    expect(providerCallCount()).toBe(0);
  });
});

describe('finding 11 — budget-aware scheduling', () => {
  it('full budget: core, trajectory and supply chain all run', async () => {
    const { service } = setup(50, 43);
    const { trajectory, supplyChain } = await service.getReport(ref, { nowMs: FIXED_NOW });
    expect(fakeProvider.getCommitActivity).toHaveBeenCalledTimes(1);
    expect(fakeProvider.getRootListing).toHaveBeenCalledTimes(1);
    expect(trajectory.deferred).toBeUndefined();
    expect(supplyChain.status).toBe('no-manifest');
  });

  it('low budget after core: supply chain deferred, trajectory still runs', async () => {
    // Overview leaves 12; core leaves 5; trajectory (needs >=3)
    // runs and leaves 4; supply chain (needs >=8) defers.
    const { service } = setup(12, 5);
    const { trajectory, supplyChain, verdict } = await service.getReport(ref, { nowMs: FIXED_NOW });
    expect(fakeProvider.getCommitActivity).toHaveBeenCalledTimes(1);
    expect(fakeProvider.getRootListing).not.toHaveBeenCalled();
    expect(trajectory.status).toBe('ok');
    expect(supplyChain.status).toBe('unknown');
    expect(supplyChain.deferred).toBe(true);
    expect(supplyChain.riskScore).toBeNull();
    // Deferred supply chain is unknown input: never "Use it".
    expect(verdict.title).not.toBe('Use it');
  });

  it('very low budget after core: trajectory and supply chain both deferred', async () => {
    const { service } = setup(9, 2);
    const { trajectory, supplyChain, activity } = await service.getReport(ref, { nowMs: FIXED_NOW });
    expect(fakeProvider.getCommitActivity).not.toHaveBeenCalled();
    expect(fakeProvider.getRootListing).not.toHaveBeenCalled();
    expect(trajectory.status).toBe('unknown');
    expect(trajectory.deferred).toBe(true);
    expect(activity.commitActivity).toBeNull();
    expect(activity.errors.commitActivity?.message).toContain('deferred to save GitHub budget');
    expect(supplyChain.deferred).toBe(true);
  });

  it('already rate-limited overview: no secondary or core live fetch fires', async () => {
    const { facts } = setup();
    const cache = new InMemoryCache();
    const old = new Date(FIXED_NOW - 2 * 3_600_000).toISOString();
    await cache.set('reporadar:cache:v1:github:test/repo:repo', {
      value: { ...facts, fetchedAt: old },
      fetchedAt: old,
      etag: null,
    });
    const limited = new ProviderError('RATE_LIMITED', 'GitHub API rate limit reached.', {
      status: 403,
      rateLimit: limit(0),
    });
    fakeProvider.getRepository.mockRejectedValue(limited);
    fakeProvider.getLanguages.mockRejectedValue(limited);
    const service = new RepositoryService(cache);
    const { overview, trajectory, supplyChain, activity } = await service.getReport(ref, {
      nowMs: FIXED_NOW,
    });
    expect(overview.stale).toBe(true);
    // Only the two overview attempts were spent.
    expect(providerCallCount()).toBe(2);
    expect(trajectory.deferred).toBe(true);
    expect(supplyChain.deferred).toBe(true);
    expect(activity.contributors).toBeNull();
    expect(activity.errors.contributors?.message).toContain('deferred to save GitHub budget');
  });

  it('core activity concurrency is capped', async () => {
    const { service, activity } = setup(50, 43);
    let inFlight = 0;
    let maxInFlight = 0;
    const delayed = <T,>(data: T) => async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      return result(data, 43);
    };
    fakeProvider.getContributors.mockImplementation(delayed(activity.contributors));
    fakeProvider.getCommits.mockImplementation(delayed(activity.commits));
    fakeProvider.getReleases.mockImplementation(delayed(activity.releases));
    fakeProvider.getIssues.mockImplementation(delayed(activity.issues));
    fakeProvider.getPulls.mockImplementation(delayed(activity.pulls));
    fakeProvider.getCommunityProfile.mockImplementation(delayed(activity.communityProfile));
    fakeProvider.getCiPresence.mockImplementation(delayed(activity.ciWorkflowsPresent));
    await service.getReport(ref, { nowMs: FIXED_NOW });
    expect(maxInFlight).toBeLessThanOrEqual(ACTIVITY_CONCURRENCY);
    expect(maxInFlight).toBeGreaterThan(1);
  });

  it('budget hitting zero mid-core defers the endpoints not yet launched', async () => {
    const { service, activity } = setup(4, 0);
    // First wave reports remaining 0; later launches must defer.
    fakeProvider.getContributors.mockResolvedValue(result(activity.contributors, 0));
    const { activity: resultActivity } = await service.getReport(ref, { nowMs: FIXED_NOW });
    const deferred = Object.values(resultActivity.errors).filter((e) =>
      e?.message.includes('deferred to save GitHub budget'),
    );
    expect(deferred.length).toBeGreaterThan(0);
    expect(fakeProvider.getRootListing).not.toHaveBeenCalled();
    expect(fakeProvider.getCommitActivity).not.toHaveBeenCalled();
  });
});

describe('finding 12 — root-listing manifest discovery', () => {
  it('normalizeRootListing maps names and flags the 1000-entry cap', () => {
    const small = normalizeRootListing([{ name: 'package.json', type: 'file' }]);
    expect(small).toEqual({ entries: [{ path: 'package.json', type: 'file' }], truncated: false });
    const huge = normalizeRootListing(
      Array.from({ length: 1000 }, (_, i) => ({ name: `f${i}`, type: 'file' })),
    );
    expect(huge.truncated).toBe(true);
  });

  it('truncated listing with no manifest found is unknown, never "no manifest"', async () => {
    const provider = {
      getRootListing: vi.fn(async () => ({
        data: { entries: [{ path: 'README.md', type: 'file' }], truncated: true },
        etag: null,
        rateLimit: limit(40),
        notModified: false,
        fetchedAt,
      })),
      getFileContent: vi.fn(),
  evidenceFor: () => [],
    };
    const service = new SupplyChainService(provider as never);
    const data = await service.analyze(ref, FIXED_NOW);
    expect(data.status).toBe('unknown');
    expect(data.truncated).toBe(true);
    expect(data.riskScore).toBeNull();
    expect(provider.getFileContent).not.toHaveBeenCalled();
  });

  it('manifests are discovered from the root listing only', async () => {
    const { service } = setup(50, 43);
    fakeProvider.getRootListing.mockResolvedValue(
      result(
        {
          entries: [
            { path: 'package.json', type: 'file' },
            { path: 'package-lock.json', type: 'file' },
            { path: 'src', type: 'dir' },
          ],
          truncated: false,
        },
        41,
      ),
    );
    fakeProvider.getFileContent.mockResolvedValue(
      result(JSON.stringify({ dependencies: {} }), 40),
    );
    const { supplyChain } = await service.getReport(ref, { nowMs: FIXED_NOW });
    expect(fakeProvider.getRootListing).toHaveBeenCalledTimes(1);
    expect(supplyChain.manifests.map((m) => m.path)).toEqual(['package.json']);
    expect(supplyChain.hasLockfile).toBe(true);
  });
});

describe('finding 13 — latest rate limit surfaces', () => {
  it('mergeLatestRateLimit keeps the smallest remaining', () => {
    expect(mergeLatestRateLimit(limit(50), limit(41))?.remaining).toBe(41);
    expect(mergeLatestRateLimit(limit(41), limit(50))?.remaining).toBe(41);
    expect(mergeLatestRateLimit(null, limit(41))?.remaining).toBe(41);
    expect(mergeLatestRateLimit(limit(41), null)?.remaining).toBe(41);
    expect(mergeLatestRateLimit(null, null)).toBeNull();
  });

  it('overview rate limit reflects the last spend, not the first', async () => {
    const { service } = setup(50, 43);
    const { overview } = await service.getReport(ref, { nowMs: FIXED_NOW });
    // Overview saw 50, core 43, trajectory 42, root listing 41.
    expect(overview.rateLimit?.remaining).toBe(41);
  });
});

describe('finding 14 — timeout and parallel overview', () => {
  it('a hung request times out once, without retries', async () => {
    let calls = 0;
    const hangingFetch = ((_url: string, init?: RequestInit) => {
      calls++;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        );
      });
    }) as unknown as typeof fetch;
    const client = new GitHubApiClient(hangingFetch);
    await expect(
      client.request('/repos/test/repo', z.object({}), { timeoutMs: 20 }),
    ).rejects.toMatchObject({ code: 'UNKNOWN' });
    expect(calls).toBe(1);
  });

  it('repository and languages are fetched in parallel', async () => {
    const { service, facts, languages } = setup();
    const order: string[] = [];
    fakeProvider.getRepository.mockImplementation(async () => {
      order.push('repo:start');
      await new Promise((r) => setTimeout(r, 20));
      order.push('repo:end');
      return result(facts, 50);
    });
    fakeProvider.getLanguages.mockImplementation(async () => {
      order.push('lang:start');
      await new Promise((r) => setTimeout(r, 20));
      order.push('lang:end');
      return result(languages, 50);
    });
    await service.getOverview(ref);
    expect(order.indexOf('lang:start')).toBeLessThan(order.indexOf('repo:end'));
  });

  it('fresh analysis request count is measured: 11 typical GitHub requests', async () => {
    const { service } = setup(50, 43);
    fakeProvider.getRootListing.mockResolvedValue(
      result({ entries: [{ path: 'package.json', type: 'file' }], truncated: false }, 41),
    );
    fakeProvider.getFileContent.mockResolvedValue(
      result(JSON.stringify({ dependencies: {} }), 40),
    );
    await service.getReport(ref, { nowMs: FIXED_NOW });
    // repo 1 + languages 1 + core 7 + commit_activity 1 +
    // root listing 1 + 1 manifest = 12 with a manifest,
    // 11 without. Worst case (5 manifests) = 16.
    expect(providerCallCount()).toBe(12);
  });
});
