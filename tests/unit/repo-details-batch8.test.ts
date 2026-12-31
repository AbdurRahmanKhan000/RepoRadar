// Batch 8 — repo-detail corrections (findings 32–38, Issue 10).
import { describe, expect, it, vi } from 'vitest';

import { distinctCommitters } from '../../src/analysis/metrics';
import { buildReport } from '../../src/analysis/scoring';
import { normalizeActivityData } from '../../src/domain/activity';
import {
  formatLanguagePercent,
  normalizeCachedFacts,
  normalizeCachedLanguages,
  repoRefId,
} from '../../src/domain/repository';
import { ProviderError } from '../../src/domain/repository';
import {
  EmptyResponseError,
  GitHubApiClient,
  linkHasNextPage,
} from '../../src/providers/github/client';
import {
  GitHubProvider,
  normalizeCiPresence,
  normalizeCommunityProfile,
  normalizeCommits,
  normalizeContributors,
  normalizeLanguages,
  normalizeRepository,
  truncatedFor,
} from '../../src/providers/github/provider';
import {
  GitHubCommunityProfileSchema,
  GitHubRepositorySchema,
} from '../../src/providers/github/schemas';
import { InMemoryKeyValueStore, SavedReposStore } from '../../src/storage/saved-repos';
import { FIXED_NOW, isoDaysAgo, makeActivity, makeFacts } from './scoring-fixtures';
import reactFixture from '../fixtures/github-repo-react.json';

const ref = { platform: 'github' as const, host: 'github.com', owner: 'OldOwner', repo: 'old-name' };
const AT = '2026-12-31T10:00:00.000Z';

function repoPayload(overrides: Record<string, unknown> = {}) {
  return GitHubRepositorySchema.parse({
    ...reactFixture,
    name: 'arkDrop',
    full_name: 'AbdurRahmanKhan000/arkDrop',
    html_url: 'https://github.com/AbdurRahmanKhan000/arkDrop',
    stargazers_count: 1,
    watchers_count: 1,
    subscribers_count: 0,
    forks_count: 0,
    open_issues_count: 0,
    default_branch: 'feature/drop-v2',
    disabled: false,
    is_template: false,
    size: 123,
    ...overrides,
  });
}

describe('finding 32 — watchers are subscribers, never the star alias', () => {
  it('arkDrop shape: stars 1, watchers_count 1, subscribers 0 → watchers 0', () => {
    const facts = normalizeRepository(repoPayload(), ref, AT);
    expect(facts.stars).toBe(1);
    expect(facts.watchers).toBe(0);
    expect(facts.watchersSource).toBe('subscribers_count');
  });

  it('absent subscribers_count is unknown, not stars', () => {
    const payload = repoPayload();
    delete (payload as Record<string, unknown>).subscribers_count;
    const facts = normalizeRepository(payload, ref, AT);
    expect(facts.watchers).toBeNull();
    expect(facts.watchersSource).toBe('unknown');
  });

  it('pre-Batch-8 cached watchers (star alias) demote to unknown', () => {
    const cached = { ...makeFacts({ stars: 500, watchers: 500 }) };
    delete (cached as Record<string, unknown>).watchersSource;
    expect(normalizeCachedFacts(cached)?.watchers).toBeNull();
    const proven = { ...makeFacts({ stars: 500, watchers: 7 }), watchersSource: 'subscribers_count' as const };
    expect(normalizeCachedFacts(proven)?.watchers).toBe(7);
  });
});

