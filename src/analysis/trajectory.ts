// Trajectory & forecast — 0.3.0, corrected Batch 6. Pure and
// deterministic: every function takes its inputs explicitly
// (nowMs included) and never reads the clock or the network.
//
// The question this answers is not "how healthy is the repo
// today?" (the health score) but "where is it heading?" —
// trajectory is a direction, computed from the 52 weeks of
// commit activity GitHub reports, plus the release cadence from
// the releases sample the report already fetched.
//
// Batch 6 corrections:
//   - The in-progress (partial) current week is EXCLUDED from
//     regression/momentum/forecast: GitHub's last week is only
//     partly elapsed, so including it biased every trend
//     downward ("declining because it is Tuesday"). The chart
//     still shows it, flagged `partial`, with a note — it is
//     evidence, just not a complete week.
//   - Input is sanitised: unsorted weeks are sorted, duplicate
//     weeks deduped, negative totals clamped to 0, non-finite
//     week/total entries dropped, future weeks dropped.
//   - Restarted activity reports momentum null + `restarted`
//     instead of Infinity, so exports/compare/UI can never
//     render "Infinity×". Classification still uses the
//     internal (infinite) value.
//   - Insufficient carries its reason (too few complete weeks
//     vs no activity at all) so the UI never claims "<12
//     weeks" for a 52-week all-zero history.
//   - Release cadence carries a truncation flag: the sample is
//     the newest 20 releases, so counts are minimums when the
//     page was full.
//   - Young/short-history guard: fewer than 6 active weeks, or
//     activity spanning under 12 complete weeks, is
//     insufficient ('short-history') — no classification, no
//     forecast extrapolated from pre-repo zeros.
//
//   slope: least-squares linear regression on complete weekly
//     commit totals (commits/week gained or lost per week).
//   momentum: mean(last 4 complete weeks) / mean(prior 8).
//     Null when there is no prior activity to compare against.
//   classification:
//     Growing   — slope > +0.5 AND momentum > 1.2
//     Declining — slope < −0.5 OR momentum < 0.7
//     Stable    — everything else
//     Insufficient — fewer than 12 complete weeks, or all zeros
//   forecast: level (mean of the last 4 complete weeks) +
//     slope × 12 weeks, clamped at ≥ 0. A linear projection,
//     labelled as one in the UI — never a promise.

import type { CommitActivitySample, ReleaseSample } from '../domain/activity';
import { releasesInWindow, round1 } from './metrics';

export type TrajectoryClassification = 'growing' | 'declining' | 'stable' | 'insufficient' | 'unknown';

export type TrajectoryStatus = 'ok' | 'insufficient' | 'unknown';

export type InsufficientReason = 'too-few-weeks' | 'no-activity' | 'short-history';

export interface ReleaseCadence {
  /** Releases per quarter, oldest first, over the last 12 months. */
  quarters: [number, number, number, number];
  total12mo: number;
  trend: 'up' | 'flat' | 'down' | 'none';
  /** True when the releases sample hit its page cap (newest 20):
   *  older releases inside 12 months may be missing, so the
   *  counts are minimums, not totals. */
  truncated: boolean;
}

export interface TrajectoryWeek {
  week: number;
  total: number;
  /** True for the in-progress current week: charted and
   *  labelled, but excluded from every calculation. */
  partial: boolean;
}

