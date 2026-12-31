// 0.3.0 — trajectory: regression, momentum, classification,
// forecast, and release cadence. All dates relative to FIXED_NOW.

import { describe, expect, it } from 'vitest';

import {
  analyzeTrajectory,
  classificationLabel,
  leastSquares,
  releaseCadence,
  slopeWords,
} from '../../src/analysis/trajectory';
import type { CommitActivitySample, ReleaseSample } from '../../src/domain/activity';
import { FIXED_NOW, isoDaysAgo, releaseSamples } from './scoring-fixtures';

function weeks(totals: number[]): CommitActivitySample[] {
  // Last week is the most recent COMPLETE week (started 7 days
  // before FIXED_NOW, so it has fully elapsed). A week starting
  // at FIXED_NOW would be the partial current week and Batch 6
  // excludes it from every calculation.
  return totals.map((total, i) => ({
    week: Math.floor((FIXED_NOW - (totals.length - i) * 7 * 86_400_000) / 1000),
    total,
    days: [total, 0, 0, 0, 0, 0, 0],
  }));
}

function risingWeeks(): CommitActivitySample[] {
  // Accelerating activity: 20 weeks at 2, 12 at 5, 12 at 12,
  // 8 at 40. Slope ≈ +0.69, momentum = 40/26 ≈ 1.54 — Growing
  // needs slope > +0.5 AND momentum > 1.2; a plain linear ramp
  // (2, 3, 4, …) only reaches momentum ≈ 1.13, so it would be
  // Stable, not Growing.
  const totals = [...Array.from({ length: 20 }, () => 2), ...Array.from({ length: 12 }, () => 5), ...Array.from({ length: 12 }, () => 12), ...Array.from({ length: 8 }, () => 40)];
  return weeks(totals);
}

function fallingWeeks(): CommitActivitySample[] {
  return weeks(Array.from({ length: 52 }, (_, i) => 60 - i));
}

function flatWeeks(): CommitActivitySample[] {
  return weeks(Array.from({ length: 52 }, () => 10));
}

describe('leastSquares', () => {
  it('recovers the slope of a linear series', () => {
    const { slope, intercept } = leastSquares([2, 4, 6, 8, 10]);
    expect(slope).toBeCloseTo(2, 6);
    expect(intercept).toBeCloseTo(2, 6);
  });
  it('returns slope 0 for a flat series', () => {
    expect(leastSquares([5, 5, 5, 5]).slope).toBe(0);
  });
});

