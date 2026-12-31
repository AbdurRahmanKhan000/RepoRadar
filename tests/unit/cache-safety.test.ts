import { describe, expect, it, vi } from 'vitest';

import { normalizeActivityData } from '../../src/domain/activity';
import { ProviderError, type RepoRef } from '../../src/domain/repository';
import { NotModifiedError } from '../../src/providers/github/client';
import { RepositoryService } from '../../src/services/repository-service';
import {
  CORE_TTL_MS,
  InMemoryCache,
  cacheKeyForActivity,
  cacheKeyForRepo,
  cacheKeyForSupplyChain,
} from '../../src/storage/cache';
import { unknownSupplyChain } from '../../src/supply-chain/service';
import { FIXED_NOW, activeRepo } from './scoring-fixtures';

// Batch 2 — cache safety. Same registry-stub pattern as
// report-service.test.ts.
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

const ref: RepoRef = { platform: 'github', host: 'github.com', owner: 'Test', repo: 'Repo' };
const rateLimit = { limit: 60, remaining: 50, resetAtMs: null, retryAfterMs: null, source: 'test' };

function fetchResult<T>(data: T, fetchedAt = new Date().toISOString()) {
  return { data, etag: null, rateLimit, notModified: false, fetchedAt };
}

const activityEndpoints = [
  'getContributors', 'getCommits', 'getReleases', 'getIssues',
  'getPulls', 'getCommunityProfile', 'getCiPresence', 'getCommitActivity',
] as const;

function setup() {
  const { facts, activity } = activeRepo();
  for (const fn of Object.values(fakeProvider)) {
    if (typeof fn === 'function' && 'mockReset' in fn) (fn as ReturnType<typeof vi.fn>).mockReset();
  }
  fakeProvider.getRepository.mockResolvedValue(fetchResult(facts));
  fakeProvider.getLanguages.mockResolvedValue(
    fetchResult({ entries: [{ name: 'TypeScript', bytes: 100, percent: 100 }], totalBytes: 100, fetchedAt: new Date().toISOString() }),
  );
  fakeProvider.getContributors.mockResolvedValue(fetchResult(activity.contributors));
  fakeProvider.getCommits.mockResolvedValue(fetchResult(activity.commits));
  fakeProvider.getReleases.mockResolvedValue(fetchResult(activity.releases));
  fakeProvider.getIssues.mockResolvedValue(fetchResult(activity.issues));
  fakeProvider.getPulls.mockResolvedValue(fetchResult(activity.pulls));
  fakeProvider.getCommunityProfile.mockResolvedValue(fetchResult(activity.communityProfile));
  fakeProvider.getCiPresence.mockResolvedValue(fetchResult(activity.ciWorkflowsPresent));
  fakeProvider.getCommitActivity.mockResolvedValue(fetchResult(activity.commitActivity));
  fakeProvider.getRootListing.mockResolvedValue(fetchResult({ entries: [], truncated: false }));
  fakeProvider.getFileContent.mockRejectedValue(new ProviderError('NOT_FOUND', 'no file'));
  const cache = new InMemoryCache();
  return { cache, service: new RepositoryService(cache), facts, activity };
}

function failAllActivity() {
  for (const name of activityEndpoints) {
    fakeProvider[name].mockRejectedValue(new ProviderError('RATE_LIMITED', 'rate limited', { status: 403 }));
  }
}

describe('cache keys and freshness (finding 9)', () => {
  it('lowercases owner/repo so case variants share one entry', () => {
    expect(cacheKeyForRepo('github', 'AbdurRahmanKhan000', 'arkDrop')).toBe(
      cacheKeyForRepo('github', 'abdurrahmankhan000', 'arkdrop'),
    );
  });

  it('migrates a mixed-case entry to the lowercase key on read', async () => {
    const cache = new InMemoryCache();
    const old = new Date(Date.now() - 1000).toISOString();
    await cache.set('reporadar:cache:v1:github:AbdurRahmanKhan000/arkDrop:repo', {
      value: { stars: 1 }, fetchedAt: old, etag: null,
    });
    const found = await cache.get(cacheKeyForRepo('github', 'abdurrahmankhan000', 'arkdrop'));
    expect(found?.entry.value).toEqual({ stars: 1 });
    // The legacy key is gone: reading it now migrates back only
    // if it still existed — instead the lowercase entry serves it.
    const again = await cache.get(cacheKeyForRepo('github', 'ABDURRAHMANKHAN000', 'ARKDROP'));
    expect(again?.entry.value).toEqual({ stars: 1 });
  });

  it('treats unparseable and future fetchedAt as stale, never fresh', async () => {
    const cache = new InMemoryCache();
    await cache.set('bad', { value: 1, fetchedAt: 'not-a-date', etag: null });
    expect((await cache.getWithTtl('bad', CORE_TTL_MS))?.stale).toBe(true);
    await cache.set('future', {
      value: 1, fetchedAt: new Date(Date.now() + 60_000).toISOString(), etag: null,
    });
    expect((await cache.getWithTtl('future', CORE_TTL_MS))?.stale).toBe(true);
  });

  it('rejects malformed stored entries as no cache', async () => {
    const cache = new InMemoryCache();
    await cache.set('raw', 'just-a-string' as never);
    expect(await cache.get('raw')).toBeNull();
    await cache.set('noval', { fetchedAt: new Date().toISOString(), etag: null } as never);
    expect(await cache.get('noval')).toBeNull();
  });
});

