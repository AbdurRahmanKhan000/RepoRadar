// Panel reliability guards (Batch 11) — pure helpers so the
// watchdog/race rules are unit-tested without a browser.

/** How long the panel waits for the first stage event before
 *  declaring the background worker unresponsive. Generous: a
 *  cold service worker + slow GitHub can take seconds, and
 *  per-request timeouts (15s) bound the service itself. The
 *  watchdog only fires when NOTHING has rendered — a rendered
 *  cached/core score is never replaced by a watchdog error. */
export const ANALYSIS_WATCHDOG_MS = 90_000;

export function shouldWatchdogError(status: 'idle' | 'loading' | 'ready' | 'error'): boolean {
  return status === 'loading';
}

/** True when an async completion still belongs to the repo the
 *  panel is showing (retry/compare races after a repo switch). */
export function isSameRepo(
  a: { owner: string; repo: string } | null,
  b: { owner: string; repo: string } | null,
): boolean {
  if (!a || !b) return false;
  return a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase();
}