describe('analyzeTrajectory', () => {
  it('classifies a rising repo as Growing with a forecast', () => {
    const result = analyzeTrajectory(risingWeeks(), [], FIXED_NOW);
    expect(result.status).toBe('ok');
    expect(result.classification).toBe('growing');
    expect(result.slope).toBeCloseTo(0.69, 1);
    expect(result.momentum).toBeCloseTo(1.54, 1);
    // Display safety: the rounded values must print as clean
    // decimals, never 0.6940000000000001 (the old
    // Math.round(v*100)/100 leaked float noise into the UI).
    expect(String(result.slope)).toBe('0.69');
    expect(String(result.momentum)).toBe('1.54');
    // Level 40 + slope 0.69 × 12 weeks ≈ 48.3.
    expect(result.forecastWeekly).toBeCloseTo(48.3, 0);
    expect(result.weeksUsed).toBe(52);
    expect(result.trendLine).toHaveLength(52);
  });
  it('classifies a falling repo as Declining', () => {
    const result = analyzeTrajectory(fallingWeeks(), [], FIXED_NOW);
    expect(result.classification).toBe('declining');
    expect(result.slope).toBeCloseTo(-1, 1);
    expect(result.forecastWeekly).toBeGreaterThanOrEqual(0);
  });
  it('classifies a flat repo as Stable', () => {
    const result = analyzeTrajectory(flatWeeks(), [], FIXED_NOW);
    expect(result.classification).toBe('stable');
    expect(result.slope).toBeCloseTo(0, 6);
    expect(result.momentum).toBeCloseTo(1, 6);
    expect(result.forecastWeekly).toBeCloseTo(10, 0);
  });
  it('returns unknown when the stats endpoint was unavailable', () => {
    const result = analyzeTrajectory(null, [], FIXED_NOW);
    expect(result.status).toBe('unknown');
    expect(result.classification).toBe('unknown');
    expect(result.slope).toBeNull();
    expect(result.forecastWeekly).toBeNull();
  });
  it('returns unknown for undefined weeks — a pre-0.3.0 cache entry', () => {
    // Cache entries written by 0.2.x have no commitActivity key:
    // undefined, not null. A strict `=== null` guard let that
    // fall through to `weeks.map` and crash the whole report.
    const result = analyzeTrajectory(undefined, [], FIXED_NOW);
    expect(result.status).toBe('unknown');
    expect(result.classification).toBe('unknown');
    expect(result.weeks).toEqual([]);
  });
  it('returns insufficient with fewer than 12 weeks', () => {
    const result = analyzeTrajectory(weeks([5, 6, 7, 8, 9, 10]), [], FIXED_NOW);
    expect(result.status).toBe('insufficient');
    expect(result.classification).toBe('insufficient');
  });
  it('returns insufficient when every week is zero', () => {
    const result = analyzeTrajectory(weeks(Array.from({ length: 52 }, () => 0)), [], FIXED_NOW);
    expect(result.status).toBe('insufficient');
    expect(result.classification).toBe('insufficient');
  });
  it('clamps the forecast at zero for a steep decline', () => {
    // 60 commits a week falling to 0: level is ~1.5, slope −1 →
    // forecast would be negative without the clamp.
    const result = analyzeTrajectory(fallingWeeks(), [], FIXED_NOW);
    expect(result.forecastWeekly).toBeGreaterThanOrEqual(0);
  });
  it('reports restarted activity with momentum null, never Infinity', () => {
    // Genuine restart: early activity, long silence, recent
    // resumption. (48 zero weeks then activity would be a young
    // repo — short-history, tested below.)
    const totals = [
      ...Array.from({ length: 8 }, () => 5),
      ...Array.from({ length: 40 }, () => 0),
      5, 5, 5, 5,
    ];
    const result = analyzeTrajectory(weeks(totals), [], FIXED_NOW);
    expect(result.momentum).toBeNull();
    expect(result.restarted).toBe(true);
    // Serialisable safely: no Infinity anywhere in the result.
    expect(JSON.stringify(result)).not.toContain('Infinity');
    expect(Number.isFinite(result.forecastWeekly ?? NaN)).toBe(true);
  });
  it('excludes the partial current week from every calculation', () => {
    // 52 complete flat weeks at 10, plus a partial current week
    // with 0 so far (it is only Tuesday). Including it would
    // drag level/momentum down; excluding it keeps Stable, 10.
    const complete = weeks(Array.from({ length: 52 }, () => 10));
    const partial: CommitActivitySample = {
      week: Math.floor((FIXED_NOW - 2 * 86_400_000) / 1000),
      total: 0,
      days: [0, 0, 0, 0, 0, 0, 0],
    };
    const result = analyzeTrajectory([...complete, partial], [], FIXED_NOW);
    expect(result.classification).toBe('stable');
    expect(result.weeksUsed).toBe(52);
    expect(result.level).toBe(10);
    expect(result.momentum).toBe(1);
    expect(result.forecastWeekly).toBe(10);
    // Charted, flagged, and not fitted.
    expect(result.weeks).toHaveLength(53);
    expect(result.weeks[52]).toMatchObject({ total: 0, partial: true });
    expect(result.trendLine[52]).toBeNull();
    expect(result.weeks.slice(0, 52).every((w) => !w.partial)).toBe(true);
  });
  it('a huge partial week cannot manufacture growth', () => {
    const complete = weeks(Array.from({ length: 52 }, () => 10));
    const partial: CommitActivitySample = {
      week: Math.floor((FIXED_NOW - 86_400_000) / 1000),
      total: 500,
      days: [500, 0, 0, 0, 0, 0, 0],
    };
    const result = analyzeTrajectory([...complete, partial], [], FIXED_NOW);
    expect(result.classification).toBe('stable');
    expect(result.slope).toBe(0);
  });
  it('sanitises unsorted, duplicate, negative, NaN and future weeks', () => {
    const clean = weeks(Array.from({ length: 52 }, () => 10));
    const messy: CommitActivitySample[] = [
      ...[...clean].reverse(),
      // Duplicate of the newest complete week with a smaller
      // total: deduped, largest kept, never summed.
      { ...(clean[51] as CommitActivitySample), total: 3 },
      { week: Math.floor((FIXED_NOW + 7 * 86_400_000) / 1000), total: 999, days: [] },
      { week: Number.NaN, total: 5, days: [] },
      { week: 1_700_000_000, total: Number.NaN, days: [] },
      { week: -5, total: 5, days: [] },
    ];
    const result = analyzeTrajectory(messy, [], FIXED_NOW);
    expect(result.classification).toBe('stable');
    expect(result.weeksUsed).toBe(52);
    expect(result.level).toBe(10);
    expect(result.weeks.map((w) => w.week)).toEqual(
      [...result.weeks.map((w) => w.week)].sort((a, b) => a - b),
    );
  });
  it('clamps negative totals to zero instead of trending below zero', () => {
    const totals = [...Array.from({ length: 48 }, () => 10), -5, -5, -5, -5];
    const result = analyzeTrajectory(weeks(totals), [], FIXED_NOW);
    expect(result.level).toBe(0);
    expect(result.weeks.every((w) => w.total >= 0)).toBe(true);
  });
  it('insufficient reason distinguishes too-few from no-activity', () => {
    const few = analyzeTrajectory(weeks([5, 6, 7]), [], FIXED_NOW);
    expect(few.insufficientReason).toBe('too-few-weeks');
    expect(few.weeksUsed).toBe(3);
    const zero = analyzeTrajectory(weeks(Array.from({ length: 52 }, () => 0)), [], FIXED_NOW);
    expect(zero.insufficientReason).toBe('no-activity');
    expect(zero.weeksUsed).toBe(52);
    const unknown = analyzeTrajectory(null, [], FIXED_NOW);
    expect(unknown.insufficientReason).toBeNull();
    expect(unknown.restarted).toBe(false);
  });
  it('young repo (arkDrop-shaped) gets no classification or forecast', () => {
    // Owner's arkDrop, 2026-12-31: 24 commits in the last
    // 2 complete weeks, ~50 pre-repo zero weeks. Old code said
    // "Stable — roughly flat" with a 6.6/week forecast from
    // regression over the zeros plus one spike.
    const totals = [...Array.from({ length: 50 }, () => 0), 12, 12];
    const result = analyzeTrajectory(weeks(totals), [], FIXED_NOW);
    expect(result.status).toBe('insufficient');
    expect(result.classification).toBe('insufficient');
    expect(result.insufficientReason).toBe('short-history');
    expect(result.activeWeeks).toBe(2);
    expect(result.historySpanWeeks).toBe(2);
    expect(result.slope).toBeNull();
    expect(result.forecastWeekly).toBeNull();
    expect(result.momentum).toBeNull();
  });
  it('sparse activity over a long span is still short-history', () => {
    const totals = Array.from({ length: 52 }, () => 0);
    totals[0] = 5;
    totals[51] = 5;
    const result = analyzeTrajectory(weeks(totals), [], FIXED_NOW);
    expect(result.insufficientReason).toBe('short-history');
    expect(result.activeWeeks).toBe(2);
    expect(result.historySpanWeeks).toBe(52);
  });
  it('history spanning 12+ weeks with 6+ active weeks is measured', () => {
    const totals = [
      ...Array.from({ length: 40 }, () => 0),
      ...Array.from({ length: 12 }, () => 5),
    ];
    const result = analyzeTrajectory(weeks(totals), [], FIXED_NOW);
    expect(result.status).toBe('ok');
    expect(result.activeWeeks).toBe(12);
    expect(result.historySpanWeeks).toBe(12);
  });
  it('12 weeks including the partial week is only 11 complete — insufficient', () => {
    const complete = weeks(Array.from({ length: 11 }, () => 10));
    const partial: CommitActivitySample = {
      week: Math.floor((FIXED_NOW - 86_400_000) / 1000),
      total: 10,
      days: [10, 0, 0, 0, 0, 0, 0],
    };
    const result = analyzeTrajectory([...complete, partial], [], FIXED_NOW);
    expect(result.status).toBe('insufficient');
    expect(result.insufficientReason).toBe('too-few-weeks');
    expect(result.weeksUsed).toBe(11);
  });
});

