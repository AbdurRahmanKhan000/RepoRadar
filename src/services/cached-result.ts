// Cache-only results: the Batch 9 cache-first paint and the
// popup's zero-network score summary.
import { buildReport } from '../analysis/scoring';
import { analyzeTrajectory } from '../analysis/trajectory';
import { buildVerdict } from '../analysis/verdict';
import { emptyActivityData, normalizeActivityData, type ActivityData } from '../domain/activity';
import type { AnalysisStageTimings, RepositoryReport } from '../domain/report';
import {
  normalizeCachedFacts,
  normalizeCachedLanguages,
  type LanguageBreakdown,
  type OverviewResult,
  type RepoRef,
  type RepositoryFacts,
} from '../domain/repository';
import {
  ACTIVITY_TTL_MS,
  CORE_TTL_MS,
  LANGUAGES_TTL_MS,
  SUPPLY_CHAIN_TTL_MS,
  cacheKeyForActivity,
  cacheKeyForLanguages,
  cacheKeyForRepo,
  cacheKeyForSupplyChain,
  type CacheStore,
} from '../storage/cache';
import type { SupplyChainData } from '../supply-chain/types';
import {
  activitySampleCount,
  buildOverviewResult,
  pendingSupplyChain,
  verdictInput,
  type ReportResult,
} from './result-assembly';


/** Build a renderable result purely from cache (Batch 9
 *  cache-first paint). Null when no cached repository +
 *  activity exist — a score without activity would mislead.
 *  Supply chain may be absent: it renders pending. */
export async function buildCachedResult(
  cache: CacheStore,
  ref: RepoRef,
  nowMs: number,
  timings: AnalysisStageTimings,
): Promise<ReportResult | null> {
  const [rawRepo, rawLang, rawActivity, rawSupply] = (await cache.getManyWithTtl([
    { key: cacheKeyForRepo(ref.platform, ref.owner, ref.repo), ttlMs: CORE_TTL_MS },
    { key: cacheKeyForLanguages(ref.platform, ref.owner, ref.repo), ttlMs: LANGUAGES_TTL_MS },
    { key: cacheKeyForActivity(ref.platform, ref.owner, ref.repo), ttlMs: ACTIVITY_TTL_MS },
    { key: cacheKeyForSupplyChain(ref.platform, ref.owner, ref.repo), ttlMs: SUPPLY_CHAIN_TTL_MS },
  ])) as [
    { entry: { value: RepositoryFacts }; stale: boolean } | null,
    { entry: { value: LanguageBreakdown }; stale: boolean } | null,
    { entry: { value: ActivityData }; stale: boolean } | null,
    { entry: { value: SupplyChainData }; stale: boolean } | null,
  ];
  const facts = rawRepo ? normalizeCachedFacts(rawRepo.entry.value) : null;
  if (!rawRepo || !facts) return null;
  let activityEntry = rawActivity;
  let supplyEntry = rawSupply;
  if (!activityEntry && (facts.owner !== ref.owner || facts.name !== ref.repo)) {
    // Activity/supply are cached under the canonical identity.
    [activityEntry, supplyEntry] = (await cache.getManyWithTtl([
      { key: cacheKeyForActivity(ref.platform, facts.owner, facts.name), ttlMs: ACTIVITY_TTL_MS },
      { key: cacheKeyForSupplyChain(ref.platform, facts.owner, facts.name), ttlMs: SUPPLY_CHAIN_TTL_MS },
    ])) as [
      { entry: { value: ActivityData }; stale: boolean } | null,
      { entry: { value: SupplyChainData }; stale: boolean } | null,
    ];
  }
  if (!activityEntry) return null;
  const activity = normalizeActivityData(activityEntry.entry.value);
  if (activitySampleCount(activity) === 0) return null;
  const languages = rawLang ? normalizeCachedLanguages(rawLang.entry.value) : null;
  const stale = rawRepo.stale || activityEntry.stale;
  const overview = buildOverviewResult(ref, facts, languages, {
    fromCache: true,
    stale,
    languagesError: null,
    liveError: null,
    rateLimit: null,
  });
  const report = buildReport(facts, activity, {
    nowMs,
    evidence: overview.evidence,
    stale,
  });
  const trajectory = analyzeTrajectory(activity.commitActivity, activity.releases, nowMs, {
    releasesTruncated: activity.truncated.releases,
  });
  const supplyChain =
    supplyEntry && supplyEntry.entry.value?.status !== 'unknown'
      ? supplyEntry.entry.value
      : pendingSupplyChain(nowMs);
  return {
    overview,
    report,
    activity,
    activityErrors: activity.errors,
    trajectory,
    supplyChain,
    verdict: buildVerdict(
      verdictInput(facts, activity, report, supplyChain, trajectory, nowMs),
    ),
    timings,
  };
}


/**
 * Cache-only score summary for the popup (Batch 3). Reads
 * only the local cache — ZERO network requests, always. The
 * popup used to run a full analysis (~16 GitHub requests of
 * the 60/hour budget) just to show a score. Returns null
 * when no cached repository exists; the popup then says
 * "open analysis to score" honestly instead of spending.
 */
export async function getCachedReportSummary(
  cache: CacheStore,
  ref: RepoRef,
  nowMs: number = Date.now(),
): Promise<{ overview: OverviewResult; report: RepositoryReport } | null> {
  const [rawCachedRepo, rawCachedLang, cachedActivity] = (await cache.getManyWithTtl([
    { key: cacheKeyForRepo(ref.platform, ref.owner, ref.repo), ttlMs: CORE_TTL_MS },
    { key: cacheKeyForLanguages(ref.platform, ref.owner, ref.repo), ttlMs: LANGUAGES_TTL_MS },
    { key: cacheKeyForActivity(ref.platform, ref.owner, ref.repo), ttlMs: ACTIVITY_TTL_MS },
  ])) as [
    { entry: { value: RepositoryFacts }; stale: boolean } | null,
    { entry: { value: LanguageBreakdown }; stale: boolean } | null,
    { entry: { value: ActivityData }; stale: boolean } | null,
  ];
  const sanitizedFacts = rawCachedRepo ? normalizeCachedFacts(rawCachedRepo.entry.value) : null;
  if (!rawCachedRepo || !sanitizedFacts) return null;
  const cachedRepo = {
    ...rawCachedRepo,
    entry: { ...rawCachedRepo.entry, value: sanitizedFacts },
  };
  const sanitizedLang = rawCachedLang ? normalizeCachedLanguages(rawCachedLang.entry.value) : null;
  const cachedLang =
    rawCachedLang && sanitizedLang
      ? { ...rawCachedLang, entry: { ...rawCachedLang.entry, value: sanitizedLang } }
      : null;
  const activity = cachedActivity
    ? normalizeActivityData(cachedActivity.entry.value)
    : emptyActivityData(cachedRepo.entry.value.fetchedAt);
  const overview = buildOverviewResult(
    ref,
    cachedRepo.entry.value,
    cachedLang?.entry.value ?? null,
    {
      fromCache: true,
      stale: cachedRepo.stale || (cachedLang?.stale ?? false),
      languagesError: null,
      liveError: null,
      rateLimit: null,
    },
  );
  const report = buildReport(overview.facts, activity, {
    nowMs,
    evidence: overview.evidence,
    stale: overview.stale,
  });
  return { overview, report };
}