describe('normalizeActivityData shape validation (finding 40)', () => {
  it('drops invalid records and nulls wrong-typed samples', () => {
    const normalized = normalizeActivityData({
      contributors: [{ login: 'a', contributions: 3 }, { login: 7, contributions: 'x' }, 'junk'],
      commits: 'not-an-array',
      releases: [{ tagName: 'v1', publishedAt: null }, { tagName: 2 }],
      issues: [{ number: 1, state: 'weird', createdAt: 'x', closedAt: null, isPullRequest: false }],
      communityProfile: { readme: 'yes' },
      ciWorkflowsPresent: 'yes',
      commitActivity: [{ week: 1, total: 2, days: [1, 'x'] }, { week: 2, total: 3, days: [1] }],
      truncated: { contributors: 'yes', commits: true },
      errors: { commits: { code: 'X', message: 'm' }, issues: 'junk' },
      fetchedAt: 'garbage',
    });
    expect(normalized.contributors).toEqual([{ login: 'a', contributions: 3 }]);
    expect(normalized.commits).toBeNull();
    expect(normalized.releases).toEqual([{ tagName: 'v1', publishedAt: null }]);
    expect(normalized.issues).toEqual([]);
    // Batch 8: per-file validation — malformed flag is unknown
    // for that signal only, not all-or-nothing null.
    expect(normalized.communityProfile?.readme).toBeNull();
    expect(normalized.ciWorkflowsPresent).toBeNull();
    expect(normalized.commitActivity).toEqual([{ week: 2, total: 3, days: [1] }]);
    expect(normalized.truncated.contributors).toBe(false);
    expect(normalized.truncated.commits).toBe(true);
    expect(Object.keys(normalized.errors)).toEqual(['commits']);
    expect(normalized.fetchedAt).toBe(new Date(0).toISOString());
  });

  it('survives non-object cache values', () => {
    for (const junk of [null, undefined, 42, 'x', []]) {
      const normalized = normalizeActivityData(junk);
      expect(normalized.contributors).toBeNull();
      expect(normalized.errors).toEqual({});
    }
  });
});

describe('activity cache safety (findings 6, 7)', () => {
  it('does not cache an all-failed activity; the next open retries', async () => {
    const { cache, service } = setup();
    failAllActivity();
    const first = await service.getReport(ref, { nowMs: FIXED_NOW });
    expect(first.activity.contributors).toBeNull();
    expect(await cache.get(cacheKeyForActivity('github', 'test', 'repo'))).toBeNull();
    await service.getReport(ref, { nowMs: FIXED_NOW });
    expect(fakeProvider.getContributors).toHaveBeenCalledTimes(2);
  });

  it('force-refresh failure returns stale cached activity, cache untouched', async () => {
    const { cache, service, activity } = setup();
    const old = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    await cache.set(cacheKeyForActivity('github', 'test', 'repo'), {
      value: { ...activity, fetchedAt: old }, fetchedAt: old, etag: null,
    });
    failAllActivity();
    const result = await service.getReport(ref, { nowMs: FIXED_NOW, forceRefresh: true });
    expect(result.activity.contributors).toEqual(activity.contributors);
    expect(result.activity.fetchedAt).toBe(old);
    expect(result.activityErrors.contributors?.code).toBe('RATE_LIMITED');
    const entry = await cache.get(cacheKeyForActivity('github', 'test', 'repo'));
    expect(entry?.entry.fetchedAt).toBe(old);
  });

  it('partial failure merges cached sample and does not overwrite cache', async () => {
    const { cache, service, activity } = setup();
    const old = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    const cachedActivity = { ...activity, contributors: [{ login: 'cached-lead', contributions: 99 }], fetchedAt: old };
    await cache.set(cacheKeyForActivity('github', 'test', 'repo'), {
      value: cachedActivity, fetchedAt: old, etag: null,
    });
    fakeProvider.getContributors.mockRejectedValue(new ProviderError('NETWORK_ERROR', 'offline'));
    const result = await service.getReport(ref, { nowMs: FIXED_NOW });
    expect(result.activity.contributors).toEqual([{ login: 'cached-lead', contributions: 99 }]);
    expect(result.activity.commits).toEqual(activity.commits);
    expect(result.activity.fetchedAt).toBe(old);
    const entry = await cache.get<{ contributors: unknown }>(cacheKeyForActivity('github', 'test', 'repo'));
    expect(entry?.entry.fetchedAt).toBe(old);
  });

  it('drops a poisoned all-null activity entry instead of serving it fresh', async () => {
    const { cache, service, activity } = setup();
    const now = new Date().toISOString();
    await cache.set(cacheKeyForActivity('github', 'test', 'repo'), {
      value: {
        contributors: null, commits: null, releases: null, issues: null, pulls: null,
        communityProfile: null, ciWorkflowsPresent: null, commitActivity: null,
        truncated: { contributors: false, commits: false, releases: false, issues: false, pulls: false },
        errors: { contributors: { code: 'RATE_LIMITED', message: 'x', status: 403, detail: null, rateLimit: null } },
        fetchedAt: now,
      },
      fetchedAt: now, etag: null,
    });
    const result = await service.getReport(ref, { nowMs: FIXED_NOW });
    expect(result.activity.contributors).toEqual(activity.contributors);
    expect(fakeProvider.getContributors).toHaveBeenCalledTimes(1);
  });
});

