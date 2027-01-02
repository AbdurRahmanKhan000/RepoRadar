// Overview stage: repository metadata + languages, cache-first
// with stale fallback (spec §7.1/§9.4). One failed endpoint
// never blanks the other.
import { mergeLatestRateLimit } from '../api/rate-limit';
import {
  ProviderError,
  normalizeCachedFacts,
  normalizeCachedLanguages,
  toErrorData,
  type LanguageBreakdown,
  type OverviewResult,
  type ProviderErrorData,
  type RateLimitInfo,
  type RepoRef,
  type RepositoryFacts,
} from '../domain/repository';
import { getProviderForRef } from '../providers/registry';
import { NotModifiedError } from '../providers/types';
import {
  CORE_TTL_MS,
  LANGUAGES_TTL_MS,
  cacheKeyForLanguages,
  cacheKeyForRepo,
  type CacheStore,
} from '../storage/cache';
import { buildOverviewResult } from './result-assembly';

export interface GetOverviewOptions {
  forceRefresh?: boolean;
  onProgress?: (stage: string) => void;
}

export async function fetchOverview(
  cache: CacheStore,
  ref: RepoRef,
  options: GetOverviewOptions = {},
): Promise<OverviewResult> {
  const provider = getProviderForRef(ref);
  const repoKey = cacheKeyForRepo(ref.platform, ref.owner, ref.repo);
  const langKey = cacheKeyForLanguages(ref.platform, ref.owner, ref.repo);

  // Always read the cache first, even on force-refresh: the
  // cached copy is the fallback when the live request fails.
  // Force-refresh only skips the "fresh enough" shortcut below.
  const [rawCachedRepo, rawCachedLang] = (await cache.getManyWithTtl([
    { key: repoKey, ttlMs: CORE_TTL_MS },
    { key: langKey, ttlMs: LANGUAGES_TTL_MS },
  ])) as [
    Awaited<ReturnType<CacheStore['getWithTtl']>> & { entry: { value: RepositoryFacts } } | null,
    Awaited<ReturnType<CacheStore['getWithTtl']>> & { entry: { value: LanguageBreakdown } } | null,
  ];
  // Cached values are untrusted (Batch 8): validate/repair
  // counts, dates, canonical identity, watchers provenance and
  // language percentages; an unrepairable entry is no cache.
  const sanitizedFacts = rawCachedRepo ? normalizeCachedFacts(rawCachedRepo.entry.value) : null;
  const cachedRepo =
    rawCachedRepo && sanitizedFacts
      ? { ...rawCachedRepo, entry: { ...rawCachedRepo.entry, value: sanitizedFacts } }
      : null;
  const sanitizedLang = rawCachedLang ? normalizeCachedLanguages(rawCachedLang.entry.value) : null;
  const cachedLang =
    rawCachedLang && sanitizedLang
      ? { ...rawCachedLang, entry: { ...rawCachedLang.entry, value: sanitizedLang } }
      : null;

  const repoFresh = !options.forceRefresh && cachedRepo !== null && !cachedRepo.stale;
  const langFresh = !options.forceRefresh && cachedLang !== null && !cachedLang.stale;

  if (repoFresh && langFresh) {
    return buildOverviewResult(ref, cachedRepo.entry.value, cachedLang.entry.value, {
      fromCache: true,
      stale: false,
      languagesError: null,
      liveError: null,
      rateLimit: null,
    });
  }

  // Repository + languages fetch in PARALLEL when both are
  // needed (Batch 3): they are independent, and running them
  // sequentially only added latency. Each outcome is handled
  // separately below, so one failure never blanks the other.
  options.onProgress?.('repository');
  type RepoOutcome =
    | { facts: RepositoryFacts; rateLimit: RateLimitInfo | null; error: null }
    | { facts: null; rateLimit: RateLimitInfo | null; error: ProviderError };
  type LangOutcome =
    | { languages: LanguageBreakdown; rateLimit: RateLimitInfo | null; error: null; usedStale: boolean }
    | { languages: LanguageBreakdown | null; rateLimit: RateLimitInfo | null; error: ProviderErrorData; usedStale: boolean };

  const fetchRepo = async (): Promise<RepoOutcome> => {
    if (repoFresh) return { facts: cachedRepo.entry.value, rateLimit: null, error: null };
    try {
      const etag = cachedRepo?.entry.etag ?? undefined;
      const res = await provider.getRepository(ref, { etag });
      await cache.set(repoKey, { value: res.data, fetchedAt: res.fetchedAt, etag: res.etag });
      return { facts: res.data, rateLimit: res.rateLimit, error: null };
    } catch (error) {
      if (error instanceof NotModifiedError && cachedRepo) {
        // 304: the cached body is still current, and the
        // revalidation itself is fresh evidence — update
        // fetchedAt/ETag so the next open does not revalidate
        // again, and do not label the result stale.
        const facts = { ...cachedRepo.entry.value, fetchedAt: error.fetchedAt };
        await cache.set(repoKey, {
          value: facts,
          fetchedAt: error.fetchedAt,
          etag: error.etag ?? cachedRepo.entry.etag,
        });
        return { facts, rateLimit: error.rateLimit, error: null };
      }
      if (error instanceof ProviderError) {
        return { facts: null, rateLimit: error.rateLimit, error };
      }
      throw error;
    }
  };

  const fetchLanguages = async (): Promise<LangOutcome> => {
    if (langFresh) {
      return { languages: cachedLang.entry.value, rateLimit: null, error: null, usedStale: false };
    }
    try {
      const etag = cachedLang?.entry.etag ?? undefined;
      const res = await provider.getLanguages(ref, { etag });
      await cache.set(langKey, { value: res.data, fetchedAt: res.fetchedAt, etag: res.etag });
      return { languages: res.data, rateLimit: res.rateLimit, error: null, usedStale: false };
    } catch (error) {
      if (error instanceof NotModifiedError && cachedLang) {
        // 304: same freshness refresh as the repository entry.
        const languages = { ...cachedLang.entry.value, fetchedAt: error.fetchedAt };
        await cache.set(langKey, {
          value: languages,
          fetchedAt: error.fetchedAt,
          etag: error.etag ?? cachedLang.entry.etag,
        });
        return { languages, rateLimit: error.rateLimit, error: null, usedStale: false };
      }
      if (error instanceof ProviderError) {
        // Keep any stale cached languages as a labelled fallback.
        return {
          languages: cachedLang?.entry.value ?? null,
          rateLimit: error.rateLimit,
          error: toErrorData(error),
          usedStale: cachedLang?.stale ?? false,
        };
      }
      throw error;
    }
  };

  const [repoOutcome, langOutcome] = await Promise.all([fetchRepo(), fetchLanguages()]);
  const rateLimit = mergeLatestRateLimit(repoOutcome.rateLimit, langOutcome.rateLimit);

  if (repoOutcome.facts === null) {
    // No live facts. With a stale cached copy, return it labelled
    // stale with the live error attached — the UI shows cached data
    // with a warning instead of failing outright. Without one, fail.
    if (cachedRepo && repoOutcome.error) {
      return buildOverviewResult(ref, cachedRepo.entry.value, langOutcome.languages, {
        fromCache: true,
        stale: true,
        languagesError: langOutcome.error,
        liveError: toErrorData(repoOutcome.error),
        rateLimit,
      });
    }
    throw repoOutcome.error ?? new ProviderError('UNKNOWN', 'Repository could not be loaded.');
  }

  // Canonical write-through: when the API identity differs
  // from the requested spelling (rename/case), also store
  // under the canonical keys so the next open by the real
  // name hits this cache instead of spending again.
  const canonicalRepoKey = cacheKeyForRepo(
    ref.platform,
    repoOutcome.facts.owner,
    repoOutcome.facts.name,
  );
  if (canonicalRepoKey !== repoKey) {
    await cache.set(canonicalRepoKey, {
      value: repoOutcome.facts,
      fetchedAt: repoOutcome.facts.fetchedAt,
      etag: cachedRepo?.entry.etag ?? null,
    });
    if (langOutcome.languages) {
      await cache.set(
        cacheKeyForLanguages(ref.platform, repoOutcome.facts.owner, repoOutcome.facts.name),
        {
          value: langOutcome.languages,
          fetchedAt: langOutcome.languages.fetchedAt,
          etag: cachedLang?.entry.etag ?? null,
        },
      );
    }
  }

  options.onProgress?.('done');
  return buildOverviewResult(ref, repoOutcome.facts, langOutcome.languages, {
    fromCache: repoFresh && langFresh,
    stale: langOutcome.usedStale,
    languagesError: langOutcome.error,
    liveError: null,
    rateLimit,
  });
}
