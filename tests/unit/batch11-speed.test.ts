// Batch 11 — chart-adjacent speed/reliability proofs:
//  (a) first-score path is two latency waves (overview -> one
//      core wave), secondary stages overlap core when budget
//      headroom is provable;
//  (b) core launch cap respects reported remaining budget;
//  (c) cache: batched reads + legacy full-storage scan once;
//  (d) panel watchdog/race guards.
import { describe, expect, it, vi } from 'vitest';

import { ProviderError, type RepoRef } from '../../src/domain/repository';
import { ACTIVITY_CONCURRENCY, RepositoryService } from '../../src/services/repository-service';
import { ChromeStorageCache, InMemoryCache } from '../../src/storage/cache';
import { ANALYSIS_WATCHDOG_MS, isSameRepo, shouldWatchdogError } from '../../src/shared/panel-guards';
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
const limit = (remaining: number) => ({
  limit: 60, remaining, resetAtMs: FIXED_NOW + 3_600_000, retryAfterMs: null, retryAtMs: null, source: 'test',
});
const delayed = <T,>(ms: number, data: T, remaining = 50) => () =>
  new Promise((resolve) =>
    setTimeout(
      () => resolve({ data, etag: null, rateLimit: limit(remaining), notModified: false, fetchedAt }),
      ms,
    ),
  );

function setupLatency(ms: number, remaining = 50) {
  const { facts, activity } = activeRepo();
  const languages = { entries: [{ name: 'TypeScript', bytes: 100, percent: 100 }], totalBytes: 100, fetchedAt };
  for (const m of Object.values(fakeProvider)) {
    if (typeof m === 'function' && 'mockReset' in m) (m as { mockReset: () => void }).mockReset();
  }
  fakeProvider.getRepository.mockImplementation(delayed(ms, facts, remaining));
  fakeProvider.getLanguages.mockImplementation(delayed(ms, languages, remaining));
  fakeProvider.getContributors.mockImplementation(delayed(ms, activity.contributors, remaining - 7));
  fakeProvider.getCommits.mockImplementation(delayed(ms, activity.commits, remaining - 7));
  fakeProvider.getReleases.mockImplementation(delayed(ms, activity.releases, remaining - 7));
  fakeProvider.getIssues.mockImplementation(delayed(ms, activity.issues, remaining - 7));
  fakeProvider.getPulls.mockImplementation(delayed(ms, activity.pulls, remaining - 7));
  fakeProvider.getCommunityProfile.mockImplementation(delayed(ms, activity.communityProfile, remaining - 7));
  fakeProvider.getCiPresence.mockImplementation(delayed(ms, true, remaining - 7));
  fakeProvider.getCommitActivity.mockImplementation(
    delayed(ms, Array.from({ length: 52 }, (_, i) => ({ week: 1_700_000_000 + i * 604_800, total: 10, days: [0,0,0,0,0,0,0] })), remaining - 8),
  );
  fakeProvider.getRootListing.mockImplementation(delayed(ms, { entries: [], truncated: false }, remaining - 9));
  return new RepositoryService(new InMemoryCache());
}

describe('Batch 11 speed — latency waves', () => {
  it('core concurrency covers all 7 endpoints in one wave', () => {
    expect(ACTIVITY_CONCURRENCY).toBeGreaterThanOrEqual(7);
  });

  it('first score = overview wave + one core wave; secondaries overlap core', async () => {
    // 100ms per request. Before Batch 11: overview 100 + core
    // two waves 200 = 300ms to first score, +100 secondary =
    // 400ms total. Now: 200ms first score, ~200ms total.
    const service = setupLatency(100, 50);
    const stages: { stage: string; at: number }[] = [];
    const started = Date.now();
    await service.getReport(ref, {
      nowMs: FIXED_NOW,
      onStage: (stage) => stages.push({ stage, at: Date.now() - started }),
    });
    const core = stages.find((s) => s.stage === 'core');
    expect(core).toBeDefined();
    expect(core?.at).toBeLessThan(280);
    expect(Date.now() - started).toBeLessThan(320);
    expect(stages.map((s) => s.stage)).toContain('complete');
  });

  it('launch cap respects a small reported remaining budget', async () => {
    const service = setupLatency(5, 4);
    let inFlight = 0;
    let maxInFlight = 0;
    const { activity } = activeRepo();
    const tracked = <T,>(data: T) => async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      return { data, etag: null, rateLimit: limit(0), notModified: false, fetchedAt };
    };
    fakeProvider.getContributors.mockImplementation(tracked(activity.contributors));
    fakeProvider.getCommits.mockImplementation(tracked(activity.commits));
    fakeProvider.getReleases.mockImplementation(tracked(activity.releases));
    fakeProvider.getIssues.mockImplementation(tracked(activity.issues));
    fakeProvider.getPulls.mockImplementation(tracked(activity.pulls));
    fakeProvider.getCommunityProfile.mockImplementation(tracked(activity.communityProfile));
    fakeProvider.getCiPresence.mockImplementation(tracked(true));
    const { activity: result } = await service.getReport(ref, { nowMs: FIXED_NOW });
    // Remaining was 4 after overview: never more than 4 in flight,
    // and the unlaunched endpoints defer honestly.
    expect(maxInFlight).toBeLessThanOrEqual(4);
    const deferred = Object.values(result.errors).filter((e) =>
      e?.message.includes('deferred to save GitHub budget'),
    );
    expect(deferred.length).toBeGreaterThan(0);
  });

  it('no early secondary launch without provable headroom', async () => {
    // Remaining 12 after overview: trajectory headroom is
    // provable (12 >= 7+3) so it may overlap core, but supply
    // headroom is not (12 < 7+8): root listing must wait for
    // core and then defer on the post-core budget.
    const service = setupLatency(30, 12);
    const order: string[] = [];
    const origCore = fakeProvider.getCommits.getMockImplementation();
    fakeProvider.getCommits.mockImplementation(async () => {
      const r = await (origCore as () => Promise<unknown>)();
      order.push('core-done');
      return r;
    });
    fakeProvider.getRootListing.mockImplementation(async () => {
      order.push('supply-start');
      return { data: { entries: [], truncated: false }, etag: null, rateLimit: limit(4), notModified: false, fetchedAt };
    });
    const { supplyChain } = await service.getReport(ref, { nowMs: FIXED_NOW });
    // Supply deferred on post-core remaining (5 < 8): root
    // listing never fired at all, let alone early.
    expect(order).not.toContain('supply-start');
    expect(supplyChain.deferred).toBe(true);
  });
});

