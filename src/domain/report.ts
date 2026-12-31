// RepositoryReport — the scored, evidence-backed result of an
// analysis (spec §16.1, refined). This is L2: deterministic category
// scores + observations built on L0 facts and L1 metrics, with the
// coverage/confidence that says how much the numbers can be trusted.
// A score is an evidence-based heuristic, never proof of code
// quality, security, or safety (spec §5.1) — the UI repeats that
// next to every report.

import type { EvidenceItem } from './repository';
import type { CategoryKey } from '../analysis/model-v1';

export type Grade = 'A' | 'B' | 'C' | 'D' | 'F';

export type Confidence = 'high' | 'medium' | 'low';

export type CategoryStatus = 'available' | 'partial' | 'unknown';

/** One scored signal inside a category. `score` is null when the
 *  evidence for this signal is missing — missing is never silently
 *  0. `value` is the raw metric the score was computed from, for
 *  the evidence trail. */
export interface SignalScore {
  key: string;
  label: string;
  score: number | null;
  /** Raw metric value (days, count, ratio, share), or null. */
  value: number | string | boolean | null;
  /** Human-readable statement of the metric, e.g. "Pushed 4 days ago". */
  detail: string;
}

export interface CategoryScore {
  key: CategoryKey;
  label: string;
  /** Mean of the category's available signals, 0–100, or null when
   *  no signal in the category could be scored. */
  score: number | null;
  /** Category weight (0–1), split equally among its signals. */
  weight: number;
  evidenceKeys: string[];
  status: CategoryStatus;
  signals: SignalScore[];
}

export interface Observations {
  /** Good signs, each with its exact evidence. */
  good: string[];
  /** Possible concerns, each with its exact evidence. */
  caution: string[];
  /** Things that could not be concluded, and why. */
  unknown: string[];
}

export interface RepositoryReport {
  repoId: string;
  /** Signal-weighted score over available signals only, 0–100
   *  (model 1.1.0), rounded to 1 decimal for display; grade is
   *  decided on the unrounded value. Null when coverage < 40% —
   *  the report is provisional (spec §6.3). */
  overallScore: number | null;
  /** Unrounded overall for threshold decisions (verdict bands);
   *  null exactly when overallScore is null. */
  overallScoreRaw: number | null;
  grade: Grade | null;
  /** 0–100: weight of available signals / total signal weight. */
  coverage: number;
  /** Unrounded coverage for threshold decisions. */
  coverageRaw: number;
  confidence: Confidence;
  /** True when coverage < 40%: overallScore is null. */
  provisional: boolean;
  scoreModelVersion: string;
  categories: CategoryScore[];
  observations: Observations;
  evidence: EvidenceItem[];
  generatedAt: string;
  /** Sampling caveats, e.g. a sample that returned a full page. */
  sampleNotes: string[];
  /** True when any part of the underlying data is stale cached data. */
  stale: boolean;
}

/** Batch 9 — measured stage timings for one analysis, so load
 *  time is diagnosed with numbers, not guesses. Each value is
 *  wall-clock ms spent in that stage; null when the stage did
 *  not run (e.g. served entirely from cache). */
export interface AnalysisStageTimings {
  cacheMs: number | null;
  overviewMs: number | null;
  coreMs: number | null;
  trajectoryMs: number | null;
  supplyChainMs: number | null;
  totalMs: number | null;
}

/** Progressive-analysis stages (Batch 9). */
export type AnalysisStage = 'cached' | 'core' | 'trajectory' | 'supplyChain' | 'complete';
