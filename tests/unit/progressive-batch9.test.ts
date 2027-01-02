// Batch 9 — progressive rendering, performance staging,
// formatters, message guards, verdict qualifier wording.
import { describe, expect, it, vi } from 'vitest';

import { buildVerdict, type VerdictInput } from '../../src/analysis/verdict';
import type { RepoRef } from '../../src/domain/repository';
import {
  isAnalysisStageMessage,
  isAnalyzeRequest,
  isExtensionMessage,
  isLastRepoRecord,
} from '../../src/messaging/messages';
import { RepositoryService } from '../../src/services/repository-service';
import {
  formatCompareValue,
  formatCount,
  formatDate,
  formatEvidenceValue,
  formatSavedScore,
  gradeBoundaryNote,
} from '../../src/shared/format';
import { InMemoryCache } from '../../src/storage/cache';
import { FIXED_NOW, activeRepo } from './scoring-fixtures';

describe('format — messy values', () => {
  it('counts never render 1000.0k / NaN / null', () => {
    expect(formatCount(999)).toBe('999');
    expect(formatCount(1000)).toBe('1k');
    expect(formatCount(999_949)).toBe('999.9k');
    expect(formatCount(999_950)).toBe('1M');
    expect(formatCount(1_500_000)).toBe('1.5M');
    expect(formatCount(null)).toBe('unknown');
    expect(formatCount(Number.NaN)).toBe('unknown');
    expect(formatCount(Number.POSITIVE_INFINITY)).toBe('unknown');
  });
  it('dates never render Invalid Date', () => {
    expect(formatDate(null)).toBe('unknown');
    expect(formatDate('not-a-date')).toBe('unknown');
    expect(formatDate('2026-12-31T00:00:00Z')).toContain('2026');
  });
  it('evidence/compare/saved values are honest', () => {
    expect(formatEvidenceValue(null)).toBe('Unknown');
    expect(formatEvidenceValue(Number.NaN)).toBe('Unknown');
    expect(formatEvidenceValue(true)).toBe('Yes');
    expect(formatCompareValue('confidence', 'high')).toBe('High');
    expect(formatCompareValue('coverage', 79.25)).toBe('79.3%');
    expect(formatCompareValue('overall', null)).toBe('—');
    expect(formatSavedScore(59.3, null)).toBe('59.3');
    expect(formatSavedScore(59.3, 'D')).toBe('59.3 · D');
    expect(formatSavedScore(null, 'D')).toBe('Not enough data');
  });
  it('grade boundary footnote only when display crosses', () => {
    expect(gradeBoundaryNote(90, 89.95, 'B')).toContain('unrounded');
    expect(gradeBoundaryNote(90, 90.04, 'A')).toBeNull();
    expect(gradeBoundaryNote(59.3, 59.31, 'D')).toBeNull();
  });
});

describe('message guards', () => {
  it('accepts valid, rejects malformed', () => {
    expect(isExtensionMessage({ type: 'TEST_CONNECTION' })).toBe(true);
    expect(isExtensionMessage({ type: 'NOPE' })).toBe(false);
    expect(isExtensionMessage(null)).toBe(false);
    expect(isAnalyzeRequest({ type: 'ANALYZE_REPOSITORY', owner: 'a', repo: 'b' })).toBe(true);
    expect(isAnalyzeRequest({ type: 'ANALYZE_REPOSITORY', owner: '', repo: 'b' })).toBe(false);
    expect(isAnalyzeRequest({ type: 'ANALYZE_REPOSITORY', owner: 'a' })).toBe(false);
    expect(
      isAnalysisStageMessage({
        type: 'ANALYSIS_STAGE',
        requestId: 'r1',
        repoId: 'a/b',
        stage: 'core',
        result: {
          overview: {},
          report: {},
          activity: {},
          trajectory: {},
          supplyChain: {},
          verdict: {},
        },
      }),
    ).toBe(true);
    expect(
      isAnalysisStageMessage({ type: 'ANALYSIS_STAGE', requestId: 'r1', stage: 'bogus', result: {} }),
    ).toBe(false);
    expect(isLastRepoRecord({ owner: 'a', repo: 'b', url: 'u', detectedAt: 't' })).toBe(true);
    expect(isLastRepoRecord({ owner: 'a' })).toBe(false);
  });
});