export interface TrajectoryResult {
  status: TrajectoryStatus;
  /** True when the commit-activity fetch was deliberately
   *  deferred to save GitHub request budget (Batch 3) — the
   *  trend is unknown, never zero, and the UI says why. */
  deferred?: boolean;
  /** Batch 9 progressive rendering: the stats fetch is still
   *  in flight. Status/classification stay 'unknown' and the
   *  verdict withholds "Use it" until this resolves. */
  pending?: boolean;
  /** Final HTTP status from the stats endpoint when it did not
   *  produce data (202 still computing, 204 no content, ...),
   *  for diagnostics. Null/absent when data arrived. */
  statsStatus?: number | null;
  /** How many stats attempts were made (1 + 202 retries). */
  statsAttempts?: number;
  /** 'unknown' when the stats endpoint was unavailable; the other
   *  classifications are only set when data was actually measured. */
  classification: TrajectoryClassification;
  /** Why status is 'insufficient'; null otherwise. */
  insufficientReason: InsufficientReason | null;
  /** Complete weeks with at least one commit. */
  activeWeeks: number;
  /** Complete weeks from the first active week to the last
   *  complete week (0 when no activity). A young repo can have
   *  52 reported weeks but a 2-week history — regression over
   *  ~50 pre-repo zero weeks manufactures a forecast from one
   *  spike (owner's arkDrop: 24 commits, forecast 6.6/week). */
  historySpanWeeks: number;
  /** Complete weeks the analysis used (0 when unknown). The
   *  partial current week is never counted here. */
  weeksUsed: number;
  /** Least-squares slope, commits/week per week; null when
   *  insufficient/unknown. */
  slope: number | null;
  /** Mean(last 4 complete weeks) / mean(prior 8); null when
   *  there is no prior activity to compare against — including
   *  restarted activity, where `restarted` is true instead of
   *  momentum being Infinity. */
  momentum: number | null;
  /** Activity resumed in the last 4 complete weeks after a
   *  prior 8 weeks of silence. */
  restarted: boolean;
  /** Mean weekly commits over the last 4 complete weeks; null
   *  when insufficient/unknown. */
  level: number | null;
  /** Projected weekly commits 12 weeks out (linear projection,
   *  clamped ≥ 0); null when insufficient/unknown. */
  forecastWeekly: number | null;
  /** Fitted trend-line value per charted week, same length as
   *  `weeks`; null for the partial week (not fitted). Empty
   *  when insufficient/unknown. */
  trendLine: (number | null)[];
  /** Sanitised weekly totals for the chart, oldest first; the
   *  partial current week, when present, is last and flagged. */
  weeks: TrajectoryWeek[];
  releaseCadence: ReleaseCadence;
}

const MIN_WEEKS = 12;
/** Young/short-history guard: a trend needs at least this many
 *  active weeks spanning at least MIN_WEEKS complete weeks.
 *  Below that, classification and forecast are withheld as
 *  insufficient ('short-history') rather than extrapolated
 *  from pre-repo zeros plus a spike. */
const MIN_ACTIVE_WEEKS = 6;
const GROWING_SLOPE = 0.5;
const DECLINING_SLOPE = -0.5;
const GROWING_MOMENTUM = 1.2;
const DECLINING_MOMENTUM = 0.7;
const FORECAST_WEEKS = 12;
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