describe('Batch 11 early-secondary isolation', () => {
  it('early trajectory rate-limit never defers the core stage', async () => {
    const service = setupLatency(1, 50);
    fakeProvider.getCommitActivity.mockRejectedValue(
      new ProviderError('RATE_LIMITED', 'rate limited', { status: 403 }),
    );
    const { activity } = await service.getReport(ref, { nowMs: FIXED_NOW });
    expect(fakeProvider.getContributors).toHaveBeenCalledTimes(1);
    expect(activity.contributors).not.toBeNull();
    expect(activity.errors.contributors).toBeUndefined();
  });
});

describe('Batch 11 cache — batched reads, one legacy scan', () => {
  it('getManyWithTtl aligns results and TTLs', async () => {
    const cache = new InMemoryCache();
    await cache.set('a', { value: 1, fetchedAt, etag: null });
    const [a, b] = await cache.getManyWithTtl([
      { key: 'a', ttlMs: 60_000 },
      { key: 'missing', ttlMs: 60_000 },
    ], FIXED_NOW);
    expect(a?.entry.value).toBe(1);
    expect(b).toBeNull();
  });

  it('Chrome cache scans full storage once across many misses', async () => {
    const store: Record<string, unknown> = {
      'reporadar:cache:v1:github:Test/Repo:repo': { value: { legacy: true }, fetchedAt, etag: null },
    };
    let fullScans = 0;
    const get = vi.fn(async (keys: string | string[] | null) => {
      if (keys === null) {
        fullScans++;
        return { ...store };
      }
      const list = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(list.filter((k) => k in store).map((k) => [k, store[k]]));
    });
    vi.stubGlobal('browser', {
      storage: {
        local: {
          get,
          set: vi.fn(async (obj: Record<string, unknown>) => Object.assign(store, obj)),
          remove: vi.fn(async (k: string) => { delete store[k]; }),
        },
      },
    });
    try {
      const cache = new ChromeStorageCache();
      // Legacy mixed-case entry migrates on first read.
      const migrated = await cache.get('reporadar:cache:v1:github:test/repo:repo');
      expect(migrated?.entry.value).toEqual({ legacy: true });
      // Many further misses: no more full scans.
      for (let i = 0; i < 8; i++) {
        expect(await cache.get(`reporadar:cache:v1:github:test/repo${i}:activity`)).toBeNull();
      }
      const many = await cache.getManyWithTtl([
        { key: 'reporadar:cache:v1:github:test/repo:repo', ttlMs: 60_000 },
        { key: 'reporadar:cache:v1:github:test/repo:languages', ttlMs: 60_000 },
      ], FIXED_NOW);
      expect(many[0]?.entry.value).toEqual({ legacy: true });
      expect(many[1]).toBeNull();
      expect(fullScans).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Batch 11 panel guards', () => {
  it('watchdog only replaces a still-loading panel', () => {
    expect(ANALYSIS_WATCHDOG_MS).toBeGreaterThanOrEqual(60_000);
    expect(shouldWatchdogError('loading')).toBe(true);
    expect(shouldWatchdogError('ready')).toBe(false);
    expect(shouldWatchdogError('idle')).toBe(false);
    expect(shouldWatchdogError('error')).toBe(false);
  });
  it('same-repo check is case-insensitive and null-safe', () => {
    expect(isSameRepo({ owner: 'A', repo: 'B' }, { owner: 'a', repo: 'b' })).toBe(true);
    expect(isSameRepo({ owner: 'a', repo: 'b' }, { owner: 'a', repo: 'c' })).toBe(false);
    expect(isSameRepo(null, { owner: 'a', repo: 'b' })).toBe(false);
  });
});
