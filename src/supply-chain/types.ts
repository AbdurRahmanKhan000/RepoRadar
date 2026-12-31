// Supply-chain risk signals — 0.3.0 ("Trust" release), corrected
// in Batch 7 (0.3.1). The 0–100 health score (model 1.1.0) does
// NOT change because of anything in this module: supply-chain
// data feeds the verdict only. The language here is deliberate —
// "supply-chain risk signals", never "secure" or "safe".
//
// Batch 7 honesty rules:
//   - A version RANGE is not an installed version. Findings at
//     the range minimum are "possible", never "confirmed".
//   - Development dependencies are reported separately and never
//     alone drive a "Stay away" verdict.
//   - Non-registry specifications (file:, git:, URLs, ...) are
//     unchecked, never parsed into fake registry versions.
//   - A manifest that could not be read makes the result
//     'partial' (or 'unknown' when none could be read) — never
//     a clean score.

import type { ProviderErrorData, RateLimitInfo } from '../domain/repository';

/** Package ecosystems RepoRadar reads in 0.3.0. */
export type Ecosystem = 'npm' | 'pypi' | 'go' | 'cargo' | 'rubygems';

/** OSV ecosystem names, which differ from ours in two cases. */
export const OSV_ECOSYSTEM: Record<Ecosystem, string> = {
  npm: 'npm',
  pypi: 'PyPI',
  go: 'Go',
  cargo: 'crates.io',
  rubygems: 'RubyGems',
};

/** deps.dev system names. */
export const DEPS_DEV_SYSTEM: Record<Ecosystem, string> = {
  npm: 'npm',
  pypi: 'pypi',
  go: 'go',
  cargo: 'cargo',
  rubygems: 'rubygems',
};

/** 'none' is a real CVSS 0.0 — scored, and deducts nothing.
 *  'unknown' means no severity could be resolved. */
export type SeverityLevel = 'critical' | 'high' | 'medium' | 'low' | 'none' | 'unknown';

/** How a declared version specification relates to an installed
 *  version:
 *   - 'exact': the manifest pins one concrete version; a finding
 *     at that version is confirmed.
 *   - 'range': the manifest allows a range; only the range
 *     minimum is checked, so a finding is possible, not
 *     confirmed — the lockfile may install a patched version.
 *   - 'unpinned': no version at all (*, latest, bare name).
 *   - 'non-registry': file:/link:/workspace:/git:/URL/catalog:
 *     and friends — not a registry package, never checked
 *     against a registry version. */
export type SpecKind = 'exact' | 'range' | 'unpinned' | 'non-registry';

/** One direct dependency found in a manifest. `checkVersion` is
 *  the concrete version OSV is queried with: the pinned version
 *  for 'exact', the range minimum for 'range'; null for
 *  'unpinned'/'non-registry' — those are never claimed
 *  vulnerability-free, they are counted as unchecked
 *  (`osvChecked: false`). */
export interface DependencyInfo {
  /** Registry package name. For an npm `npm:` alias this is the
   *  real package; `declaredName` keeps the alias key. */
  name: string;
  declaredName?: string;
  ecosystem: Ecosystem;
  /** Raw version spec from the manifest, e.g. "^4.17.21". */
  versionSpec: string | null;
  specKind: SpecKind;
  checkVersion: string | null;
  dev: boolean;
  manifestPath: string;
  osvChecked: boolean;
  /** ISO timestamp of the dependency's latest release, or null
   *  when deps.dev had no record of it (unknown, never abandoned). */
  latestReleaseAt: string | null;
  /** True when the latest release is older than 24 calendar
   *  months; null when the release date is unknown. */
  abandoned: boolean | null;
}

export interface VulnerabilityInfo {
  /** CVE / GHSA / OSV id, e.g. "CVE-2020-8203". */
  id: string;
  /** Other ids for the same advisory (CVE/GHSA alias set),
   *  deduplicated so one advisory counts once. */
  aliases?: string[];
  packageName: string;
  ecosystem: Ecosystem;
  /** The version that was checked, when one was known. */
  version: string | null;
  /** The declared spec the checked version came from. */
  versionSpec?: string | null;
  /** 'confirmed' only for an exact pin; a range finding is
   *  'possible' — the range allows a vulnerable version, the
   *  installed version was not confirmed. Absent on pre-Batch-7
   *  cached entries, which must be treated as 'possible'. */
  confirmation?: 'confirmed' | 'possible';
  /** True when the dependency is a development dependency. */
  dev?: boolean;
  severity: SeverityLevel;
  /** Highest CVSS score OSV reported, null when OSV gave none. */
  cvssScore: number | null;
  summary: string;
}

