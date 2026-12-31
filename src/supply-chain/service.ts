// Supply-chain orchestration — 0.3.0.
// One analysis, step by step, each step failure-isolated so a
// failed endpoint yields "unknown" for its part only — never a
// blank report and never a guessed score:
//   1. One root-listing request finds the manifests (cap 5) and
//      whether a package-lock.json exists. (Batch 3 replaced the
//      recursive git tree: only root manifests are read, so
//      downloading every path in the repo was pure waste, and
//      its silent truncation could make "no manifest" false.)
//   2. Each manifest is fetched (contents API) and parsed.
//      A failed manifest makes the result 'partial' (or
//      'unknown' when none could be read) — never a clean
//      score from the remainder (Batch 7).
//   3. ONE OSV querybatch covers every dependency that pins a
//      version. An OSV failure makes the whole result 'unknown'
//      (vulnerabilities cannot be claimed absent when the check
//      never ran) — the parsed dependencies are kept for display.
//   4. deps.dev is asked about the first 10 unique registry
//      dependencies, one request each, failure-isolated. The
//      checked denominator is reported ("X abandoned, Y of Z
//      checked"); incomplete abandonment makes the score
//      provisional, never silently exact.
//   5. The deterministic risk score is computed from what is
//      known. Unknown release dates never count as abandoned.

import { mergeLatestRateLimit } from '../api/rate-limit';
import {
  ProviderError,
  toErrorData,
  type ProviderErrorData,
  type RateLimitInfo,
  type RepoRef,
} from '../domain/repository';
import type { RepoProvider } from '../providers/types';
import { DepsDevClient } from './depsdev-client';
import {
  LOCKFILE_EXPECTED,
  MAX_DEPENDENCIES,
  MAX_MANIFESTS,
  dedupeDependencies,
  findLockfiles,
  findManifests,
  hasLockfileFor,
  parseManifest,
} from './manifests';
import { OsvClient } from './osv-client';
import {
  MAX_DEPS_DEV_LOOKUPS,
  SUPPLY_CHAIN_MODEL_VERSION,
  isAbandoned,
  scoreSupplyChainRisk,
} from './scoring';
import type { DependencyInfo, SupplyChainData, VulnerabilityInfo } from './types';


export function unknownSupplyChain(
  fetchedAt: string,
  error: ProviderErrorData | null,
): SupplyChainData {
  return {
    status: 'unknown',
    manifests: [],
    dependencies: [],
    vulnerabilities: [],
    riskScore: null,
    riskLabel: null,
    provisional: true,
    modelVersion: SUPPLY_CHAIN_MODEL_VERSION,
    depsScanned: 0,
    depsChecked: 0,
    vulnerableDeps: 0,
    totalVulnerabilities: 0,
    abandonedDeps: null,
    abandonedChecked: 0,
    hasLockfile: false,
    lockfiles: [],
    failedManifests: [],
    truncated: false,
    error,
    fetchedAt,
    rateLimit: error?.rateLimit ?? null,
  };
}

/** The deferred result: the check deliberately did not run, to
 *  save GitHub request budget (Batch 3). Unknown, never zero,
 *  and labelled so the UI can say "refresh later". */
export function deferredSupplyChain(
  fetchedAt: string,
  rateLimit: RateLimitInfo | null,
): SupplyChainData {
  return {
    ...unknownSupplyChain(fetchedAt, {
      code: 'RATE_LIMITED',
      message: 'Supply-chain check deferred to save GitHub budget — refresh later.',
      status: null,
      detail: null,
      rateLimit,
    }),
    deferred: true,
    rateLimit,
  };
}

export class SupplyChainService {
  private readonly provider: RepoProvider;
  private readonly osv: OsvClient;
  private readonly depsDev: DepsDevClient;

  constructor(provider: RepoProvider, osv?: OsvClient, depsDev?: DepsDevClient) {
    this.provider = provider;
    this.osv = osv ?? new OsvClient();
    this.depsDev = depsDev ?? new DepsDevClient();
  }

