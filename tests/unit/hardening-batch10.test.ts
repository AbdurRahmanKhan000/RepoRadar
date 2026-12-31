// Batch 10 — final hardening: Markdown escaping, compare Best
// rules, saved-entry validation, supply-chain model/diagnostics.

import { describe, expect, it } from 'vitest';
import { buildReport } from '../../src/analysis/scoring';
import { buildCompareRows, type CompareEntry } from '../../src/compare/compare';
import type { OverviewResult } from '../../src/domain/repository';
import { compareToMarkdown, mdText, reportToMarkdown } from '../../src/export/markdown';
import {
  InMemoryKeyValueStore,
  SavedReposStore,
  sanitizeSavedRepoEntry,
  SAVED_REPOS_STORAGE_KEY,
} from '../../src/storage/saved-repos';
import { unknownSupplyChain } from '../../src/supply-chain/service';
import { activeRepo, archivedRepo, FIXED_NOW, makeFacts } from './scoring-fixtures';

function makeEntry(
  facts: ReturnType<typeof makeFacts>,
  activity: ReturnType<typeof activeRepo>['activity'],
): CompareEntry {
  const report = buildReport(facts, activity, { nowMs: FIXED_NOW, evidence: [] });
  const overview: OverviewResult = {
    ref: { platform: 'github', host: 'github.com', owner: facts.owner, repo: facts.name },
    facts,
    languages: null,
    languagesError: null,
    liveError: null,
    evidence: [],
    rateLimit: null,
    fromCache: false,
    stale: false,
    fetchedAt: new Date(FIXED_NOW).toISOString(),
  };
  return { repoId: report.repoId, overview, report, activity };
}

describe('mdText escaping', () => {
  it('escapes pipes, brackets, backticks and collapses newlines', () => {
    expect(mdText('a|b')).toBe('a\\|b');
    expect(mdText('x [link](evil) `code`')).toBe('x \\[link\\](evil) \\`code\\`');
    expect(mdText('line1\nline2\r\nline3')).toBe('line1 line2 line3');
    expect(mdText('back\\slash')).toBe('back\\\\slash');
  });

  it('report export cannot be broken by a hostile description or name', () => {
    const { facts, activity } = activeRepo();
    const hostile = {
      ...facts,
      fullName: 'evil|repo\n# Injected heading',
      description: 'desc | with pipes\n- fake list item [x](javascript:alert(1))',
      htmlUrl: 'javascript:alert(1)',
    };
    const report = buildReport(hostile, activity, { nowMs: FIXED_NOW, evidence: [] });
    const entry = makeEntry(hostile, activity);
    const md = reportToMarkdown(entry.overview, report, activity);
    expect(md).not.toContain('\n# Injected heading');
    expect(md).toContain('evil\\|repo # Injected heading');
    expect(md).toContain('\\[x\\](javascript:alert(1))');
    expect(md).not.toContain('Repository: [');
    // Category table rows still have exactly 3 cells.
    for (const line of md.split('\n').filter((l) => l.startsWith('| '))) {
      expect(line.split(/(?<!\\)\|/).length).toBe(5);
    }
  });

  it('compare export escapes names in the table header', () => {
    const a = activeRepo();
    const b = archivedRepo();
    const entries = [
      makeEntry({ ...a.facts, fullName: 'a|b' }, a.activity),
      makeEntry(b.facts, b.activity),
    ];
    const md = compareToMarkdown(entries);
    expect(md).toContain('a\\|b');
    const header = md.split('\n').find((l) => l.startsWith('| Metric |')) as string;
    expect(header.split(/(?<!\\)\|/).length).toBe(5);
  });
});