describe('releaseCadence', () => {
  it('counts releases per quarter, oldest first', () => {
    const releases: ReleaseSample[] = releaseSamples([10, 40, 100, 130, 200, 260, 340]);
    const cadence = releaseCadence(releases, FIXED_NOW);
    // 10d → Q3, 40d → Q3, 100d → Q2, 130d → Q2, 200d → Q1,
    // 260d → Q1, 340d → Q0 → [1, 2, 2, 2].
    expect(cadence.quarters).toEqual([1, 2, 2, 2]);
    expect(cadence.total12mo).toBe(7);
    expect(cadence.trend).toBe('up');
  });
  it('reports none when there were no releases in 12 months', () => {
    expect(releaseCadence([], FIXED_NOW)).toEqual({
      quarters: [0, 0, 0, 0],
      total12mo: 0,
      trend: 'none',
      truncated: false,
    });
    expect(releaseCadence(undefined, FIXED_NOW)).toEqual({
      quarters: [0, 0, 0, 0],
      total12mo: 0,
      trend: 'none',
      truncated: false,
    });
  });
  it('ignores releases older than 12 months', () => {
    const cadence = releaseCadence(releaseSamples([400, 500]), FIXED_NOW);
    expect(cadence.total12mo).toBe(0);
    expect(cadence.trend).toBe('none');
  });
  it('detects a down trend', () => {
    const cadence = releaseCadence(releaseSamples([10, 300, 320, 340]), FIXED_NOW);
    expect(cadence.trend).toBe('down');
  });
  it('flags a truncated sample so counts read as minimums', () => {
    const cadence = releaseCadence(releaseSamples([10, 40]), FIXED_NOW, true);
    expect(cadence.truncated).toBe(true);
    const viaAnalyze = analyzeTrajectory(flatWeeks(), releaseSamples([10]), FIXED_NOW, {
      releasesTruncated: true,
    });
    expect(viaAnalyze.releaseCadence.truncated).toBe(true);
    const notTruncated = analyzeTrajectory(flatWeeks(), [], FIXED_NOW);
    expect(notTruncated.releaseCadence.truncated).toBe(false);
  });
});