function mean(values: number[]): number {
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

/** Round to 2 decimals without float noise: `Math.round(v * 100) /
 *  100` can print as 0.6940000000000001 (69.4 / 100 is not exact
 *  in binary), which leaked into the UI's slope sentence.
 *  toFixed produces the clean decimal string; Number() parses it
 *  back to the nearest double, which prints as the clean decimal. */
function round2(value: number): number {
  return Number(value.toFixed(2));
}

/** Least-squares slope and intercept of y against x = 0..n-1. */
export function leastSquares(values: number[]): { slope: number; intercept: number } {
  const n = values.length;
  const xMean = (n - 1) / 2;
  const yMean = mean(values);
  let numerator = 0;
  let denominator = 0;
  for (let i = 0; i < n; i++) {
    numerator += (i - xMean) * ((values[i] as number) - yMean);
    denominator += (i - xMean) * (i - xMean);
  }
  const slope = denominator === 0 ? 0 : numerator / denominator;
  return { slope, intercept: yMean - slope * xMean };
}

/** Sanitise raw commit-activity samples: drop entries with a
 *  non-finite or non-positive week or a non-finite total, clamp
 *  negative totals to 0, drop future weeks (start after now),
 *  dedupe by week keeping the largest total (a duplicate is
 *  corrupt data; summing would double-count), sort oldest
 *  first, and flag the week containing nowMs as partial. */
export function sanitizeWeeks(
  weeks: CommitActivitySample[],
  nowMs: number,
): TrajectoryWeek[] {
  const byWeek = new Map<number, number>();
  for (const entry of weeks) {
    if (!entry || !Number.isFinite(entry.week) || entry.week <= 0) continue;
    if (!Number.isFinite(entry.total)) continue;
    const weekMs = entry.week * 1000;
    if (weekMs > nowMs) continue; // future week: not evidence yet
    const total = Math.max(0, entry.total);
    const existing = byWeek.get(entry.week);
    if (existing === undefined || total > existing) byWeek.set(entry.week, total);
  }
  return [...byWeek.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([week, total]) => ({
      week,
      total,
      partial: week * 1000 + WEEK_MS > nowMs,
    }));
}

export function analyzeTrajectory(
  // `undefined` is accepted as well as null: activity entries
  // cached before 0.3.0 have no `commitActivity` key at all, and
  // a strict `=== null` check let `undefined` fall through to
  // `.map` and crash the whole report (0.3.0 regression, caught
  // by the verify-build4/5/6/fixes rerun).
  weeks: CommitActivitySample[] | null | undefined,
  releases: ReleaseSample[] | null | undefined,
  nowMs: number,
  options?: { releasesTruncated?: boolean },
): TrajectoryResult {
  const cadence = releaseCadence(releases, nowMs, options?.releasesTruncated ?? false);
  if (weeks == null) {
    return {
      status: 'unknown',
      classification: 'unknown',
      insufficientReason: null,
      activeWeeks: 0,
      historySpanWeeks: 0,
      weeksUsed: 0,
      slope: null,
      momentum: null,
      restarted: false,
      level: null,
      forecastWeekly: null,
      trendLine: [],
      weeks: [],
      releaseCadence: cadence,
    };
  }

  const sanitized = sanitizeWeeks(weeks, nowMs);
  const complete = sanitized.filter((w) => !w.partial);
  const totals = complete.map((w) => w.total);
  const allZero = totals.length > 0 && totals.every((t) => t === 0);
  const firstActive = totals.findIndex((t) => t > 0);
  const activeWeeks = totals.filter((t) => t > 0).length;
  const historySpanWeeks = firstActive === -1 ? 0 : totals.length - firstActive;
  const shortHistory =
    !allZero && (activeWeeks < MIN_ACTIVE_WEEKS || historySpanWeeks < MIN_WEEKS);
  if (totals.length < MIN_WEEKS || allZero || shortHistory) {
    return {
      status: 'insufficient',
      classification: 'insufficient',
      insufficientReason: allZero
        ? 'no-activity'
        : totals.length < MIN_WEEKS
          ? 'too-few-weeks'
          : 'short-history',
      activeWeeks,
      historySpanWeeks,
      weeksUsed: totals.length,
      slope: null,
      momentum: null,
      restarted: false,
      level: null,
      forecastWeekly: null,
      trendLine: [],
      weeks: sanitized,
      releaseCadence: cadence,
    };
  }

  const { slope, intercept } = leastSquares(totals);
  const last4 = totals.slice(-4);
  const prior8 = totals.slice(-12, -4);
  const level = mean(last4);
  const priorMean = mean(prior8);
  const restarted = priorMean === 0 && level > 0;
  // Internal value for classification only; the reported
  // momentum is null when restarted, never Infinity.
  const internalMomentum =
    priorMean === 0 ? (level > 0 ? Number.POSITIVE_INFINITY : null) : level / priorMean;
  const forecastWeekly = Math.max(0, round1(level + slope * FORECAST_WEEKS));
  let completeIndex = 0;
  const trendLine = sanitized.map((w) => {
    if (w.partial) return null;
    const value = Math.max(0, round1(intercept + slope * completeIndex));
    completeIndex += 1;
    return value;
  });

  let classification: TrajectoryClassification = 'stable';
  if (slope > GROWING_SLOPE && internalMomentum !== null && internalMomentum > GROWING_MOMENTUM) {
    classification = 'growing';
  } else if (
    slope < DECLINING_SLOPE ||
    (internalMomentum !== null && internalMomentum < DECLINING_MOMENTUM)
  ) {
    classification = 'declining';
  }

  return {
    status: 'ok',
    classification,
    insufficientReason: null,
    activeWeeks,
    historySpanWeeks,
    weeksUsed: totals.length,
    slope: round2(slope),
    momentum: internalMomentum === null || restarted ? null : round2(internalMomentum),
    restarted,
    level: round1(level),
    forecastWeekly,
    trendLine,
    weeks: sanitized,
    releaseCadence: cadence,
  };
}

/** Releases per quarter over the last 12 months, oldest first.
 *  Trend compares the recent half (last 2 quarters) with the prior
 *  half: up / flat / down; 'none' when there were no releases.
 *  `truncated` records that the sample hit its page cap, so the
 *  counts may understate the older quarters. */
export function releaseCadence(
  // `undefined` accepted like `analyzeTrajectory` above — a
  // pre-0.3.0 cached activity may lack the field entirely.
  releases: ReleaseSample[] | null | undefined,
  nowMs: number,
  truncated = false,
): ReleaseCadence {
  const quarters: [number, number, number, number] = [0, 0, 0, 0];
  if (releases != null) {
    for (const release of releases) {
      if (!release.publishedAt) continue;
      const ms = Date.parse(release.publishedAt);
      if (Number.isNaN(ms) || ms > nowMs) continue;
      const ageDays = (nowMs - ms) / DAY_MS;
      if (ageDays > 365) continue;
      const quarter = Math.min(3, Math.floor(ageDays / (365 / 4)));
      // ageDays 0–91 → quarter 3 (most recent); 274–365 → 0.
      quarters[3 - quarter] = (quarters[3 - quarter] as number) + 1;
    }
  }
  const total12mo = releases == null ? 0 : releasesInWindow(releases, 365, nowMs);
  const prior = (quarters[0] as number) + (quarters[1] as number);
  const recent = (quarters[2] as number) + (quarters[3] as number);
  const trend =
    total12mo === 0 ? 'none' : recent > prior ? 'up' : recent < prior ? 'down' : 'flat';
  return { quarters, total12mo, trend, truncated };
}

/** Plain-words slope, for the UI. Wording must not contradict
 *  the classification: a rising trend line whose recent
 *  momentum does not confirm growth is Stable, and the sentence
 *  says so instead of claiming "Growing". */
export function slopeWords(
  slope: number | null,
  classification?: TrajectoryClassification,
): string {
  if (slope === null) return 'Trend could not be measured.';
  if (slope > GROWING_SLOPE) {
    return classification === 'growing'
      ? `Growing by about ${Math.abs(slope)} commits a week, every week.`
      : `The trend line rises by about ${Math.abs(slope)} commits a week, but recent activity has not confirmed growth.`;
  }
  if (slope < DECLINING_SLOPE) {
    return classification === 'declining'
      ? `Falling by about ${Math.abs(slope)} commits a week, every week.`
      : `The trend line falls by about ${Math.abs(slope)} commits a week, but recent activity has not confirmed a decline.`;
  }
  return 'Roughly flat — weekly commits are holding steady.';
}

export function classificationLabel(classification: TrajectoryClassification): string {
  switch (classification) {
    case 'growing':
      return 'Growing';
    case 'declining':
      return 'Declining';
    case 'stable':
      return 'Stable';
    case 'insufficient':
      return 'Not enough data';
    case 'unknown':
      return 'Unknown';
  }
}
