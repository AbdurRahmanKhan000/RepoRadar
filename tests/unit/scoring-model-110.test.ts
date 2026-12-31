import { describe, expect, it } from 'vitest';

import { confidenceFor } from '../../src/analysis/confidence';
import { calendarMonthsSince } from '../../src/analysis/metrics';
import { CATEGORIES } from '../../src/analysis/model-v1';
import {
  SIGNAL_SOURCES,
  buildReport,
  coverageFor,
  coverageRawFor,
  gradeFor,
  overallFor,
  overallRawFor,
  scoreCategories,
} from '../../src/analysis/scoring';
import type { SignalScore } from '../../src/domain/report';
import { FIXED_NOW, activeRepo, archivedRepo, makeActivity, makeFacts } from './scoring-fixtures';

/** Every model signal at `score`, with per-key overrides. */
function allSignals(
  score: number,
  overrides: Record<string, number | null> = {},
): SignalScore[] {
  return CATEGORIES.flatMap((category) =>
    category.signals.map((key) => {
      const value = key in overrides ? (overrides[key] as number | null) : score;
      return { key, label: key, score: value, value, detail: '' };
    }),
  );
}

describe('model 1.1.0 — signal-weighted overall (finding 15)', () => {
  it('audit example: 1 of 7 docs signals at 100, everything else 50 → 50.8, not 55.0', () => {
    const signals = allSignals(50, {
      readme: 100,
      license: null,
      contributing: null,
      codeOfConduct: null,
      issueTemplate: null,
      prTemplate: null,
      ci: null,
    });
    // Available weight 0.9 + 0.1/7 = 0.914285… → coverage 91.4%.
    expect(coverageFor(signals)).toBe(91.4);
    // (50 × 0.9 + 100 × 0.1/7) / (0.9 + 0.1/7) = 50.78… → 50.8.
    // Model 1.0.0 renormalised the docs category (mean 100) at its
    // full 10% weight and produced 55.0.
    expect(overallFor(signals)).toBe(50.8);
    // Category display score stays the mean of available signals.
    const docs = scoreCategories(signals).find((c) => c.key === 'docs');
    expect(docs?.score).toBe(100);
    expect(docs?.status).toBe('partial');
  });

  it('arkDrop-like fixture: complete categories, issues unknown → 59.4 unchanged', () => {
    // Owner screenshot 2026-12-30: Maintenance 99.6, Community 15,
    // Issue & PR unknown, Release 99.5, Docs 42.9, Adoption 3.8,
    // coverage 80%, overall 59.4. Every available category was
    // complete, so signal weighting changes nothing here — the
    // inflated Maintenance/Release values are formula saturation
    // on a 4-day-old repo, not a weighting bug.
    const perCategory: Record<string, number | null> = {
      maintenance: 99.6,
      community: 15,
      issues: null,
      releases: 99.5,
      docs: 42.9,
      adoption: 3.8,
    };
    const signals = CATEGORIES.flatMap((category) =>
      category.signals.map((key) => {
        const value = perCategory[category.key] as number | null;
        return { key, label: key, score: value, value, detail: '' };
      }),
    );
    expect(coverageFor(signals)).toBe(80);
    expect(overallFor(signals)).toBe(59.4);
  });

  it('overall and coverage share the available-signal denominator', () => {
    const signals = allSignals(80, { stars: null, forks: null });
    expect(coverageRawFor(signals)).toBeCloseTo(90, 10);
    expect(overallRawFor(signals)).toBeCloseTo(80, 10);
  });
});

describe('model 1.1.0 — missing signal is unavailable (finding 16)', () => {
  it('a signal removed from the list lowers coverage', () => {
    const signals = allSignals(50).filter((s) => s.key !== 'readme');
    // Docs signal weight = 0.1/7 ≈ 1.43% → coverage 98.6, not 100.
    expect(coverageFor(signals)).toBe(98.6);
    const docs = scoreCategories(signals).find((c) => c.key === 'docs');
    expect(docs?.status).toBe('partial');
    expect(docs?.signals.find((s) => s.key === 'readme')?.score).toBeNull();
  });
});

describe('model 1.1.0 — thresholds on unrounded values (finding 17)', () => {
  it('coverage 39.96 is provisional although it displays as 40.0', () => {
    expect(confidenceFor(39.96, false)).toEqual({ confidence: 'low', provisional: true });
    expect(confidenceFor(40, false).provisional).toBe(false);
    expect(confidenceFor(84.96, false).confidence).toBe('medium');
    expect(confidenceFor(64.96, false).confidence).toBe('low');
  });

  it('unrounded 89.95 displays 90.0 but grades B', () => {
    expect(gradeFor(89.95)).toBe('B');
    expect(gradeFor(90)).toBe('A');
    const signals = allSignals(89.95);
    expect(overallFor(signals)).toBe(90);
    expect(gradeFor(overallRawFor(signals))).toBe('B');
  });
});