  async analyze(ref: RepoRef, nowMs: number): Promise<SupplyChainData> {
    const fetchedAt = new Date(nowMs).toISOString();

    // --- 1. Manifest discovery: one root-listing request. ---
    let rootPaths: string[];
    let listingTruncated = false;
    let rateLimit: RateLimitInfo | null = null;
    try {
      const listing = await this.provider.getRootListing(ref);
      rateLimit = listing.rateLimit;
      listingTruncated = listing.data.truncated;
      rootPaths = listing.data.entries.filter((e) => e.type === 'file').map((e) => e.path);
    } catch (error) {
      if (error instanceof ProviderError) {
        // Rate-limited discovery is a budget deferral, not a
        // mysterious failure: say so plainly (owner Batch 9
        // screenshot showed generic "could not be checked").
        if (error.code === 'RATE_LIMITED') {
          return deferredSupplyChain(fetchedAt, error.rateLimit);
        }
        return unknownSupplyChain(fetchedAt, toErrorData(error));
      }
      throw error;
    }

    const manifests = findManifests(rootPaths).slice(0, MAX_MANIFESTS);
    const lockfiles = findLockfiles(rootPaths);
    const hasLockfile = hasLockfileFor(
      rootPaths,
      manifests.map((m) => m.ecosystem),
    );
    if (manifests.length === 0 && listingTruncated) {
      // The listing was capped, so "no manifest" would be a
      // guess. Unknown is the honest result.
      return {
        ...unknownSupplyChain(fetchedAt, {
          code: 'UNKNOWN',
          message: 'Repository root listing was truncated; dependency manifests could not be ruled out.',
          status: null,
          detail: null,
          rateLimit,
        }),
        truncated: true,
        rateLimit,
      };
    }
    if (manifests.length === 0) {
      return {
        status: 'no-manifest',
        manifests: [],
        dependencies: [],
        vulnerabilities: [],
        riskScore: null,
        riskLabel: null,
        modelVersion: SUPPLY_CHAIN_MODEL_VERSION,
        depsScanned: 0,
        depsChecked: 0,
        vulnerableDeps: 0,
        totalVulnerabilities: 0,
        abandonedDeps: null,
        abandonedChecked: 0,
        hasLockfile,
        lockfiles,
        failedManifests: [],
        truncated: listingTruncated,
        error: null,
        fetchedAt,
        rateLimit,
      };
    }

    // --- 2. Fetch + parse each manifest. A failure is recorded,
    //     never silently treated as an empty manifest. ---
    const parsedDeps: DependencyInfo[] = [];
    const failedManifests: string[] = [];
    const diagnostics: string[] = [];
    let truncated = listingTruncated;
    // Bounded-parallel manifest fetches (Batch 9): up to 4 at
    // once instead of strictly sequential. Budget stays exact:
    // initial concurrency is capped by the reported remaining
    // budget, and a worker never launches after the window is
    // reported exhausted — unlaunched manifests defer the whole
    // check honestly instead of spending guaranteed failures.
    if (
      rateLimit?.remaining !== null &&
      rateLimit?.remaining !== undefined &&
      rateLimit.remaining <= 0
    ) {
      return { ...deferredSupplyChain(fetchedAt, rateLimit), manifests, hasLockfile, lockfiles };
    }
    const manifestResults: (DependencyInfo[] | null)[] = new Array(manifests.length).fill(null);
    let nextManifest = 0;
    let deferredForBudget = false;
    let manifestRateLimited = false;
    const manifestWorker = async () => {
      while (nextManifest < manifests.length) {
        const index = nextManifest++;
        const manifest = manifests[index] as (typeof manifests)[number];
        if (
          rateLimit?.remaining !== null &&
          rateLimit?.remaining !== undefined &&
          rateLimit.remaining <= 0
        ) {
          deferredForBudget = true;
          continue;
        }
        try {
          const res = await this.provider.getFileContent(ref, manifest.path);
          rateLimit = mergeLatestRateLimit(rateLimit, res.rateLimit);
          const parsed = parseManifest(manifest.ecosystem, res.data, manifest.path);
          manifest.depCount = parsed.length;
          manifestResults[index] = parsed;
        } catch (error) {
          // Record WHY (fetch vs parse, error code) instead of
          // swallowing it: diagnostics travel with the result.
          const detail =
            error instanceof ProviderError
              ? `${error.code}${error.status ? ` ${error.status}` : ''}: ${error.message}`
              : error instanceof Error
                ? error.message
                : 'unknown error';
          if (error instanceof ProviderError && error.code === 'RATE_LIMITED') {
            manifestRateLimited = true;
            rateLimit = mergeLatestRateLimit(rateLimit, error.rateLimit);
          }
          diagnostics.push(`Manifest ${manifest.path} could not be read (${detail}).`);
          manifest.depCount = 0;
          manifest.failed = true;
          manifestResults[index] = null;
        }
      }
    };
    const manifestConcurrency = Math.max(
      1,
      Math.min(
        4,
        manifests.length,
        rateLimit?.remaining === null || rateLimit?.remaining === undefined
          ? 4
          : rateLimit.remaining,
      ),
    );
    await Promise.all(
      Array.from({ length: manifestConcurrency }, () => manifestWorker()),
    );
    if (deferredForBudget) {
      return { ...deferredSupplyChain(fetchedAt, rateLimit), manifests, hasLockfile, lockfiles };
    }
    manifests.forEach((manifest, i) => {
      const parsed = manifestResults[i];
      if (parsed) parsedDeps.push(...parsed);
      else failedManifests.push(manifest.path);
    });
    if (manifestRateLimited && failedManifests.length === manifests.length) {
      return { ...deferredSupplyChain(fetchedAt, rateLimit), manifests, hasLockfile, lockfiles, failedManifests, diagnostics };
    }
    if (failedManifests.length === manifests.length) {
      // Every manifest unreadable: dependency risk is unknown,
      // not zero and not "low".
      return {
        ...unknownSupplyChain(fetchedAt, {
          code: 'UNKNOWN',
          message: `Dependency manifest${manifests.length === 1 ? '' : 's'} could not be read (${failedManifests.join(', ')}).`,
          status: null,
          detail: null,
          rateLimit,
        }),
        manifests,
        hasLockfile,
        lockfiles,
        failedManifests,
        truncated,
        rateLimit,
      };
    }
    const partial = failedManifests.length > 0;
    // Dedupe BEFORE the cap and before counting: the same
    // dependency declared twice is one dependency (Batch 7).
    const deduped = dedupeDependencies(parsedDeps);
    if (deduped.length > MAX_DEPENDENCIES) truncated = true;
    const dependencies = deduped.slice(0, MAX_DEPENDENCIES);

    // --- 3+4. ONE OSV batch and the deps.dev lookups run
    //     CONCURRENTLY (Batch 9): they are independent services,
    //     and serialising them was seconds of the first load.
    //     deps.dev lookups are bounded-parallel (4 at once). ---
    const checkable = dependencies.filter((d) => d.osvChecked && d.checkVersion !== null);
    const lookupTargets = [
      ...new Map(
        dependencies
          .filter((d) => d.specKind !== 'non-registry')
          .map((d) => [`${d.ecosystem}:${d.name.toLowerCase()}`, d]),
      ).values(),
    ].slice(0, MAX_DEPS_DEV_LOOKUPS);
    const latestByKey = new Map<string, string | null>();
    const depsDevTask = (async () => {
      let next = 0;
      const worker = async () => {
        while (next < lookupTargets.length) {
          const dep = lookupTargets[next++] as (typeof lookupTargets)[number];
          const key = `${dep.ecosystem}:${dep.name.toLowerCase()}`;
          try {
            latestByKey.set(key, await this.depsDev.getLatestRelease(dep.ecosystem, dep.name));
          } catch (error) {
            diagnostics.push(
              `deps.dev lookup failed for ${dep.ecosystem}:${dep.name} (${error instanceof Error ? error.message : 'unknown error'}); abandonment unknown for it.`,
            );
            latestByKey.set(key, null);
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(4, lookupTargets.length) }, () => worker()),
      );
    })();
    let vulnerabilities: VulnerabilityInfo[] = [];
    try {
      vulnerabilities = await this.osv.queryBatch(
        checkable.map((d) => ({
          name: d.name,
          ecosystem: d.ecosystem,
          version: d.checkVersion as string,
          confirmation: d.specKind === 'exact' ? ('confirmed' as const) : ('possible' as const),
          dev: d.dev,
          versionSpec: d.versionSpec,
        })),
      );
    } catch (error) {
      if (error instanceof ProviderError) {
        return {
          status: 'unknown',
          manifests,
          dependencies,
          vulnerabilities: [],
          riskScore: null,
          riskLabel: null,
          provisional: true,
          modelVersion: SUPPLY_CHAIN_MODEL_VERSION,
          diagnostics,
          depsScanned: dependencies.length,
          depsChecked: 0,
          vulnerableDeps: 0,
          totalVulnerabilities: 0,
          abandonedDeps: null,
          abandonedChecked: 0,
          hasLockfile,
          lockfiles,
          failedManifests,
          truncated,
          error: toErrorData(error),
          fetchedAt,
          rateLimit,
        };
      }
      throw error;
    }

    await depsDevTask;
    let abandonedChecked = 0;
    let abandonedCount = 0;
    for (const dep of dependencies) {
      if (dep.specKind === 'non-registry') continue;
      const latest = latestByKey.get(`${dep.ecosystem}:${dep.name.toLowerCase()}`);
      if (latest === undefined || latest === null) continue;
      dep.latestReleaseAt = latest;
      dep.abandoned = isAbandoned(latest, nowMs);
      if (dep.abandoned === null) continue;
      abandonedChecked++;
      if (dep.abandoned) abandonedCount++;
    }
    // Abandonment is "entirely unknown" only when no dependency
    // produced a date. Otherwise the count is over the checked
    // denominator, reported alongside it — never as a total
    // over all dependencies.
    const abandonedDeps =
      dependencies.length > 0 && abandonedChecked === 0 ? null : abandonedCount;
    const abandonmentIncomplete = abandonedChecked < dependencies.length;

    // --- 5. Deterministic risk score from what is known. ---
    const lockfileExpected = manifests.some((m) => LOCKFILE_EXPECTED.has(m.ecosystem));
    const { score, label, provisional } = scoreSupplyChainRisk({
      vulnerabilities: vulnerabilities.map((v) => ({
        severity: v.severity,
        confirmation: v.confirmation ?? 'possible',
        dev: v.dev ?? false,
      })),
      abandonedCount: abandonedDeps,
      abandonmentIncomplete,
      lockfileExpected,
      hasLockfile,
      partial,
      truncated,
    });
    const vulnerableDeps = new Set(
      vulnerabilities.map((v) => `${v.ecosystem}:${v.packageName}@${v.version ?? ''}`),
    ).size;

    return {
      status: partial ? 'partial' : 'ok',
      manifests,
      dependencies,
      vulnerabilities,
      riskScore: score,
      riskLabel: label,
      provisional,
      modelVersion: SUPPLY_CHAIN_MODEL_VERSION,
      diagnostics,
      depsScanned: dependencies.length,
      depsChecked: checkable.length,
      vulnerableDeps,
      totalVulnerabilities: vulnerabilities.length,
      abandonedDeps,
      abandonedChecked,
      hasLockfile,
      lockfiles,
      failedManifests,
      truncated,
      error: null,
      fetchedAt,
      rateLimit,
    };
  }
}