export interface ManifestInfo {
  path: string;
  ecosystem: Ecosystem;
  depCount: number;
  /** True when the manifest existed but could not be fetched or
   *  parsed — its dependencies are unknown, not zero. */
  failed?: boolean;
}

export type SupplyChainStatus = 'ok' | 'partial' | 'no-manifest' | 'unknown';

export type RiskLabel = 'low' | 'moderate' | 'elevated' | 'high';

/** The supply-chain result for one repository. `status` is
 *  'unknown' when the vulnerability check itself failed (OSV or
 *  manifest discovery, or every manifest unreadable) — the risk
 *  score is then null, never a guess. 'partial' means at least
 *  one manifest could not be read: the score covers only what
 *  was read and is provisional. 'no-manifest' means the
 *  repository has no supported dependency manifest at the root:
 *  there is nothing to check, which is information, not an error. */
export interface SupplyChainData {
  status: SupplyChainStatus;
  /** True when the check was deliberately deferred to save
   *  GitHub request budget (Batch 3): status stays 'unknown',
   *  the score stays null, and the UI says "refresh later"
   *  instead of implying the check ran and failed. */
  deferred?: boolean;
  /** Batch 9 progressive rendering: the check is still in
   *  flight. Status stays 'unknown' (never clean) and the
   *  verdict withholds "Use it" until this resolves. */
  pending?: boolean;
  /** Latest GitHub rate-limit state observed during the check,
   *  so the panel's budget line reflects the last spend, not
   *  the first (Batch 3). Absent on older cached entries. */
  rateLimit?: RateLimitInfo | null;
  manifests: ManifestInfo[];
  dependencies: DependencyInfo[];
  vulnerabilities: VulnerabilityInfo[];
  /** 0–100 risk score, null when unknown. See
   *  src/supply-chain/scoring.ts for the deterministic formula. */
  riskScore: number | null;
  riskLabel: RiskLabel | null;
  /** True when the score rests on incomplete evidence (a failed
   *  manifest, unchecked abandonment, capped dependency list):
   *  shown as provisional, never as an exact figure. */
  provisional?: boolean;
  /** Unique direct dependencies found (deduplicated). */
  depsScanned: number;
  /** Of those, how many were actually checked against OSV
   *  (exact/range registry specs). The rest are unchecked.
   *  Absent on older cached entries. */
  depsChecked?: number;
  vulnerableDeps: number;
  totalVulnerabilities: number;
  /** Count of abandoned direct dependencies among those checked;
   *  null when no release date could be determined at all, so
   *  abandonment is entirely unknown. */
  abandonedDeps: number | null;
  /** Dependencies whose release date was determined (the
   *  denominator for abandonedDeps: "X abandoned, Y of Z
   *  checked"). Absent on older cached entries. */
  abandonedChecked?: number;
  /** True when a recognised lockfile for a present manifest's
   *  ecosystem exists at the repo root. */
  hasLockfile: boolean;
  /** Lockfile names found at the root, e.g. ["bun.lock"]. */
  lockfiles?: string[];
  /** Manifest paths that could not be fetched or parsed. */
  failedManifests?: string[];
  /** Supply-chain risk model version that produced riskScore
   *  (Batch 10: surfaced like the score/verdict model versions
   *  instead of defined-and-unused). Absent on older cache. */
  modelVersion?: string;
  /** Why parts of the check degraded (manifest fetch/parse
   *  failure, deps.dev lookup failures) — recorded, never
   *  swallowed silently (Batch 10). */
  diagnostics?: string[];
  /** True when the 50-dependency cap was hit (more exist). */
  truncated: boolean;
  /** The failure that made this result unknown, if any. */
  error: ProviderErrorData | null;
  fetchedAt: string;
}