describe('model 1.1.0 — evidence sources and observed-at (finding 18)', () => {
  it('stars/forks cite the repo endpoint, never "unknown"', () => {
    expect(SIGNAL_SOURCES.stars).toBe('GET /repos/{owner}/{repo}');
    expect(SIGNAL_SOURCES.forks).toBe('GET /repos/{owner}/{repo}');
    for (const category of CATEGORIES) {
      for (const key of category.signals) {
        expect(SIGNAL_SOURCES[key], key).toBeTruthy();
      }
    }
  });

  it('repo-metadata signals are observed at facts.fetchedAt, activity signals at activity.fetchedAt', () => {
    const { facts, activity } = activeRepo();
    const report = buildReport(
      { ...facts, fetchedAt: '2026-11-13T10:00:00Z' },
      { ...activity, fetchedAt: '2026-11-13T11:00:00Z' },
      { nowMs: FIXED_NOW, evidence: [] },
    );
    const byKey = new Map(report.evidence.map((e) => [e.key, e]));
    expect(byKey.get('signal:stars')?.observedAt).toBe('2026-11-13T10:00:00Z');
    expect(byKey.get('signal:forks')?.observedAt).toBe('2026-11-13T10:00:00Z');
    expect(byKey.get('signal:daysSincePush')?.observedAt).toBe('2026-11-13T10:00:00Z');
    expect(byKey.get('signal:recentCommits')?.observedAt).toBe('2026-11-13T11:00:00Z');
    expect(report.evidence.every((e) => e.source !== 'unknown')).toBe(true);
    expect(report.scoreModelVersion).toBe('1.1.0');
  });
});

describe('model 1.1.0 — sample-cap bias stated exactly (finding 19)', () => {
  it('full pages carry their bias; wording says "may", not "is"', () => {
    const { facts, activity } = activeRepo();
    const report = buildReport(
      facts,
      {
        ...activity,
        truncated: { contributors: true, commits: false, releases: false, issues: true, pulls: true },
      },
      { nowMs: FIXED_NOW, evidence: [] },
    );
    const byKey = new Map(report.evidence.map((e) => [e.key, e]));
    expect(byKey.get('signal:issueClosureRatio')?.limitation).toContain(
      'recent issues are disproportionately still open',
    );
    expect(byKey.get('signal:prMergeRatio')?.limitation).toContain('decided pull requests only');
    expect(byKey.get('signal:concentration')?.limitation).toContain(
      'top-100 contributors only; if more contributors exist, the top share is overstated',
    );
    expect(report.sampleNotes).toContain(
      'Contributor sample returned a full page — there may be more beyond it, so the sample may not represent the whole repository.',
    );
  });

  it('no bias limitation when samples are complete', () => {
    const { facts, activity } = activeRepo();
    const report = buildReport(facts, activity, { nowMs: FIXED_NOW, evidence: [] });
    const byKey = new Map(report.evidence.map((e) => [e.key, e]));
    expect(byKey.get('signal:issueClosureRatio')?.limitation).toBeUndefined();
    // Batch 8: anonymous/bot limitation is always stated; the
    // sample-cap bias note must be absent when complete.
    expect(byKey.get('signal:concentration')?.limitation).toContain('excludes anonymous');
    expect(byKey.get('signal:concentration')?.limitation).not.toContain('top-100');
  });
});

describe('model 1.1.0 — observation denominators (finding 32)', () => {
  it('PR merge observation divides by decided pull requests and says so', () => {
    const { facts, activity } = activeRepo(); // 15 merged, 5 closed unmerged → 75%
    const report = buildReport(facts, activity, { nowMs: FIXED_NOW, evidence: [] });
    expect(report.observations.good).toContain(
      '75% of decided sampled pull requests were merged (open pull requests excluded).',
    );
  });

  it('all-docs observation lists the code of conduct', () => {
    const { facts, activity } = activeRepo();
    const report = buildReport(facts, activity, { nowMs: FIXED_NOW, evidence: [] });
    expect(report.observations.good).toContain(
      'README, license, contributing guide, code of conduct, issue and pull request templates, and CI workflows are all present.',
    );
  });

  it('release age uses calendar months, not days/30', () => {
    const { facts, activity } = archivedRepo(); // latest release 800 days before 2026-11-13
    const report = buildReport(facts, activity, { nowMs: FIXED_NOW, evidence: [] });
    // 2024-09-04 → 2026-11-13 is 26 full calendar months;
    // days/30 would overstate it as 27.
    expect(report.observations.caution).toContain('No release in 26 calendar months.');
  });

  it('calendarMonthsSince counts full calendar months', () => {
    const jan31 = Date.parse('2026-01-31T12:00:00Z');
    expect(calendarMonthsSince('2026-01-31T12:00:00Z', Date.parse('2026-02-28T12:00:00Z'))).toBe(0);
    expect(calendarMonthsSince('2026-01-15T12:00:00Z', Date.parse('2026-03-15T12:00:00Z'))).toBe(2);
    expect(calendarMonthsSince('2026-01-15T12:00:00Z', Date.parse('2026-03-14T12:00:00Z'))).toBe(1);
    expect(calendarMonthsSince('not-a-date', jan31)).toBeNull();
    expect(calendarMonthsSince(null, jan31)).toBeNull();
  });

  it('missing evidence still lowers coverage instead of scoring 0', () => {
    const report = buildReport(makeFacts({ pushedAt: null }), makeActivity({ commits: null }), {
      nowMs: FIXED_NOW,
      evidence: [],
    });
    const byKey = new Map(report.evidence.map((e) => [e.key, e]));
    expect(byKey.get('signal:recentCommits')?.limitation).toContain('lowered coverage');
    expect(report.coverage).toBeLessThan(100);
  });
});