describe('compare Best rules (Batch 10)', () => {
  it('never marks Best with a single entry', () => {
    const a = activeRepo();
    const rows = buildCompareRows([makeEntry(a.facts, a.activity)]);
    expect(rows.every((r) => r.best.every((b) => !b))).toBe(true);
  });

  it('never marks Best when only one value is available', () => {
    const a = activeRepo();
    const b = archivedRepo();
    const entryA = makeEntry(a.facts, a.activity);
    const entryB = makeEntry(b.facts, { ...b.activity, issues: null });
    const closure = buildCompareRows([entryA, entryB]).find((r) => r.key === 'issueClosure');
    expect(closure?.values[1]).toBeNull();
    expect(closure?.best).toEqual([false, false]);
  });

  it('contributor cap tie at 100 truncated marks no winner', () => {
    const a = activeRepo();
    const mk = (truncated: boolean, count: number) => {
      const activity = {
        ...a.activity,
        contributors: Array.from({ length: count }, (_, i) => ({
          login: `dev${i}`,
          contributions: 1,
        })),
        truncated: { ...a.activity.truncated, contributors: truncated },
      };
      return makeEntry(a.facts, activity);
    };
    const capped = buildCompareRows([mk(true, 100), mk(true, 100)]).find(
      (r) => r.key === 'contributors',
    );
    expect(capped?.values).toEqual([100, 100]);
    expect(capped?.best).toEqual([false, false]);
    // A clear (uncapped) winner still wins.
    const clear = buildCompareRows([mk(false, 100), mk(false, 50)]).find(
      (r) => r.key === 'contributors',
    );
    expect(clear?.best).toEqual([true, false]);
  });
});

describe('saved-entry validation (Batch 10)', () => {
  const good = {
    repoId: 'github:Test/Repo',
    owner: 'Test',
    repo: 'Repo',
    overallScore: 88.5,
    grade: 'B',
    coverage: 92,
    confidence: 'high',
    fetchedAt: '2026-12-31T00:00:00Z',
    savedAt: '2026-12-31T01:00:00Z',
  };

  it('accepts a valid entry and normalises identity', () => {
    expect(sanitizeSavedRepoEntry(good)?.repoId).toBe('github:test/repo');
  });

  it('repairs a repoId that disagrees with owner/repo', () => {
    expect(sanitizeSavedRepoEntry({ ...good, repoId: 'github:other/thing' })?.repoId).toBe(
      'github:test/repo',
    );
  });

  it('drops out-of-range scores, arbitrary grade/confidence, bad dates', () => {
    expect(sanitizeSavedRepoEntry({ ...good, overallScore: 150 })).toBeNull();
    expect(sanitizeSavedRepoEntry({ ...good, overallScore: Number.NaN })).toBeNull();
    expect(sanitizeSavedRepoEntry({ ...good, grade: 'S+' })).toBeNull();
    expect(sanitizeSavedRepoEntry({ ...good, confidence: 'certain' })).toBeNull();
    expect(sanitizeSavedRepoEntry({ ...good, coverage: -5 })).toBeNull();
    expect(sanitizeSavedRepoEntry({ ...good, savedAt: 'not a date' })).toBeNull();
    expect(sanitizeSavedRepoEntry({ ...good, owner: 'a/b' })).toBeNull();
    expect(sanitizeSavedRepoEntry('junk')).toBeNull();
    expect(sanitizeSavedRepoEntry(null)).toBeNull();
  });

  it('load drops invalid entries, dedupes, and caps at 50 newest', async () => {
    const kv = new InMemoryKeyValueStore();
    const many = Array.from({ length: 55 }, (_, i) => ({
      ...good,
      repoId: `github:owner${i}/repo${i}`,
      owner: `owner${i}`,
      repo: `repo${i}`,
      savedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    }));
    await kv.set({
      [SAVED_REPOS_STORAGE_KEY]: [...many, { ...good, overallScore: 999 }, good, good],
    });
    const loaded = await new SavedReposStore(kv).load();
    expect(loaded).toHaveLength(50);
    expect(loaded.some((e) => e.repoId === 'github:test/repo')).toBe(true);
    expect(new Set(loaded.map((e) => e.repoId)).size).toBe(50);
  });

  it('add rejects an invalid entry instead of storing it', async () => {
    const store = new SavedReposStore(new InMemoryKeyValueStore());
    await expect(
      store.add({ ...good, grade: 'Z' } as never),
    ).rejects.toThrow(TypeError);
    expect(await store.load()).toEqual([]);
  });
});

describe('supply-chain model version surfaced (Batch 10)', () => {
  it('unknown results carry the risk model version', () => {
    expect(unknownSupplyChain('2026-12-31T00:00:00Z', null).modelVersion).toBe('1.1.0');
  });
});