describe('labels', () => {
  it('describes the slope in plain words', () => {
    expect(slopeWords(2, 'growing')).toContain('Growing by about 2 commits a week');
    expect(slopeWords(-1.5, 'declining')).toContain('Falling by about 1.5 commits a week');
    expect(slopeWords(0, 'stable')).toContain('Roughly flat');
    expect(slopeWords(null)).toContain('could not be measured');
  });
  it('slope wording never contradicts a Stable classification', () => {
    // Slope above the growing threshold but momentum did not
    // confirm: classification Stable, wording must not claim
    // "Growing".
    const rising = slopeWords(0.9, 'stable');
    expect(rising).not.toContain('Growing by');
    expect(rising).toContain('not confirmed growth');
    const falling = slopeWords(-0.9, 'stable');
    expect(falling).not.toContain('Falling by');
    expect(falling).toContain('not confirmed a decline');
    // No classification supplied: neutral wording, no claim.
    expect(slopeWords(2)).not.toContain('Growing by');
    expect(slopeWords(-2)).not.toContain('Falling by');
  });
  it('labels every classification', () => {
    expect(classificationLabel('growing')).toBe('Growing');
    expect(classificationLabel('declining')).toBe('Declining');
    expect(classificationLabel('stable')).toBe('Stable');
    expect(classificationLabel('insufficient')).toBe('Not enough data');
    expect(classificationLabel('unknown')).toBe('Unknown');
  });
  it('uses FIXED_NOW-adjacent dates without leaking the clock', () => {
    // Sanity: the fixture helper agrees with the trajectory math.
    expect(isoDaysAgo(0, FIXED_NOW)).toBe(new Date(FIXED_NOW).toISOString());
  });
});