describe('finding 33 — language percentages sum to exactly 100.0', () => {
  it('largest-remainder allocation (thirds)', () => {
    const b = normalizeLanguages({ A: 1, B: 1, C: 1 }, AT);
    const percents = b.entries.map((e) => e.percent);
    expect(Math.round(percents.reduce((s, p) => s + p, 0) * 10) / 10).toBe(100);
    expect(percents).toEqual([33.4, 33.3, 33.3]);
  });

  it('arkDrop-shaped shares and a sub-tenth language', () => {
    const b = normalizeLanguages(
      { Rust: 4780, TypeScript: 4130, CSS: 880, Python: 130, NSIS: 60, Tiny: 4, Other: 16 },
      AT,
    );
    expect(Math.round(b.entries.reduce((s, e) => s + e.percent, 0) * 10) / 10).toBe(100);
    const tiny = b.entries.find((e) => e.name === 'Tiny');
    expect(tiny?.percent).toBe(0);
    expect(formatLanguagePercent(tiny as { bytes: number; percent: number })).toBe('<0.1%');
  });

  it('cached breakdowns are reallocated from bytes', () => {
    const cached = normalizeCachedLanguages({
      entries: [
        { name: 'A', bytes: 1, percent: 33.3 },
        { name: 'B', bytes: 1, percent: 33.3 },
        { name: 'C', bytes: 1, percent: 33.3 },
        { name: 'junk', bytes: -5, percent: 99 },
      ],
      totalBytes: 9999,
      fetchedAt: AT,
    });
    expect(cached?.totalBytes).toBe(3);
    expect(cached?.entries).toHaveLength(3);
    expect(Math.round((cached?.entries.reduce((s, e) => s + e.percent, 0) ?? 0) * 10) / 10).toBe(100);
  });
});

describe('finding 34 — CI requires a workflow file', () => {
  it('README/subdirectory in workflows is not CI', () => {
    expect(normalizeCiPresence([{ name: 'README.md', type: 'file' }])).toBe(false);
    expect(normalizeCiPresence([{ name: 'ci.yml', type: 'dir' }])).toBe(false);
    expect(normalizeCiPresence([{ name: 'notes.txt', type: 'file' }])).toBe(false);
  });
  it('.yml/.yaml files are CI (case-insensitive)', () => {
    expect(normalizeCiPresence([{ name: 'ci.yml', type: 'file' }])).toBe(true);
    expect(normalizeCiPresence([{ name: 'release.YAML', type: 'file' }])).toBe(true);
    expect(
      normalizeCiPresence([
        { name: 'README.md', type: 'file' },
        { name: 'test.yaml', type: 'file' },
      ]),
    ).toBe(true);
  });
});

describe('finding 35 — community profile validates per file', () => {
  it('one malformed entry unknowns only that signal', () => {
    const parsed = GitHubCommunityProfileSchema.parse({
      health_percentage: 50,
      files: {
        readme: { url: 'u', html_url: 'h' },
        license: null,
        contributing: 'yes-please',
        code_of_conduct: { url: 'u' },
        issue_template: null,
        // pull_request_template absent
      },
    });
    const profile = normalizeCommunityProfile(parsed);
    expect(profile.readme).toBe(true);
    expect(profile.license).toBe(false);
    expect(profile.contributing).toBeNull();
    expect(profile.codeOfConduct).toBeNull();
    expect(profile.issueTemplate).toBe(false);
    expect(profile.pullRequestTemplate).toBe(false);
  });

  it('cached profile keeps valid flags beside a malformed one', () => {
    const normalized = normalizeActivityData({
      communityProfile: { readme: true, license: 'yes', contributing: false },
      fetchedAt: AT,
    });
    expect(normalized.communityProfile?.readme).toBe(true);
    expect(normalized.communityProfile?.license).toBeNull();
    expect(normalized.communityProfile?.contributing).toBe(false);
  });
});

