import { describe, expect, it } from 'vitest';

import {
  formatCountdown,
  isRateLimitExhausted,
  isRateLimitWaitActive,
  msUntilReset,
  parseRateLimit,
  parseRetryAfterMs,
  rateLimitWaitUntilMs,
  resetInLabel,
} from '../../src/api/rate-limit';

function headers(pairs: Record<string, string>): Headers {
  return new Headers(pairs);
}

describe('parseRateLimit', () => {
  it('reads GitHub x-ratelimit-* headers and Retry-After', () => {
    const info = parseRateLimit(
      headers({
        'x-ratelimit-limit': '60',
        'x-ratelimit-remaining': '59',
        'x-ratelimit-reset': '1794577200',
        'retry-after': '30',
      }),
    );
    expect(info.limit).toBe(60);
    expect(info.remaining).toBe(59);
    expect(info.resetAtMs).toBe(1794577200 * 1000);
    expect(info.retryAfterMs).toBe(30_000);
  });

  it('leaves fields null when headers are absent — never guesses', () => {
    const info = parseRateLimit(headers({}));
    expect(info.limit).toBeNull();
    expect(info.remaining).toBeNull();
    expect(info.resetAtMs).toBeNull();
    expect(info.retryAfterMs).toBeNull();
  });

  it('ignores non-numeric header values', () => {
    const info = parseRateLimit(headers({ 'x-ratelimit-remaining': 'banana' }));
    expect(info.remaining).toBeNull();
  });
});

describe('rate-limit helpers', () => {
  it('detects an exhausted window only when remaining is 0', () => {
    expect(isRateLimitExhausted({ limit: 60, remaining: 0, resetAtMs: null, retryAfterMs: null, source: 'test' })).toBe(true);
    expect(isRateLimitExhausted({ limit: 60, remaining: 1, resetAtMs: null, retryAfterMs: null, source: 'test' })).toBe(false);
    expect(isRateLimitExhausted(null)).toBe(false);
  });

  it('computes ms until reset and a human label', () => {
    const now = 1_000_000;
    const info = { limit: 60, remaining: 0, resetAtMs: now + 12 * 60_000, retryAfterMs: null, source: 'test' };
    expect(msUntilReset(info, now)).toBe(12 * 60_000);
    expect(resetInLabel(info, now)).toBe('12m');
    expect(resetInLabel(null, now)).toBe('unknown');
  });
});

describe('parseRetryAfterMs', () => {
  const now = Date.parse('2026-12-30T18:00:00Z');

  it('parses delay-seconds', () => {
    expect(parseRetryAfterMs('120', now)).toBe(120_000);
    expect(parseRetryAfterMs('0', now)).toBe(0);
  });

  it('parses an HTTP-date', () => {
    const date = new Date(now + 90_000).toUTCString();
    expect(parseRetryAfterMs(date, now)).toBe(90_000);
  });

  it('clamps a past HTTP-date to 0 and rejects garbage', () => {
    expect(parseRetryAfterMs(new Date(now - 5_000).toUTCString(), now)).toBe(0);
    expect(parseRetryAfterMs('banana', now)).toBeNull();
    expect(parseRetryAfterMs('-5', now)).toBeNull();
    expect(parseRetryAfterMs('', now)).toBeNull();
    expect(parseRetryAfterMs(null, now)).toBeNull();
  });

  it('parseRateLimit stamps the absolute retry instant', () => {
    const info = parseRateLimit(headers({ 'retry-after': '30' }), now);
    expect(info.retryAfterMs).toBe(30_000);
    expect(info.retryAtMs).toBe(now + 30_000);
  });
});

describe('rateLimitWaitUntilMs', () => {
  const now = 1_000_000_000;
  const base = { limit: 60, source: 'test' };

  it('primary exhausted: waits for the later of reset and Retry-After', () => {
    expect(
      rateLimitWaitUntilMs({ ...base, remaining: 0, resetAtMs: now + 600_000, retryAfterMs: 60_000, retryAtMs: now + 60_000 }),
    ).toBe(now + 600_000);
    expect(
      rateLimitWaitUntilMs({ ...base, remaining: 0, resetAtMs: now + 60_000, retryAfterMs: 600_000, retryAtMs: now + 600_000 }),
    ).toBe(now + 600_000);
  });

  it('secondary limit (budget remains): waits only for Retry-After, not the primary reset', () => {
    expect(
      rateLimitWaitUntilMs({ ...base, remaining: 50, resetAtMs: now + 3_600_000, retryAfterMs: 120_000, retryAtMs: now + 120_000 }),
    ).toBe(now + 120_000);
  });

  it('normal budget with a future reset is not a wait', () => {
    const info = { ...base, remaining: 59, resetAtMs: now + 3_600_000, retryAfterMs: null, retryAtMs: null };
    expect(rateLimitWaitUntilMs(info)).toBeNull();
    expect(isRateLimitWaitActive(info, now)).toBe(false);
  });

  it('unknown when GitHub reported neither reset nor Retry-After', () => {
    expect(rateLimitWaitUntilMs({ ...base, remaining: 0, resetAtMs: null, retryAfterMs: null })).toBeNull();
    expect(rateLimitWaitUntilMs(null)).toBeNull();
  });

  it('wait is active only before the instant', () => {
    const info = { ...base, remaining: 0, resetAtMs: now + 60_000, retryAfterMs: null, retryAtMs: null };
    expect(isRateLimitWaitActive(info, now)).toBe(true);
    expect(isRateLimitWaitActive(info, now + 60_000)).toBe(false);
    expect(isRateLimitWaitActive(info, now + 61_000)).toBe(false);
  });
});

describe('formatCountdown', () => {
  it('formats seconds, minutes and hours', () => {
    expect(formatCountdown(45_000)).toBe('45s');
    expect(formatCountdown(12 * 60_000 + 5_000)).toBe('12m 05s');
    expect(formatCountdown(3_600_000 + 2 * 60_000)).toBe('1h 02m');
    expect(formatCountdown(0)).toBe('0s');
    expect(formatCountdown(-1)).toBe('0s');
  });
});