describe('supply-chain cache safety (findings 6, 7)', () => {
  const good = {
    status: 'no-manifest', manifests: [], dependencies: [], vulnerabilities: [],
    riskScore: null, riskLabel: null, depsScanned: 0, vulnerableDeps: 0,
    totalVulnerabilities: 0, abandonedDeps: null, hasLockfile: false,
    truncated: false, error: null, fetchedAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
  } as const;

  it('does not cache an unknown result; the next open retries', async () => {
    const { cache, service } = setup();
    fakeProvider.getRootListing.mockRejectedValue(new ProviderError('RATE_LIMITED', 'limited', { status: 403 }));
    const data = await service.getSupplyChain(ref, {}, Date.now());
    expect(data.status).toBe('unknown');
    expect(await cache.get(cacheKeyForSupplyChain('github', 'test', 'repo'))).toBeNull();
  });

  it('failure returns previous good result and keeps its cache entry', async () => {
    const { cache, service } = setup();
    await cache.set(cacheKeyForSupplyChain('github', 'test', 'repo'), {
      value: good, fetchedAt: good.fetchedAt, etag: null,
    });
    fakeProvider.getRootListing.mockRejectedValue(new ProviderError('RATE_LIMITED', 'limited', { status: 403 }));
    const data = await service.getSupplyChain(ref, { forceRefresh: true }, Date.now());
    expect(data.status).toBe('no-manifest');
    expect(data.fetchedAt).toBe(good.fetchedAt);
    const entry = await cache.get(cacheKeyForSupplyChain('github', 'test', 'repo'));
    expect(entry?.entry.fetchedAt).toBe(good.fetchedAt);
  });

  it('a cached unknown is not served fresh; it is replaced by a live check', async () => {
    const { cache, service } = setup();
    const now = new Date().toISOString();
    await cache.set(cacheKeyForSupplyChain('github', 'test', 'repo'), {
      value: unknownSupplyChain(now, null), fetchedAt: now, etag: null,
    });
    const data = await service.getSupplyChain(ref, {}, Date.now());
    expect(data.status).toBe('no-manifest');
    expect(fakeProvider.getRootListing).toHaveBeenCalledTimes(1);
  });
});

describe('overview cache safety (findings 7, 8)', () => {
  it('force-refresh failure returns stale cached facts labelled stale', async () => {
    const { cache, service, facts } = setup();
    const old = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    await cache.set(cacheKeyForRepo('github', 'test', 'repo'), {
      value: { ...facts, fetchedAt: old }, fetchedAt: old, etag: null,
    });
    fakeProvider.getRepository.mockRejectedValue(new ProviderError('RATE_LIMITED', 'limited', { status: 403 }));
    const result = await service.getOverview(ref, { forceRefresh: true });
    expect(result.stale).toBe(true);
    expect(result.facts.stars).toBe(facts.stars);
    expect(result.liveError?.code).toBe('RATE_LIMITED');
  });

  it('304 refreshes fetchedAt, clears stale, and the next open is cache-served', async () => {
    const { cache, service, facts } = setup();
    const old = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    await cache.set(cacheKeyForRepo('github', 'test', 'repo'), {
      value: { ...facts, fetchedAt: old }, fetchedAt: old, etag: '"repo-etag"',
    });
    await cache.set('reporadar:cache:v1:github:test/repo:languages', {
      value: { entries: [], totalBytes: 0, fetchedAt: old }, fetchedAt: old, etag: '"lang-etag"',
    });
    const revalidatedAt = new Date().toISOString();
    fakeProvider.getRepository.mockRejectedValue(
      new NotModifiedError(rateLimit, '"repo-etag"', revalidatedAt),
    );
    fakeProvider.getLanguages.mockRejectedValue(
      new NotModifiedError(rateLimit, '"lang-etag"', revalidatedAt),
    );
    const result = await service.getOverview(ref);
    expect(result.stale).toBe(false);
    expect(result.facts.fetchedAt).toBe(revalidatedAt);
    const entry = await cache.get(cacheKeyForRepo('github', 'test', 'repo'));
    expect(entry?.entry.fetchedAt).toBe(revalidatedAt);
    const second = await service.getOverview(ref);
    expect(second.fromCache).toBe(true);
    expect(fakeProvider.getRepository).toHaveBeenCalledTimes(1);
    expect(fakeProvider.getLanguages).toHaveBeenCalledTimes(1);
  });
});