describe('finding 36 — canonical identity', () => {
  it('owner/name/id come from full_name, not the opened URL', () => {
    const facts = normalizeRepository(repoPayload(), ref, AT);
    expect(facts.owner).toBe('AbdurRahmanKhan000');
    expect(facts.name).toBe('arkDrop');
    expect(facts.id).toBe('github:abdurrahmankhan000/arkdrop');
  });

  it('repoRefId is case-insensitive', () => {
    expect(repoRefId(ref)).toBe('github:oldowner/old-name');
    expect(repoRefId({ ...ref, owner: 'OLDOWNER', repo: 'OLD-NAME' })).toBe(repoRefId(ref));
  });

  it('saved entries dedupe across case and remove across case', async () => {
    const kv = new InMemoryKeyValueStore();
    const store = new SavedReposStore(kv);
    const base = {
      owner: 'AbdurRahmanKhan000', repo: 'arkDrop', overallScore: 59.3, grade: 'D' as const,
      coverage: 80, confidence: 'medium' as const, fetchedAt: AT, savedAt: AT,
    };
    await store.add({ ...base, repoId: 'github:AbdurRahmanKhan000/arkDrop' });
    const again = await store.add({ ...base, repoId: 'github:abdurrahmankhan000/arkdrop' });
    expect(again).toEqual({ ok: true, added: false });
    expect(await store.load()).toHaveLength(1);
    expect(await store.isSaved('github:ABDURRAHMANKHAN000/ARKDROP')).toBe(true);
    expect(await store.remove('github:AbdurRahmanKhan000/ArkDrop')).toBe(true);
    expect(await store.load()).toHaveLength(0);
  });
});

describe('finding 37 — empty/disabled/template/NOASSERTION/branch/counts/dates', () => {
  it('disabled, template, size and slash branch are carried verbatim', () => {
    const facts = normalizeRepository(
      repoPayload({ disabled: true, is_template: true, size: 0, pushed_at: null }),
      ref,
      AT,
    );
    expect(facts.disabled).toBe(true);
    expect(facts.isTemplate).toBe(true);
    expect(facts.sizeKb).toBe(0);
    expect(facts.defaultBranch).toBe('feature/drop-v2');
    const report = buildReport(facts, makeActivity(), { nowMs: FIXED_NOW, evidence: [] });
    expect(report.observations.caution.join(' ')).toContain('Disabled on GitHub');
    expect(report.observations.caution.join(' ')).toContain('Empty repository');
    expect(report.observations.good.join(' ')).toContain('Template repository');
  });

  it('NOASSERTION is not a licence badge', () => {
    const facts = normalizeRepository(
      repoPayload({ license: { key: 'other', name: 'Other', spdx_id: 'NOASSERTION' } }),
      ref,
      AT,
    );
    expect(facts.licenseSpdxId).toBeNull();
  });

  it('schema rejects negative/fractional counts and bad dates', () => {
    for (const bad of [
      { stargazers_count: -1 },
      { forks_count: 1.5 },
      { subscribers_count: -2 },
      { created_at: 'not-a-date' },
      { pushed_at: 'yesterday-ish' },
      { default_branch: '' },
      { full_name: 'noslash' },
    ]) {
      expect(GitHubRepositorySchema.safeParse({ ...reactFixture, ...bad }).success).toBe(false);
    }
  });

  it('empty-repo 409/204 map to empty samples, not failures', async () => {
    const conflict = new ProviderError('UNKNOWN', 'Git Repository is empty', { status: 409 });
    const client = {
      request: vi.fn(async () => {
        throw conflict;
      }),
    };
    const provider = new GitHubProvider(client as never);
    expect((await provider.getCommits(ref)).data).toEqual([]);
    expect((await provider.getContributors(ref)).data).toEqual([]);
    expect((await provider.getRootListing(ref)).data).toEqual({ entries: [], truncated: false });
    expect((await provider.getCiPresence(ref)).data).toBe(false);
    expect((await provider.getCommitActivity(ref)).data).toEqual([]);

    const emptyClient = {
      request: vi.fn(async () => {
        throw new EmptyResponseError(
          { limit: 60, remaining: 59, resetAtMs: null, retryAfterMs: null, source: 'test' },
          null,
          AT,
        );
      }),
    };
    const provider2 = new GitHubProvider(emptyClient as never);
    expect((await provider2.getContributors(ref)).data).toEqual([]);
  });

  it('client surfaces 204 as EmptyResponseError', async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 204 }));
    const client = new GitHubApiClient(fetchFn as never);
    await expect(client.request('/repos/a/b/contributors', GitHubRepositorySchema)).rejects.toBeInstanceOf(
      EmptyResponseError,
    );
  });
});