function verdictBase(overrides: Partial<VerdictInput> = {}): VerdictInput {
  return {
    overallScore: 59.3,
    overallScoreRaw: 59.3,
    grade: 'D',
    coverage: 80,
    coverageRaw: 80,
    confidence: 'medium',
    provisional: false,
    archived: false,
    daysSincePush: 2,
    daysSinceLatestRelease: 3,
    hasEverReleased: true,
    releasesKnown: true,
    medianOpenIssueAgeDays: null,
    trajectory: 'insufficient',
    supplyChain: {
      status: 'ok',
      riskLabel: 'elevated',
      criticalCount: 0,
      highCount: 0,
      possibleCriticalCount: 0,
      possibleHighCount: 0,
      devCriticalCount: 0,
      devHighCount: 0,
      devPossibleCriticalCount: 1,
      devPossibleHighCount: 0,
      totalVulnerabilities: 23,
      depsScanned: 14,
      depsChecked: 14,
    },
    unknownCategories: [],
    ...overrides,
  };
}

describe('verdict — possible+dev qualifier (owner arkDrop)', () => {
  it('reason carries possible/range AND development qualifiers', () => {
    const v = buildVerdict(verdictBase());
    expect(v.label).toBe('caution');
    const text = v.reasons.map((r) => r.text).join(' ');
    expect(text).toContain('development dependencies');
    expect(text).toContain('possible only');
    expect(text).toContain('range allows a vulnerable version');
    expect(text).toContain('installed version was not confirmed');
  });
  it('provisional verdict also surfaces the qualifier', () => {
    const v = buildVerdict(
      verdictBase({ provisional: true, overallScore: null, overallScoreRaw: null, grade: null, coverage: 30, coverageRaw: 30 }),
    );
    expect(v.reasons.map((r) => r.text).join(' ')).toContain('possible only');
  });
});

// --- Progressive staging with stubbed latency ---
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
const rateLimit = { limit: 60, remaining: 50, resetAtMs: null, retryAfterMs: null, source: 'test' };
const delayed = <T,>(ms: number, data: T) =>
  new Promise((resolve) =>
    setTimeout(
      () =>
        resolve({
          data,
          etag: null,
          rateLimit,
          notModified: false,
          fetchedAt: new Date(FIXED_NOW).toISOString(),
        }),
      ms,
    ),
  );

