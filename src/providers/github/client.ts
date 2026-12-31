// Typed GitHub REST client — spec §9.3 / §10.3.
// Responsibilities, in order:
//   1. One place that talks to api.github.com (no fetch() scattered
//      through the UI or the scoring engine).
//   2. Rate-limit awareness: parse x-ratelimit-* + Retry-After on
//      every response, surface them, never retry blindly.
//   3. Bounded retries: network failures, 5xx, and a 429 whose
//      Retry-After is short — max 3 attempts, exponential backoff
//      with jitter. An exhausted primary rate limit is NEVER
//      retried before its reset (retrying spends nothing but time
//      and delays the honest "resets at …" message), and other
//      4xx (404/401/403/409/422…) are never retried.
//   4. Request coalescing: concurrent identical GETs share one
//      in-flight request, so the panel + popup cannot double-spend
//      the 60/hour unauthenticated budget.
//   5. Conditional requests: If-None-Match / 304 support via ETag.
//
// No token in V1 (FR-15 is P2). When a token is added later it goes
// through this client only, stored locally, never logged.

import { z } from 'zod';

import { ProviderError, type RateLimitInfo } from '../../domain/repository';
import { isRateLimitExhausted, parseRateLimit } from '../../api/rate-limit';

export interface GitHubRequestOptions {
  etag?: string;
  signal?: AbortSignal;
  /** Per-request timeout in ms. A hung request must not hang the
   *  panel forever (Batch 3); defaults to REQUEST_TIMEOUT_MS. */
  timeoutMs?: number;
}

/** Default per-request timeout: generous for a slow connection,
 *  finite so the panel always settles into an honest state. */
export const REQUEST_TIMEOUT_MS = 15_000;

export interface GitHubResponse<T> {
  data: T;
  etag: string | null;
  rateLimit: RateLimitInfo;
  notModified: boolean;
  fetchedAt: string;
  /** Pagination truth from the Link header (Batch 8): true when
   *  rel="next" is present, false when a Link header exists
   *  without it, null when GitHub sent no Link header at all
   *  (caller falls back to the full-page heuristic). A full page
   *  with no next page is complete, not truncated. */
  hasNextPage: boolean | null;
}

/** Parse a GitHub Link header for rel="next". */
export function linkHasNextPage(header: string | null): boolean | null {
  if (header === null || header.trim() === '') return null;
  return /(?:^|,\s*)<[^>]*>\s*;\s*rel="next"/.test(header);
}

const MAX_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 1000;
/** A 429 is retried in-client only when GitHub asks for a wait
 *  this short or less; anything longer is surfaced to the user
 *  with its reset time instead of silently blocking the panel. */
export const SHORT_RETRY_AFTER_MS = 15_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function backoffMs(attempt: number, retryAfterMs: number | null): number {
  if (retryAfterMs !== null) return Math.min(retryAfterMs, SHORT_RETRY_AFTER_MS);
  // Exponential backoff with jitter: 1s, 2s, 4s ± 25%.
  const base = BASE_BACKOFF_MS * 2 ** attempt;
  return Math.round(base * (0.75 + Math.random() * 0.5));
}

/**
 * Retry policy (pure, unit-tested as a matrix):
 *  - NETWORK_ERROR: retry (transient).
 *  - 5xx (UNKNOWN with a 5xx status): retry.
 *  - 429 with a short Retry-After: retry after that wait.
 *  - Everything else — exhausted primary rate limit, 403
 *    secondary limit, 404/401/409/422 and other 4xx, invalid
 *    responses: never retry. In particular an exhausted primary
 *    limit (remaining = 0) cannot succeed before its reset, so
 *    retrying it only delays the honest reset message.
 */
export function isRetryableError(error: ProviderError): boolean {
  if (error.code === 'NETWORK_ERROR') return true;
  if (error.code === 'UNKNOWN') {
    return error.status !== null && error.status >= 500 && error.status < 600;
  }
  if (error.code === 'RATE_LIMITED') {
    if (isRateLimitExhausted(error.rateLimit)) return false;
    return (
      error.status === 429 &&
      error.rateLimit?.retryAfterMs !== null &&
      error.rateLimit?.retryAfterMs !== undefined &&
      error.rateLimit.retryAfterMs <= SHORT_RETRY_AFTER_MS
    );
  }
  return false;
}

export class GitHubApiClient {
  readonly apiBase = 'https://api.github.com';
  private readonly inFlight = new Map<string, Promise<GitHubResponse<unknown>>>();
  private readonly fetchFn: typeof fetch;

  constructor(fetchFn: typeof fetch = fetch) {
    // fetch must run with the global scope as its receiver. Calling
    // it as a method of this client (this.fetchFn(...)) throws
    // "Illegal invocation" in a service worker — which used to make
    // EVERY request fail with NETWORK_ERROR, even on a perfect
    // connection (the owner's live-Chrome "Could not reach GitHub"
    // was this bug, not his network). Binding once here fixes every
    // call site below. Fixes 0.2.1.
    this.fetchFn = fetchFn.bind(globalThis);
  }

  async request<T>(
    path: string,
    schema: z.ZodType<T>,
    options: GitHubRequestOptions = {},
  ): Promise<GitHubResponse<T>> {
    const key = `GET ${path}|${options.etag ?? ''}`;
    const existing = this.inFlight.get(key);
    if (existing) return existing as Promise<GitHubResponse<T>>;

    const promise = this.requestWithRetries<T>(path, schema, options);
    this.inFlight.set(key, promise as Promise<GitHubResponse<unknown>>);
    try {
      return await promise;
    } finally {
      this.inFlight.delete(key);
    }
  }