describe('finding 38 — author/committer, bots/anonymous, Link truncation', () => {
  it('author and committer identity/date stay separate', () => {
    const [commit] = normalizeCommits([
      {
        sha: 'abc',
        author: { login: 'alice' },
        committer: { login: 'web-flow' },
        commit: {
          author: { date: isoDaysAgo(80) },
          committer: { date: isoDaysAgo(1) },
        },
      },
    ] as never);
    expect(commit?.authorLogin).toBe('alice');
    expect(commit?.committerLogin).toBe('web-flow');
    expect(commit?.authoredAt).toBe(isoDaysAgo(80));
    expect(commit?.committedAt).toBe(isoDaysAgo(1));
    // Distinct authors use author date: alice authored 80d ago,
    // inside 90d but outside 30d — committer date must not pull
    // her into the 30-day window.
    expect(distinctCommitters([commit as never], 90, FIXED_NOW)).toBe(1);
    expect(distinctCommitters([commit as never], 30, FIXED_NOW)).toBe(0);
  });

  it('unlinked author is never replaced by the committer', () => {
    const [commit] = normalizeCommits([
      {
        sha: 'abc',
        author: null,
        committer: { login: 'bob' },
        commit: { author: { date: isoDaysAgo(1) }, committer: { date: isoDaysAgo(1) } },
      },
    ] as never);
    expect(commit?.authorLogin).toBeNull();
    expect(distinctCommitters([commit as never], 90, FIXED_NOW)).toBe(0);
  });

  it('bots are labelled and anonymous exclusion is noted', () => {
    const contributors = normalizeContributors([
      { login: 'dependabot[bot]', contributions: 50, type: 'Bot' },
      { login: 'alice', contributions: 50, type: 'User' },
    ] as never);
    expect(contributors[0]?.isBot).toBe(true);
    expect(contributors[1]?.isBot).toBe(false);
    const report = buildReport(
      makeFacts(),
      makeActivity({ contributors, commits: [{ sha: 'x', authorLogin: null, committedAt: isoDaysAgo(1) }] }),
      { nowMs: FIXED_NOW, evidence: [] },
    );
    expect(report.sampleNotes.join(' ')).toContain('1 bot account');
    expect(report.sampleNotes.join(' ')).toContain('Anonymous contributors are not included');
    expect(report.sampleNotes.join(' ')).toContain('no linked author account');
  });

  it('Link header decides truncation; full page without next is complete', () => {
    expect(linkHasNextPage('<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=5>; rel="last"')).toBe(true);
    expect(linkHasNextPage('<https://api.github.com/x?page=1>; rel="prev"')).toBe(false);
    expect(linkHasNextPage(null)).toBeNull();
    expect(truncatedFor(false, 100, 100)).toBe(false);
    expect(truncatedFor(true, 20, 100)).toBe(true);
    expect(truncatedFor(null, 100, 100)).toBe(true);
    expect(truncatedFor(null, 99, 100)).toBe(false);
  });

  it('provider uses Link truth over the full-page heuristic', async () => {
    const page = Array.from({ length: 100 }, (_, i) => ({
      login: `dev${i}`, contributions: 1, type: 'User',
    }));
    const client = {
      request: vi.fn(async () => ({
        data: page, etag: null, rateLimit: null, notModified: false,
        fetchedAt: AT, hasNextPage: false,
      })),
    };
    const provider = new GitHubProvider(client as never);
    const res = await provider.getContributors(ref);
    expect(res.data).toHaveLength(100);
    expect(res.truncated).toBe(false);
  });
});
