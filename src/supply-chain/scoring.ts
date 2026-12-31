// Supply-chain risk scoring — 0.3.0, corrected in Batch 7
// (model 1.1.0). Pure and deterministic: same inputs → same
// score. The health score (model 1.1.0) is untouched by this
// module; this score feeds the verdict only.
//
// FORMULA (supply-chain risk model 1.1.0) — start at 100:
//   per vulnerability, by severity:
//     Critical −25, High −15, Medium −7, Low −3, None (CVSS
//     0.0) −0. Unknown severity counts as Medium — a
//     vulnerability with no CVSS score is never silently
//     discounted.
//     Weighted by evidence strength (Batch 7): a confirmed
//     exact-pin runtime finding deducts in full; a possible
//     (range-minimum) finding or a dev-dependency finding
//     deducts half; possible + dev deducts a quarter. A range
//     is not an installed version, and dev code does not ship.
//     Total vulnerability deduction capped at −60.
//   per abandoned dependency (latest release more than 24
//     CALENDAR months ago): −5, capped at −20. Dependencies
//     whose release date is unknown are never counted as
//     abandoned — instead the score is labelled provisional.
//   manifest whose ecosystem normally ships a lockfile, but
//     none found: −5 (unpinned versions — what is installed is
//     not what was reviewed).
//   Score is clamped at 0. Labels: Low ≥80, Moderate 60–79,
//   Elevated 40–59, High <40. A partial check (a manifest could
//   not be read) can never score in the Low band: the unread
//   part is unknown, not clean.

import { round1 } from '../analysis/metrics';
import type { RiskLabel, SeverityLevel } from './types';

export const SUPPLY_CHAIN_MODEL_VERSION = '1.1.0';

/** Calendar months without a release after which a dependency
 *  counts as abandoned. */
export const ABANDONED_AFTER_MONTHS = 24;

/** Maximum deps.dev lookups per analysis (the rest keep their
 *  release date unknown — never abandoned, score provisional). */
export const MAX_DEPS_DEV_LOOKUPS = 10;

const VULN_DEDUCTION: Record<SeverityLevel, number> = {
  critical: 25,
  high: 15,
  medium: 7,
  low: 3,
  none: 0,
  unknown: 7,
};

const MAX_VULN_DEDUCTION = 60;
const ABANDONED_DEDUCTION_EACH = 5;
const MAX_ABANDONED_DEDUCTION = 20;
const NO_LOCKFILE_DEDUCTION = 5;
/** A partial check never scores above this (never "Low"). */
const PARTIAL_SCORE_CAP = 79;

export function riskLabelFor(score: number): RiskLabel {
  if (score >= 80) return 'low';
  if (score >= 60) return 'moderate';
  if (score >= 40) return 'elevated';
  return 'high';
}

export function riskLabelText(label: RiskLabel): string {
  switch (label) {
    case 'low':
      return 'Low';
    case 'moderate':
      return 'Moderate';
    case 'elevated':
      return 'Elevated';
    case 'high':
      return 'High';
  }
}

/** Add calendar months to a timestamp (UTC, day clamped to the
 *  target month's length: Jan 31 + 1 month = Feb 28/29). */
export function addCalendarMonths(ms: number, months: number): number {
  const d = new Date(ms);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d.getTime();
}

/** True when the latest release is more than 24 calendar months
 *  before nowMs. Calendar months, not 720 days: a release on
 *  2024-02-29 is abandoned after 2026-02-28, not before. */
export function isAbandoned(latestReleaseAt: string, nowMs: number): boolean | null {
  const releasedMs = Date.parse(latestReleaseAt);
  if (Number.isNaN(releasedMs)) return null;
  return addCalendarMonths(releasedMs, ABANDONED_AFTER_MONTHS) < nowMs;
}

export interface RiskVulnerability {
  severity: SeverityLevel;
  confirmation?: 'confirmed' | 'possible';
  dev?: boolean;
}

export interface RiskScoreInput {
  /** Every known vulnerability, with its evidence strength.
   *  Missing confirmation is treated as possible (pre-Batch-7
   *  cached entries never claimed more than a range check). */
  vulnerabilities?: RiskVulnerability[];
  /** Legacy severity-only input: treated as confirmed runtime
   *  findings. Prefer `vulnerabilities`. */
  severities?: SeverityLevel[];
  /** Abandoned direct dependencies among those checked; null
   *  when abandonment is entirely unknown. */
  abandonedCount: number | null;
  /** True when some dependencies' abandonment could not be
   *  checked — the score is then provisional. */
  abandonmentIncomplete?: boolean;
  /** True when a manifest whose ecosystem expects a lockfile
   *  was found. (Legacy name: hasNpmManifest.) */
  lockfileExpected?: boolean;
  hasNpmManifest?: boolean;
  /** True when a matching lockfile was found at the repo root. */
  hasLockfile: boolean;
  /** True when part of the check could not be completed (a
   *  manifest could not be read): score capped below Low and
   *  labelled provisional. */
  partial?: boolean;
  /** True when the dependency list was capped: provisional. */
  truncated?: boolean;
}

export interface RiskScore {
  score: number;
  label: RiskLabel;
  provisional: boolean;
}

function deductionFor(vuln: RiskVulnerability): number {
  const base = VULN_DEDUCTION[vuln.severity];
  const possible = vuln.confirmation !== 'confirmed';
  const factor = (possible ? 0.5 : 1) * (vuln.dev ? 0.5 : 1);
  return base * factor;
}

export function scoreSupplyChainRisk(input: RiskScoreInput): RiskScore {
  const vulns: RiskVulnerability[] =
    input.vulnerabilities ??
    (input.severities ?? []).map((severity) => ({ severity, confirmation: 'confirmed' as const }));
  const vulnTotal = vulns.reduce((sum, v) => sum + deductionFor(v), 0);
  const vulnDeduction = Math.min(vulnTotal, MAX_VULN_DEDUCTION);
  const abandonedDeduction = Math.min(
    (input.abandonedCount ?? 0) * ABANDONED_DEDUCTION_EACH,
    MAX_ABANDONED_DEDUCTION,
  );
  const lockfileExpected = input.lockfileExpected ?? input.hasNpmManifest ?? false;
  const lockfileDeduction = lockfileExpected && !input.hasLockfile ? NO_LOCKFILE_DEDUCTION : 0;
  let score = Math.max(0, round1(100 - vulnDeduction - abandonedDeduction - lockfileDeduction));
  if (input.partial) score = Math.min(score, PARTIAL_SCORE_CAP);
  const provisional = Boolean(
    input.partial || input.truncated || input.abandonmentIncomplete || input.abandonedCount === null,
  );
  return { score, label: riskLabelFor(score), provisional };
}