describe('progressive stages', () => {
  it('core score emits before slow trajectory/supply resolve; timings recorded', async () => {
    const { facts, activity } = activeRepo();
    const languages = {
      entries: [{ name: 'TypeScript', bytes: 100, percent: 100 }],
      totalBytes: 100,
      fetchedAt: new Date(FIXED_NOW).toISOString(),
    };
    fakeProvider.getRepository.mockResolvedValue(await delayed(0, facts));
    fakeProvider.getLanguages.mockResolvedValue(await delayed(0, languages));
    fakeProvider.getContributors.mockResolvedValue(await delayed(0, activity.contributors));
    fakeProvider.getCommits.mockResolvedValue(await delayed(0, activity.commits));
    fakeProvider.getReleases.mockResolvedValue(await delayed(0, activity.releases));
    fakeProvider.getIssues.mockResolvedValue(await delayed(0, activity.issues));
    fakeProvider.getPulls.mockResolvedValue(await delayed(0, activity.pulls));
    fakeProvider.getCommunityProfile.mockResolvedValue(await delayed(0, activity.communityProfile));
    fakeProvider.getCiPresence.mockResolvedValue(await delayed(0, true));
    // Secondary stages are slow: core must not wait for them.
    fakeProvider.getCommitActivity.mockImplementation(() => delayed(120, null));
    fakeProvider.getRootListing.mockImplementation(() =>
      delayed(120, { entries: [], truncated: false }),
    );

    const stages: { stage: string; at: number; verdict: string; pending: boolean }[] = [];
    const started = Date.now();
    const service = new RepositoryService(new InMemoryCache());
    const final = await service.getReport(ref, {
      nowMs: FIXED_NOW,
      onStage: (stage, result) =>
        stages.push({
          stage,
          at: Date.now() - started,
          verdict: result.verdict.label,
          pending:
            result.trajectory.pending === true || result.supplyChain.pending === true,
        }),
    });
    const names = stages.map((s) => s.stage);
    expect(names[0]).toBe('core');
    expect(names).toContain('trajectory');
    expect(names).toContain('supplyChain');
    expect(names[names.length - 1]).toBe('complete');
    const core = stages.find((s) => s.stage === 'core') as (typeof stages)[number];
    // Core rendered well before the 120ms secondary stages.
    expect(core.at).toBeLessThan(100);
    expect(core.pending).toBe(true);
    // Never "Use it" while sections are pending.
    expect(core.verdict).not.toBe('use');
    // Concurrent secondaries: total is ~one 120ms stage, not two.
    expect(Date.now() - started).toBeLessThan(220);
    expect(final.timings.coreMs).not.toBeNull();
    expect(final.timings.trajectoryMs).toBeGreaterThanOrEqual(100);
    expect(final.timings.supplyChainMs).toBeGreaterThanOrEqual(100);
    expect(final.timings.totalMs).not.toBeNull();
    expect(final.trajectory.pending).toBeUndefined();
    expect(final.supplyChain.pending).toBeUndefined();
  });

  it('golden stage sequence: cold core→trajectory→supplyChain→complete, warm cached first', async () => {
    const { facts, activity } = activeRepo();
    const languages = {
      entries: [{ name: 'TypeScript', bytes: 100, percent: 100 }],
      totalBytes: 100,
      fetchedAt: new Date(FIXED_NOW).toISOString(),
    };
    fakeProvider.getRepository.mockImplementation(() => delayed(0, facts));
    fakeProvider.getLanguages.mockImplementation(() => delayed(0, languages));
    fakeProvider.getContributors.mockImplementation(() => delayed(0, activity.contributors));
    fakeProvider.getCommits.mockImplementation(() => delayed(0, activity.commits));
    fakeProvider.getReleases.mockImplementation(() => delayed(0, activity.releases));
    fakeProvider.getIssues.mockImplementation(() => delayed(0, activity.issues));
    fakeProvider.getPulls.mockImplementation(() => delayed(0, activity.pulls));
    fakeProvider.getCommunityProfile.mockImplementation(() =>
      delayed(0, activity.communityProfile),
    );
    fakeProvider.getCiPresence.mockImplementation(() => delayed(0, true));
    // Deterministic secondary order: trajectory lands before supply.
    fakeProvider.getCommitActivity.mockImplementation(() => delayed(5, null));
    fakeProvider.getRootListing.mockImplementation(() =>
      delayed(40, { entries: [], truncated: false }),
    );

    const service = new RepositoryService(new InMemoryCache());
    const cold: string[] = [];
    await service.getReport(ref, { nowMs: FIXED_NOW, onStage: (s) => cold.push(s) });
    expect(cold).toEqual(['core', 'trajectory', 'supplyChain', 'complete']);

    const warm: string[] = [];
    await service.getReport(ref, { nowMs: FIXED_NOW, onStage: (s) => warm.push(s) });
    expect(warm).toEqual(['cached', 'core', 'trajectory', 'supplyChain', 'complete']);
  });

  it('cached stage paints first on a warm cache', async () => {
    const service = new RepositoryService(new InMemoryCache());
    await service.getReport(ref, { nowMs: FIXED_NOW });
    const names: string[] = [];
    await service.getReport(ref, {
      nowMs: FIXED_NOW,
      onStage: (stage) => names.push(stage),
    });
    expect(names[0]).toBe('cached');
    expect(names).toContain('core');
    expect(names[names.length - 1]).toBe('complete');
  });
});
