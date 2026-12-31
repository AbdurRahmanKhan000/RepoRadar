// Verdict — pure, deterministic rule engine (version 1.2.0):
// same inputs → same verdict and same ordered reasons. The
// verdict is an ADOPTION SIGNAL based on public repository
// evidence — never "safe" or "secure". Every reason cites the
// exact evidence key that triggered it, so the UI can open the
// evidence behind it.
//
// Rules, in priority order:
//   1. Stay away (hard warnings) — archived, or ≥1 CONFIRMED
//      Critical vulnerability in a runtime dependency (exact
//      pin, Batch 7). A possible (range-minimum) or dev-only
//      critical is caution, never Stay away: the range may
//      install a patched version and dev code does not ship.
//      These surface even when the report is
//      provisional (coverage < 40%): a withheld score must not
//      hide the two most decision-relevant facts. Coverage is
//      noted in the reasons.
//   2. Not enough data — provisional with no hard warning: the
//      score does not exist, so no adoption signal can be given.
//      Reasons list what is missing.
//   3. Stay away — any of: score < 40 with coverage ≥ 65%;
//      no push in 365+ days AND no release in 365+ days (a repo
//      that never released counts as "no release in 365+ days"
//      here); trajectory Declining AND score < 60.
//   4. Use with caution — any of: score < 75; any High
//      vulnerability (confirmed, possible or dev); any possible
//      or dev Critical; a partial supply-chain check; trajectory
//      Declining, unknown, insufficient
//      or deferred; coverage < 65%; no release in 12 months —
//      only when the repo HAS released before; supply-chain risk
//      Elevated or High; supply-chain check unavailable, deferred
//      or not supplied; last-push date unknown; release history
//      unknown; median open issue older than 180 days.
//   5. Use it — asserted explicitly, all of: score ≥ 75,
//      coverage ≥ 65%, not archived, no High/Critical
//      vulnerabilities, supply chain actually checked (or no
//      manifest), trajectory measured Growing/Stable, last push
//      known, release history known and (no prior release OR
//      latest release within 12 months).
//
// Thresholds use UNROUNDED score/coverage when available
// (overallScoreRaw/coverageRaw, model 1.1.0 scoring): a raw
// 74.99 displays as 75.0 but is caution, and a raw 75.0 is the
// first "Use it" score. Display values appear in reason text.
//
// Interpretation notes (documented, not silent): when the
// supply-chain check failed, was deferred to save budget, or was
// not supplied at all, "no High/Critical vulnerabilities" cannot
// be asserted, so 'Use it' is withheld. When there is no
// manifest ('no-manifest'), there are no dependencies to check,
// so that condition holds by vacuity. The same principle applies
// to releases: a failed releases endpoint withholds 'Use it'.
// Trajectory is treated the same way (changed in verdict model
// 1.1.0): unknown, insufficient (<12 weeks / all-zero) or
// deferred trend data withholds 'Use it' with a stated reason —
// an unmeasured axis must not read as a checked one. An unknown
// last-push date likewise withholds 'Use it'.

import type { Confidence, Grade } from '../domain/report';
import type { RiskLabel } from '../supply-chain/types';
import type { TrajectoryClassification } from './trajectory';

export const VERDICT_MODEL_VERSION = '1.2.0';

export type VerdictLabel = 'use' | 'caution' | 'avoid' | 'not-enough-data';

export interface VerdictReason {
  /** Plain-words reason, e.g. "No push in 410 days and no release in 500 days." */
  text: string;
  /** Evidence key the reason cites — the UI maps it to the
   *  category drawer or the section that holds the evidence. */
  evidenceKey: string;
}

export interface Verdict {
  label: VerdictLabel;
  title: string;
  subtitle: string;
  reasons: VerdictReason[];
  modelVersion: string;
}

export type SupplyChainVerdictInput = {
  status: 'ok' | 'partial' | 'no-manifest' | 'unknown';
  /** True when the check was deliberately deferred (Batch 3). */
  deferred?: boolean;
  riskLabel: RiskLabel | null;
  /** CONFIRMED critical vulnerabilities in runtime dependencies
   *  (exact pins only, Batch 7) — the hard-warning count. */
  criticalCount: number;
  /** Confirmed high vulnerabilities in runtime dependencies. */
  highCount: number;
  /** Critical findings at a range minimum in runtime deps:
   *  the range allows a vulnerable version; the installed
   *  version was not confirmed. Caution, never Stay away. */
  possibleCriticalCount?: number;
  possibleHighCount?: number;
  /** Critical/high findings in development dependencies (exact
   *  or range): dev code does not ship. Caution, never Stay
   *  away on its own. */
  devCriticalCount?: number;
  devHighCount?: number;
  /** Possible (range-minimum) critical/high findings in dev
   *  dependencies: the reason must carry BOTH qualifiers —
   *  "possible, range allows it" and "development only"
   *  (owner arkDrop screenshot, Batch 9). When these are set,
   *  devCriticalCount/devHighCount count confirmed dev only. */
  devPossibleCriticalCount?: number;
  devPossibleHighCount?: number;
  totalVulnerabilities: number;
  depsScanned: number;
  /** Dependencies actually checked against OSV. */
  depsChecked?: number;
};

