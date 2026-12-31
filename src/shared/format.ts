// Shared display formatters (Batch 9). One place for every
// value the panel/popup/drawer render, so messy data — null,
// NaN, Infinity, invalid dates, boundary counts — renders the
// same honest way everywhere: unknown stays "unknown", never
// "Invalid Date", "NaN", "null" or "1000.0k".

import type { Confidence } from '../domain/report';

export function confidenceLabel(confidence: Confidence): string {
  return confidence === 'high'
    ? 'High confidence'
    : confidence === 'medium'
      ? 'Medium confidence'
      : 'Low confidence';
}

function validDate(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d : null;
}

export function formatDate(iso: string | null | undefined): string {
  const d = validDate(iso);
  if (!d) return 'unknown';
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export function formatDateTimeFull(iso: string | null | undefined): string {
  const d = validDate(iso);
  if (!d) return 'unknown';
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Date + time + relative age, for cache banners: a date alone
 *  does not let the user judge how stale the cached report is. */
export function formatDateTime(iso: string | null | undefined, nowMs: number): string {
  const d = validDate(iso);
  if (!d) return 'unknown';
  const then = d.getTime();
  const when = d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  const ageMs = Math.max(0, nowMs - then);
  const minutes = Math.floor(ageMs / 60_000);
  const age =
    minutes < 1
      ? 'just now'
      : minutes < 60
        ? `${minutes}m ago`
        : minutes < 24 * 60
          ? `${Math.floor(minutes / 60)}h ${minutes % 60}m ago`
          : `${Math.floor(minutes / (24 * 60))}d ago`;
  return `${when} (${age})`;
}

/** Compact count: 999 -> "999", 1000 -> "1k", 999950 -> "1M"
 *  (never "1000.0k"), null/NaN/Infinity -> "unknown". */
export function formatCount(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return 'unknown';
  const abs = Math.abs(n);
  const compact = (value: number, suffix: string): string => {
    const rounded = Math.round(value * 10) / 10;
    return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}${suffix}`;
  };
  if (abs >= 999_950) return compact(n / 1_000_000, 'M');
  if (abs >= 1_000) return compact(n / 1_000, 'k');
  return String(Math.round(n));
}

export function formatClockTime(ms: number): string {
  if (!Number.isFinite(ms)) return 'unknown';
  return new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

/** Evidence/drawer value: null -> "Unknown", booleans Yes/No,
 *  non-finite numbers Unknown, strings verbatim (empty -> Unknown). */
export function formatEvidenceValue(value: number | string | boolean | null | undefined): string {
  if (value === null || value === undefined) return 'Unknown';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'Unknown';
    return Number.isInteger(value) ? String(value) : value.toFixed(3);
  }
  return value.length > 0 ? value : 'Unknown';
}

/** Compare-table cell. Confidence renders capitalised; percent
 *  rows get one decimal max; null/non-finite -> em dash. */
export function formatCompareValue(rowKey: string, value: number | string | null): string {
  if (value === null) return '—';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '—';
    if (rowKey === 'coverage' || rowKey === 'issueClosure') {
      const rounded = Math.round(value * 10) / 10;
      return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}%`;
    }
    return String(value);
  }
  if (rowKey === 'confidence') {
    return value === 'high' ? 'High' : value === 'medium' ? 'Medium' : value === 'low' ? 'Low' : value;
  }
  return value.length > 0 ? value : '—';
}

/** Saved-repo score line: no trailing "· " when grade is absent. */
export function formatSavedScore(
  overallScore: number | null,
  grade: string | null | undefined,
): string {
  if (overallScore === null || !Number.isFinite(overallScore)) return 'Not enough data';
  return grade ? `${overallScore} · ${grade}` : String(overallScore);
}

/** Footnote when the displayed (rounded) score sits on a grade
 *  boundary the unrounded score did not cross — e.g. 89.95
 *  displays 90.0 but grades B (Batch 4 documented behaviour).
 *  Returns null when display and grade agree. */
export function gradeBoundaryNote(
  overallScore: number | null,
  overallScoreRaw: number | null | undefined,
  grade: string | null,
): string | null {
  if (overallScore === null || grade === null) return null;
  if (overallScoreRaw === null || overallScoreRaw === undefined || !Number.isFinite(overallScoreRaw)) {
    return null;
  }
  const boundaries: Record<string, number> = { B: 90, C: 75, D: 60, F: 40 };
  const next = boundaries[grade];
  if (next === undefined) return null;
  if (overallScore >= next && overallScoreRaw < next) {
    return `Grade uses the unrounded score (${overallScoreRaw.toFixed(2)}), so ${overallScore.toFixed(1)} still grades ${grade}.`;
  }
  return null;
}