  private async requestWithRetries<T>(
    path: string,
    schema: z.ZodType<T>,
    options: GitHubRequestOptions,
  ): Promise<GitHubResponse<T>> {
    let lastError: ProviderError | null = null;

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        return await this.requestOnce<T>(path, schema, options);
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        lastError = error;
        if (!isRetryableError(error) || attempt === MAX_ATTEMPTS - 1) throw error;
        await sleep(backoffMs(attempt, error.rateLimit?.retryAfterMs ?? null));
      }
    }
    // Unreachable: the loop either returns or throws.
    throw lastError ?? new ProviderError('UNKNOWN', 'GitHub request failed');
  }

  private async requestOnce<T>(
    path: string,
    schema: z.ZodType<T>,
    options: GitHubRequestOptions,
  ): Promise<GitHubResponse<T>> {
    const headers = new Headers({
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    });
    if (options.etag) headers.set('If-None-Match', options.etag);

    let response: Response;
    // Every request carries a timeout signal, combined with any
    // caller signal. Without it a hung connection hangs the
    // panel with no error and no way out (Batch 3).
    const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = options.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;
    try {
      response = await this.fetchFn(`${this.apiBase}${path}`, {
        headers,
        signal,
      });
    } catch (error) {
      if (timeoutSignal.aborted && !(options.signal?.aborted ?? false)) {
        // Our timeout fired, not the caller's cancellation. A
        // timeout is not retried (UNKNOWN with no status): the
        // connection already proved it cannot answer in time,
        // and retrying would triple the wait.
        throw new ProviderError(
          'UNKNOWN',
          `GitHub did not respond within ${Math.round(timeoutMs / 1000)} seconds. Check your connection and try again.`,
          { detail: `TimeoutError: no response within ${timeoutMs}ms` },
        );
      }
      if (error instanceof Error && error.name === 'AbortError') throw error;
      // Keep the raw failure: without it a NETWORK_ERROR is a dead
      // end — the panel cannot tell a blocked api.github.com from a
      // dead connection. The detail is only the error's name/message.
      const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      throw new ProviderError(
        'NETWORK_ERROR',
        'Could not reach GitHub. Check your connection and try again.',
        { detail },
      );
    }

    const rateLimit = parseRateLimit(response.headers);
    const fetchedAt = new Date().toISOString();
    const etag = response.headers.get('etag');

    if (response.status === 204) {
      // No content: e.g. contributors/stats for an empty
      // repository. A dedicated signal so the provider can map
      // it to an honest empty sample instead of INVALID_RESPONSE.
      throw new EmptyResponseError(rateLimit, etag, fetchedAt);
    }

    if (response.status === 304) {
      // Caller handles a 304 by using its cached body; signal it with
      // a dedicated error the service catches — the client itself has
      // no cache, so it cannot return data it never received.
      throw new NotModifiedError(rateLimit, etag, fetchedAt);
    }

    if (response.status === 404) {
      throw new ProviderError('NOT_FOUND', 'Repository not found on GitHub.', {
        rateLimit,
        status: 404,
      });
    }
    if (response.status === 401) {
      throw new ProviderError('UNAUTHORIZED', 'GitHub rejected the request (401).', {
        rateLimit,
        status: 401,
      });
    }
    if (response.status === 403 || response.status === 429) {
      // Rate-limited when the primary window is exhausted, when
      // GitHub sent Retry-After (its secondary/abuse limit answers
      // 403 with Retry-After while primary budget remains — that
      // is a rate limit, not a plain refusal), or on any 429.
      const rateLimited =
        isRateLimitExhausted(rateLimit) ||
        rateLimit.retryAfterMs !== null ||
        response.status === 429;
      if (rateLimited) {
        throw new ProviderError('RATE_LIMITED', 'GitHub API rate limit reached.', {
          rateLimit,
          status: response.status,
        });
      }
      throw new ProviderError(
        'FORBIDDEN',
        'GitHub refused this request (403). The repository may be unavailable to unauthenticated requests.',
        { rateLimit, status: response.status },
      );
    }
    if (!response.ok) {
      throw new ProviderError('UNKNOWN', `GitHub request failed (${response.status}).`, {
        rateLimit,
        status: response.status,
      });
    }

    let json: unknown;
    try {
      json = await response.json();
    } catch {
      throw new ProviderError('INVALID_RESPONSE', 'GitHub returned a response RepoRadar could not read.', {
        rateLimit,
        status: response.status,
      });
    }

    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new ProviderError(
        'INVALID_RESPONSE',
        'GitHub returned data in an unexpected shape. RepoRadar did not guess at the missing fields.',
        { rateLimit, status: response.status },
      );
    }

    return {
      data: parsed.data,
      etag,
      rateLimit,
      notModified: false,
      fetchedAt,
      hasNextPage: linkHasNextPage(response.headers.get('link')),
    };
  }
}

/** Thrown (and caught by the service) when the API answers 304. */
export class NotModifiedError extends Error {
  readonly rateLimit: RateLimitInfo;
  readonly etag: string | null;
  readonly fetchedAt: string;

  constructor(rateLimit: RateLimitInfo, etag: string | null, fetchedAt: string) {
    super('Not modified');
    this.name = 'NotModifiedError';
    this.rateLimit = rateLimit;
    this.etag = etag;
    this.fetchedAt = fetchedAt;
  }
}

/** Thrown when the API answers 204 No Content (empty repo
 *  endpoints). The provider maps it per endpoint. */
export class EmptyResponseError extends Error {
  readonly rateLimit: RateLimitInfo;
  readonly etag: string | null;
  readonly fetchedAt: string;

  constructor(rateLimit: RateLimitInfo, etag: string | null, fetchedAt: string) {
    super('No content');
    this.name = 'EmptyResponseError';
    this.rateLimit = rateLimit;
    this.etag = etag;
    this.fetchedAt = fetchedAt;
  }
}