export interface VerdictInput {
  /** Display score (1 decimal), or null when provisional. */
  overallScore: number | null;
  /** Unrounded score for threshold decisions; falls back to
   *  overallScore when absent. */
  overallScoreRaw?: number | null;
  grade: Grade | null;
  /** Display coverage (1 decimal). */
  coverage: number;
  /** Unrounded coverage for thresholds; falls back to coverage. */
  coverageRaw?: number;
  confidence: Confidence;
  provisional: boolean;
  archived: boolean;
  daysSincePush: number | null;
  daysSinceLatestRelease: number | null;
  hasEverReleased: boolean;
  /** False when the releases endpoint failed — the release axis
   *  is then unknown, not "never released". */
  releasesKnown: boolean;
  medianOpenIssueAgeDays: number | null;
  trajectory: TrajectoryClassification;
  /** True when trajectory measurement was deferred (Batch 3). */
  trajectoryDeferred?: boolean;
  supplyChain: SupplyChainVerdictInput | null;
  /** Labels of categories that could not be scored (for the
   *  "not enough data" reasons). */
  unknownCategories: string[];
}

const RELEASE_STALE_DAYS = 365;
const PUSH_STALE_DAYS = 365;
const OLD_OPEN_ISSUE_DAYS = 180;
const USE_IT_MIN_SCORE = 75;
const USE_IT_MIN_COVERAGE = 65;

function labelTitle(label: VerdictLabel): string {
  switch (label) {
    case 'use':
      return 'Use it';
    case 'caution':
      return 'Use with caution';
    case 'avoid':
      return 'Stay away';
    case 'not-enough-data':
      return 'Not enough data';
  }
}

