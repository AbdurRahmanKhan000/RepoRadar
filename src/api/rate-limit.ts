// GitHub rate-limit header parsing — spec §10.3.
// GitHub documents 60 req/hour unauthenticated and 5,000/hour
// authenticated in common cases; secondary limits also apply.
// We never guess: when a header is absent, the field stays null.

import type { RateLimitInfo } from '../domain/repository';

function toInt(value: string | null): number | null {
  if (value === null) return null;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : null;
}

/**
 * Parse a Retry-After header in either form HTTP allows
 * (RFC 9110 §10.2.3): delay-seconds ("120") or an HTTP-date
 * ("Wed, 21 Oct 2015 07:28:00 GMT"). Returns ms to wait from
 * `nowMs`, clamped at 0; null when absent or unparseable.
 */
export function parseRetryAfterMs(value: string | null, nowMs = Date.now()): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10) * 1000;
  // HTTP-date always ends in GMT; requiring it stops Date.parse
  // from "successfully" reading garbage like "-5" as a year.
  if (!/GMT$/i.test(trimmed)) return null;
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - nowMs);
  return null;
}

export function parseRateLimit(headers: Headers, nowMs = Date.now()): RateLimitInfo {
  const limit = toInt(headers.get('x-ratelimit-limit'));
  const remaining = toInt(headers.get('x-ratelimit-remaining'));
  const resetSeconds = toInt(headers.get('x-ratelimit-reset'));
  const retryAfterMs = parseRetryAfterMs(headers.get('retry-after'), nowMs);

  return {
    limit,
    remaining,
    resetAtMs: resetSeconds !== null ? resetSeconds * 1000 : null,
    retryAfterMs,
    // Absolute "do not retry before" instant, so the panel can
    // count down to it long after the response arrived.
    retryAtMs: retryAfterMs !== null ? nowMs + retryAfterMs : null,
    source: 'x-ratelimit-* headers',
  };
}

/** True when the API says no requests remain in this window. */
export function isRateLimitExhausted(info: RateLimitInfo | null): boolean {
  return info !== null && info.remaining !== null && info.remaining <= 0;
}

/**
 * The latest observed rate-limit state of two observations.
 * Responses arrive in parallel and each reports the budget after
 * its own request, so the observation with the smallest
 * `remaining` is the most recent spend; showing an earlier,
 * larger number would overstate the budget left (Batch 3).
 * An observation with a known remaining always beats one without.
 */
export function mergeLatestRateLimit(
  a: RateLimitInfo | null | undefined,
  b: RateLimitInfo | null | undefined,
): RateLimitInfo | null {
  if (!a) return b ?? null;
  if (!b) return a;
  if (a.remaining === null) return b;
  if (b.remaining === null) return a;
  return b.remaining <= a.remaining ? b : a;
}

/**
 * Epoch ms until which no fresh request should be made after a
 * rate-limit failure. Primary limit exhausted (remaining = 0):
 * the later of the window reset and any Retry-After instant —
 * budget does not return before the reset. Secondary limit
 * (budget remains): the Retry-After instant only; the primary
 * reset is irrelevant because requests remain. Null when GitHub
 * reported neither — the UI must say so, not invent a time.
 */
export function rateLimitWaitUntilMs(info: RateLimitInfo | null | undefined): number | null {
  if (!info) return null;
  const retryAtMs = info.retryAtMs ?? null;
  if (isRateLimitExhausted(info)) {
    const candidates = [info.resetAtMs, retryAtMs].filter(
      (v): v is number => v !== null && Number.isFinite(v),
    );
    return candidates.length > 0 ? Math.max(...candidates) : null;
  }
  return retryAtMs !== null && Number.isFinite(retryAtMs) ? retryAtMs : null;
}

/** True while a known rate-limit wait is still in the future. */
export function isRateLimitWaitActive(
  info: RateLimitInfo | null | undefined,
  nowMs = Date.now(),
): boolean {
  const waitUntil = rateLimitWaitUntilMs(info);
  return waitUntil !== null && waitUntil > nowMs;
}

/** Milliseconds until the primary window resets, or null when
 *  unknown. (Distinct from the rate-limit wait above: a future
 *  reset with budget remaining is normal, not a wait.) */
export function msUntilReset(info: RateLimitInfo | null, nowMs = Date.now()): number | null {
  if (!info || info.resetAtMs === null) return null;
  return Math.max(0, info.resetAtMs - nowMs);
}

/** "12m 05s" / "45s" / "1h 02m" countdown for a remaining wait. */
export function formatCountdown(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  return `${seconds}s`;
}

/** Human "resets in 12m" label for the UI. */
export function resetInLabel(info: RateLimitInfo | null, nowMs = Date.now()): string {
  const ms = msUntilReset(info, nowMs);
  if (ms === null) return 'unknown';
  const minutes = Math.round(ms / 60000);
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}