function makeVerdict(label: VerdictLabel, reasons: VerdictReason[]): Verdict {
  // De-duplicate identical reasons, preserving rule order.
  const seen = new Set<string>();
  const unique = reasons.filter((r) => {
    const key = `${r.evidenceKey}\n${r.text}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {
    label,
    title: labelTitle(label),
    subtitle: 'Adoption signal based on public repository evidence',
    reasons: unique,
    modelVersion: VERDICT_MODEL_VERSION,
  };
}

export function buildVerdict(input: VerdictInput): Verdict {
  const sc = input.supplyChain;
  const critical = sc?.criticalCount ?? 0;
  const high = sc?.highCount ?? 0;
  const possibleCritical = sc?.possibleCriticalCount ?? 0;
  const possibleHigh = sc?.possibleHighCount ?? 0;
  const devCritical = sc?.devCriticalCount ?? 0;
  const devPossibleCritical = sc?.devPossibleCriticalCount ?? 0;
  const devPossibleHigh = sc?.devPossibleHighCount ?? 0;
  const devHigh = sc?.devHighCount ?? 0;
  const score = input.overallScore;
  const scoreRaw = input.overallScoreRaw ?? input.overallScore;
  const coverageRaw = input.coverageRaw ?? input.coverage;

  const missingReasons = (): VerdictReason[] => {
    const reasons: VerdictReason[] = [
      {
        text: `Coverage is only ${input.coverage}% — at least 40% is needed to score this repository.`,
        evidenceKey: 'coverage',
      },
    ];
    for (const label of input.unknownCategories) {
      reasons.push({
        text: `${label} could not be scored — its evidence is missing.`,
        evidenceKey: 'coverage',
      });
    }
    if (input.trajectory === 'unknown') {
      reasons.push({
        text: input.trajectoryDeferred
          ? 'Activity trend measurement was deferred to save GitHub budget.'
          : 'Activity trend could not be measured.',
        evidenceKey: 'trajectory',
      });
    } else if (input.trajectory === 'insufficient') {
      reasons.push({
        text: 'Activity trend has too little history to measure.',
        evidenceKey: 'trajectory',
      });
    }
    if (sc === null || sc.status === 'unknown') {
      reasons.push({
        text: sc?.deferred
          ? 'Supply-chain check was deferred to save GitHub budget.'
          : 'Supply-chain risk could not be checked.',
        evidenceKey: 'supplyChain',
      });
    } else if (sc.status === 'partial') {
      reasons.push({
        text: 'Part of the supply-chain check could not be completed — a dependency manifest could not be read.',
        evidenceKey: 'supplyChain',
      });
    }
    // Possible/dev criticals are not hard warnings, but a
    // withheld score must not hide them either (Batch 7).
    if (possibleCritical >= 1) {
      reasons.push({
        text: `${possibleCritical} critical ${possibleCritical === 1 ? 'vulnerability may affect' : 'vulnerabilities may affect'} its dependencies — the declared version range allows a vulnerable version; the installed version was not confirmed.`,
        evidenceKey: 'supplyChain',
      });
    }
    if (devCritical >= 1) {
      reasons.push({
        text: `${devCritical} critical ${devCritical === 1 ? 'vulnerability' : 'vulnerabilities'} in development dependencies — they do not ship with the product, but can affect the build environment.`,
        evidenceKey: 'supplyChain',
      });
    }
    if (devPossibleCritical >= 1) {
      reasons.push({
        text: `${devPossibleCritical} critical ${devPossibleCritical === 1 ? 'vulnerability may affect' : 'vulnerabilities may affect'} its development dependencies — possible only: the declared version range allows a vulnerable version and the installed version was not confirmed; development dependencies do not ship with the product.`,
        evidenceKey: 'supplyChain',
      });
    }
    return reasons;
  };

  // --- 1+3. Stay away ---
  const avoidReasons: VerdictReason[] = [];
  if (input.archived) {
    avoidReasons.push({
      text: 'This repository is archived — it is no longer maintained.',
      evidenceKey: 'archived',
    });
  }
  if (critical >= 1) {
    avoidReasons.push({
      text: `${critical} critical ${critical === 1 ? 'vulnerability' : 'vulnerabilities'} in its dependencies.`,
      evidenceKey: 'supplyChain',
    });
  }
  const hardWarning = avoidReasons.length > 0;
  if (scoreRaw !== null && scoreRaw < 40 && coverageRaw >= USE_IT_MIN_COVERAGE) {
    avoidReasons.push({
      text: `Health score ${score} is below 40, with ${input.coverage}% coverage.`,
      evidenceKey: 'overallScore',
    });
  }
  const noPushYear =
    input.daysSincePush !== null && input.daysSincePush >= PUSH_STALE_DAYS;
  // "No release in 365+ days" only counts when the release
  // history is actually known: an empty known history means
  // never released (counts); a failed endpoint means unknown
  // (does not count — unknown evidence never triggers Stay away).
  const noReleaseYear =
    input.releasesKnown &&
    (input.daysSinceLatestRelease === null
      ? true
      : input.daysSinceLatestRelease >= RELEASE_STALE_DAYS);
  if (noPushYear && noReleaseYear) {
    avoidReasons.push({
      text: input.daysSinceLatestRelease === null
        ? `No push in ${input.daysSincePush} days, and this repository has never had a release.`
        : `No push in ${input.daysSincePush} days and no release in ${input.daysSinceLatestRelease} days.`,
      evidenceKey: 'daysSincePush',
    });
  }
  if (input.trajectory === 'declining' && scoreRaw !== null && scoreRaw < 60) {
    avoidReasons.push({
      text: `Activity is declining and the health score is below 60 (${score}).`,
      evidenceKey: 'trajectory',
    });
  }
  if (hardWarning || (!input.provisional && avoidReasons.length > 0)) {
    // Provisional + hard warning: surface the warning first, then
    // note the withheld score — never hide it behind coverage.
    return makeVerdict(
      'avoid',
      input.provisional ? [...avoidReasons, ...missingReasons()] : avoidReasons,
    );
  }

  // --- 2. Not enough data (provisional, no hard warning) ---
  if (input.provisional) {
    return makeVerdict('not-enough-data', missingReasons());
  }

  // --- 4. Use with caution ---
  const cautionReasons: VerdictReason[] = [];
  if (scoreRaw === null) {
    cautionReasons.push({
      text: 'Health score could not be calculated from the available evidence.',
      evidenceKey: 'overallScore',
    });
  } else if (scoreRaw < USE_IT_MIN_SCORE) {
    cautionReasons.push({
      text:
        scoreRaw < 40
          ? `Health score ${score} is below 40, but coverage is too low to judge it firmly.`
          : `Health score ${score} is middling — solid in places, weak in others.`,
      evidenceKey: 'overallScore',
    });
  }
  if (high >= 1) {
    cautionReasons.push({
      text: `${high} high-severity ${high === 1 ? 'vulnerability' : 'vulnerabilities'} in its dependencies.`,
      evidenceKey: 'supplyChain',
    });
  }
  if (possibleCritical >= 1) {
    cautionReasons.push({
      text: `${possibleCritical} critical ${possibleCritical === 1 ? 'vulnerability may affect' : 'vulnerabilities may affect'} its dependencies — the declared version range allows a vulnerable version; the installed version was not confirmed.`,
      evidenceKey: 'supplyChain',
    });
  }
  if (possibleHigh >= 1) {
    cautionReasons.push({
      text: `${possibleHigh} high-severity ${possibleHigh === 1 ? 'vulnerability may affect' : 'vulnerabilities may affect'} its dependencies — the declared version range allows a vulnerable version; the installed version was not confirmed.`,
      evidenceKey: 'supplyChain',
    });
  }
  if (devCritical >= 1) {
    cautionReasons.push({
      text: `${devCritical} critical ${devCritical === 1 ? 'vulnerability' : 'vulnerabilities'} in development dependencies — they do not ship with the product, but can affect the build environment.`,
      evidenceKey: 'supplyChain',
    });
  }
  if (devHigh >= 1) {
    cautionReasons.push({
      text: `${devHigh} high-severity ${devHigh === 1 ? 'vulnerability' : 'vulnerabilities'} in development dependencies — they do not ship with the product, but can affect the build environment.`,
      evidenceKey: 'supplyChain',
    });
  }
  if (devPossibleCritical >= 1) {
    cautionReasons.push({
      text: `${devPossibleCritical} critical ${devPossibleCritical === 1 ? 'vulnerability may affect' : 'vulnerabilities may affect'} its development dependencies — possible only: the declared version range allows a vulnerable version and the installed version was not confirmed; development dependencies do not ship with the product.`,
      evidenceKey: 'supplyChain',
    });
  }
  if (devPossibleHigh >= 1) {
    cautionReasons.push({
      text: `${devPossibleHigh} high-severity ${devPossibleHigh === 1 ? 'vulnerability may affect' : 'vulnerabilities may affect'} its development dependencies — possible only: the declared version range allows a vulnerable version and the installed version was not confirmed; development dependencies do not ship with the product.`,
      evidenceKey: 'supplyChain',
    });
  }
  if (sc?.status === 'partial') {
    cautionReasons.push({
      text: 'Part of the supply-chain check could not be completed — a dependency manifest could not be read, so dependency risk is only partly known.',
      evidenceKey: 'supplyChain',
    });
  }
  if (input.trajectory === 'declining') {
    cautionReasons.push({
      text: 'Commit activity is declining.',
      evidenceKey: 'trajectory',
    });
  } else if (input.trajectory === 'unknown') {
    cautionReasons.push({
      text: input.trajectoryDeferred
        ? 'Activity trend measurement was deferred to save GitHub budget — the trend is unknown.'
        : 'Activity trend could not be measured — the trend is unknown.',
      evidenceKey: 'trajectory',
    });
  } else if (input.trajectory === 'insufficient') {
    cautionReasons.push({
      text: 'Activity trend has too little history to measure yet.',
      evidenceKey: 'trajectory',
    });
  }
  if (coverageRaw < USE_IT_MIN_COVERAGE) {
    cautionReasons.push({
      text: `Coverage is ${input.coverage}% — some evidence is missing.`,
      evidenceKey: 'coverage',
    });
  }
  if (input.daysSincePush === null) {
    cautionReasons.push({
      text: 'Last push date is unknown — recent activity cannot be confirmed.',
      evidenceKey: 'daysSincePush',
    });
  }
  if (
    input.hasEverReleased &&
    input.daysSinceLatestRelease !== null &&
    input.daysSinceLatestRelease >= RELEASE_STALE_DAYS
  ) {
    cautionReasons.push({
      text: `No release in over a year — the latest was ${input.daysSinceLatestRelease} days ago.`,
      evidenceKey: 'daysSinceLatestRelease',
    });
  }
  if (input.hasEverReleased && input.daysSinceLatestRelease === null) {
    cautionReasons.push({
      text: 'This repository has releases, but the latest release date is unknown.',
      evidenceKey: 'daysSinceLatestRelease',
    });
  }
  if (!input.releasesKnown) {
    cautionReasons.push({
      text: 'Release history could not be checked.',
      evidenceKey: 'daysSinceLatestRelease',
    });
  }
  if (sc?.riskLabel === 'elevated' || sc?.riskLabel === 'high') {
    cautionReasons.push({
      text: `Supply-chain risk is ${sc.riskLabel}.`,
      evidenceKey: 'supplyChain',
    });
  }
  if (sc === null) {
    cautionReasons.push({
      text: 'Supply-chain risk was not checked — vulnerabilities are unknown.',
      evidenceKey: 'supplyChain',
    });
  } else if (sc.status === 'unknown') {
    cautionReasons.push({
      text: sc.deferred
        ? 'Supply-chain check was deferred to save GitHub budget — vulnerabilities are unknown.'
        : 'Supply-chain risk could not be checked — vulnerabilities are unknown.',
      evidenceKey: 'supplyChain',
    });
  }
  if (input.medianOpenIssueAgeDays !== null && input.medianOpenIssueAgeDays > OLD_OPEN_ISSUE_DAYS) {
    cautionReasons.push({
      text: `The median open issue is ${Math.round(input.medianOpenIssueAgeDays)} days old.`,
      evidenceKey: 'openIssueAge',
    });
  }
  if (cautionReasons.length > 0) {
    return makeVerdict('caution', cautionReasons);
  }

  // --- 5. Use it — every precondition asserted explicitly. Any
  // failure here is a rule bug, so fail closed to caution rather
  // than fall through to "Use it" (the 74.9 gap, finding 20).
  const releaseConditionMet =
    input.releasesKnown &&
    (!input.hasEverReleased ||
      (input.daysSinceLatestRelease !== null &&
        input.daysSinceLatestRelease < RELEASE_STALE_DAYS));
  const useItPreconditionsMet =
    !input.archived &&
    scoreRaw !== null &&
    scoreRaw >= USE_IT_MIN_SCORE &&
    coverageRaw >= USE_IT_MIN_COVERAGE &&
    critical === 0 &&
    high === 0 &&
    possibleCritical === 0 &&
    possibleHigh === 0 &&
    devPossibleCritical === 0 &&
    devPossibleHigh === 0 &&
    devCritical === 0 &&
    devHigh === 0 &&
    sc !== null &&
    sc.status !== 'unknown' &&
    sc.status !== 'partial' &&
    sc.riskLabel !== 'elevated' &&
    sc.riskLabel !== 'high' &&
    (input.trajectory === 'growing' || input.trajectory === 'stable') &&
    input.daysSincePush !== null &&
    releaseConditionMet &&
    (input.medianOpenIssueAgeDays === null ||
      input.medianOpenIssueAgeDays <= OLD_OPEN_ISSUE_DAYS);
  if (!useItPreconditionsMet) {
    return makeVerdict('caution', [
      {
        text: 'Not every adoption check could be confirmed from the available evidence.',
        evidenceKey: 'coverage',
      },
    ]);
  }

  const useReasons: VerdictReason[] = [
    {
      text: `Health score ${score}${input.grade ? ` (grade ${input.grade})` : ''} with ${input.coverage}% coverage.`,
      evidenceKey: 'overallScore',
    },
  ];
  if (sc?.status === 'no-manifest') {
    useReasons.push({
      text: 'No dependencies to check — this repository ships no dependency manifest.',
      evidenceKey: 'supplyChain',
    });
  } else if (sc) {
    useReasons.push({
      text:
        sc.totalVulnerabilities === 0
          ? `No known vulnerabilities in ${sc.depsChecked ?? sc.depsScanned} ${(sc.depsChecked ?? sc.depsScanned) === 1 ? 'dependency' : 'dependencies'} checked.`
          : `No high or critical vulnerabilities in ${sc.depsChecked ?? sc.depsScanned} ${(sc.depsChecked ?? sc.depsScanned) === 1 ? 'dependency' : 'dependencies'} checked.`,
      evidenceKey: 'supplyChain',
    });
  }
  useReasons.push({
    text:
      input.trajectory === 'growing'
        ? 'Commit activity is growing.'
        : 'Commit activity is stable.',
    evidenceKey: 'trajectory',
  });
  if (input.daysSincePush !== null) {
    useReasons.push({
      text: `Latest push was ${input.daysSincePush} ${input.daysSincePush === 1 ? 'day' : 'days'} ago.`,
      evidenceKey: 'daysSincePush',
    });
  }
  if (!input.hasEverReleased) {
    useReasons.push({
      text: 'No releases yet — a young project, judged on its activity instead.',
      evidenceKey: 'daysSinceLatestRelease',
    });
  } else if (input.daysSinceLatestRelease !== null) {
    useReasons.push({
      text: `Latest release was ${input.daysSinceLatestRelease} days ago.`,
      evidenceKey: 'daysSinceLatestRelease',
    });
  }
  return makeVerdict('use', useReasons);
}
