// Domain model — spec §16.1 (refined into strict types).
// A RepositoryFacts is L0: observable facts only, no interpretation.
// Unknown values stay null — never zero, never invented (spec §5.1).

export type Platform = 'github' | 'gitlab' | 'bitbucket' | 'codeberg' | 'gitea';

/** A repository on a specific hosting platform. */
export interface RepoRef {
  platform: Platform;
  /** Hostname, e.g. github.com — the provider registry keys on this. */
  host: string;
  owner: string;
  repo: string;
}

export function repoRefId(ref: RepoRef): string {
  // GitHub owner/repo identity is case-insensitive. The display
  // spelling lives in owner/repo; the identity key is lowercased
  // so AbdurRahmanKhan000/arkDrop and abdurrahmankhan000/arkdrop
  // can never become two saved/cache/compare entries (Batch 8).
  return `${ref.platform.toLowerCase()}:${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}`;
}

export function repoRefUrl(ref: RepoRef): string {
  return `https://${ref.host}/${ref.owner}/${ref.repo}`;
}

export interface RepositoryFacts {
  id: string;
  platform: Platform;
  owner: string;
  name: string;
  fullName: string;
  htmlUrl: string;
  description: string | null;
  stars: number;
  forks: number;
  /** People watching/subscribing (GitHub `subscribers_count`).
   *  Null when the API did not report it. Never `watchers_count`:
   *  that legacy field is an alias of the star count, which made
   *  arkDrop show Watchers 1 while GitHub showed 0 watching. */
  watchers: number | null;
  /** Provenance marker so a pre-Batch-8 cached entry (whose
   *  watchers value came from the star alias) can be recognised
   *  and demoted to unknown instead of repeated. */
  watchersSource?: 'subscribers_count' | 'unknown';
  /** GitHub counts open issues AND open pull requests here. See the
   *  evidence limitation on this field — never present it as
   *  "open issues only". */
  openIssuesCount: number;
  primaryLanguage: string | null;
  licenseSpdxId: string | null;
  licenseName: string | null;
  createdAt: string;
  updatedAt: string;
  pushedAt: string | null;
  archived: boolean;
  isFork: boolean;
  /** GitHub `disabled` (access disabled by GitHub). Optional so
   *  pre-Batch-8 cached facts remain readable; undefined means
   *  the older cache did not record it, not false. */
  disabled?: boolean;
  /** GitHub `is_template`. Optional for old-cache compatibility. */
  isTemplate?: boolean;
  /** Repository size in KB as GitHub reports it (`size`), when
   *  present. 0 together with no push is an empty repository. */
  sizeKb?: number | null;
  /** Branch names may contain slashes (feature/foo); the value is
   *  carried verbatim and encoded whole wherever it is used in a
   *  URL/query, never split on '/'. */
  defaultBranch: string;
  fetchedAt: string;
}

export interface LanguageEntry {
  name: string;
  bytes: number;
  /** Percentage of total bytes, allocated in whole tenths by
   *  largest remainder so the entries sum to exactly 100.0
   *  whenever totalBytes > 0 (Batch 8). A language with bytes
   *  but an allocated 0.0 displays as "<0.1%", never "0%". */
  percent: number;
}

/** Display label for a language share: "<0.1%" for a real but
 *  sub-tenth share, otherwise one decimal (trailing ".0" kept
 *  off whole numbers only in compact legends via the caller). */
export function formatLanguagePercent(entry: Pick<LanguageEntry, 'bytes' | 'percent'>): string {
  if (entry.bytes > 0 && entry.percent === 0) return '<0.1%';
  return `${entry.percent.toFixed(1)}%`;
}

export interface LanguageBreakdown {
  entries: LanguageEntry[];
  totalBytes: number;
  fetchedAt: string;
}

export interface EvidenceItem {
  key: string;
  value: number | string | boolean | null;
  /** e.g. "GET /repos/{owner}/{repo}" or "GET /repos/{owner}/{repo}/languages" */
  source: string;
  observedAt: string;
  window?: string;
  limitation?: string;
}

export interface RateLimitInfo {
  /** Requests allowed per window, when the API reports it. */
  limit: number | null;
  remaining: number | null;
  /** Epoch ms when the window resets, when reported. */
  resetAtMs: number | null;
  /** Retry-After in ms, when the API sent one. */
  retryAfterMs: number | null;
  /** Epoch ms before which GitHub asked us not to retry
   *  (response time + Retry-After), when Retry-After was sent.
   *  Optional so older cached entries without it still parse. */
  retryAtMs?: number | null;
  /** Raw source of the numbers, e.g. "x-ratelimit-* headers". */
  source: string;
}

export type ProviderErrorCode =
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'RATE_LIMITED'
  | 'UNAUTHORIZED'
  | 'NETWORK_ERROR'
  | 'INVALID_RESPONSE'
  | 'UNSUPPORTED_PLATFORM'
  | 'UNKNOWN';

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly rateLimit: RateLimitInfo | null;
  readonly status: number | null;
  /** Raw underlying failure, e.g. "TypeError: Failed to fetch".
   *  The human message stays friendly; the detail is what makes a
   *  network failure diagnosable instead of a dead end (fixes
   *  0.2.1). Never contains credentials or tokens — it is only the
   *  fetch error's name and message. */
  readonly detail: string | null;

  constructor(
    code: ProviderErrorCode,
    message: string,
    opts: { rateLimit?: RateLimitInfo | null; status?: number | null; detail?: string | null } = {},
  ) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.rateLimit = opts.rateLimit ?? null;
    this.status = opts.status ?? null;
    this.detail = opts.detail ?? null;
  }
}

/** Plain, message-safe error data. Error *instances* do not survive
 *  chrome.runtime messaging intact (custom fields are lost), so the
 *  service converts ProviderError to this shape before anything
 *  crosses a message boundary. */
export interface ProviderErrorData {
  code: ProviderErrorCode;
  message: string;
  status: number | null;
  /** Raw underlying failure (see ProviderError.detail). */
  detail: string | null;
  /** Rate-limit state at failure time (reset / Retry-After), so
   *  the panel can show when the window resets instead of
   *  throwing that information away at the message boundary. */
  rateLimit: RateLimitInfo | null;
}

/** Convert a ProviderError to its message-safe form. Lives here
 *  (not in the service) so the supply-chain service can use it
 *  without importing the repository service — that would be a
 *  circular import. */
export function toErrorData(error: ProviderError): ProviderErrorData {
  return {
    code: error.code,
    message: error.message,
    status: error.status,
    detail: error.detail,
    rateLimit: error.rateLimit,
  };
}

/** What the side panel renders for one repository (Build 2). */
export interface OverviewResult {
  ref: RepoRef;
  facts: RepositoryFacts;
  languages: LanguageBreakdown | null;
  /** Non-fatal: the languages endpoint failed but the repo loaded. */
  languagesError: ProviderErrorData | null;
  /** Fatal-for-live-data: the live repo fetch failed, but the facts
   *  below are a stale cached copy, labelled by `stale: true`. */
  liveError: ProviderErrorData | null;
  evidence: EvidenceItem[];
  rateLimit: RateLimitInfo | null;
  fromCache: boolean;
  /** True when any part of the result is stale cached data. */
  stale: boolean;
  fetchedAt: string;
}

// --- Cached-value normalisation (Batch 8) ---------------------
// Cache entries written by older builds are untrusted input:
// counts/dates were unvalidated, watchers duplicated stars, the
// owner came from the URL instead of the API, and language
// percentages could sum to 99.9. These normalizers validate and
// repair what can be repaired honestly; anything unrepairable
// returns null (no cache) rather than rendering nonsense.

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function isCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}
function isValidDateString(v: unknown): v is string {
  return typeof v === 'string' && Number.isFinite(Date.parse(v));
}
function stringOrNull(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/** Validate/repair cached RepositoryFacts. Returns null when the
 *  entry cannot be trusted at all. */
export function normalizeCachedFacts(value: unknown): RepositoryFacts | null {
  if (!isRecord(value)) return null;
  const fullName = typeof value.fullName === 'string' ? value.fullName : '';
  const slash = fullName.indexOf('/');
  const canonicalOwner = slash > 0 ? fullName.slice(0, slash) : null;
  const canonicalName = slash > 0 ? fullName.slice(slash + 1) : null;
  const owner = canonicalOwner ?? (typeof value.owner === 'string' ? value.owner : null);
  const name = canonicalName ?? (typeof value.name === 'string' ? value.name : null);
  if (!owner || !name) return null;
  if (!isCount(value.stars) || !isCount(value.forks) || !isCount(value.openIssuesCount)) {
    return null;
  }
  if (!isValidDateString(value.createdAt) || !isValidDateString(value.updatedAt)) return null;
  if (value.pushedAt !== null && value.pushedAt !== undefined && !isValidDateString(value.pushedAt)) {
    return null;
  }
  if (!isValidDateString(value.fetchedAt)) return null;
  if (typeof value.archived !== 'boolean' || typeof value.isFork !== 'boolean') return null;
  if (typeof value.defaultBranch !== 'string' || value.defaultBranch.length === 0) return null;
  const platform = (typeof value.platform === 'string' ? value.platform : 'github') as Platform;
  const spdx = stringOrNull(value.licenseSpdxId);
  // Only a value proven to come from subscribers_count survives;
  // a pre-Batch-8 cached number is the star alias, so unknown.
  const watchersKnown =
    value.watchersSource === 'subscribers_count' && isCount(value.watchers);
  return {
    id: `${platform.toLowerCase()}:${owner.toLowerCase()}/${name.toLowerCase()}`,
    platform,
    owner,
    name,
    fullName: `${owner}/${name}`,
    htmlUrl:
      typeof value.htmlUrl === 'string' && value.htmlUrl.length > 0
        ? value.htmlUrl
        : `https://github.com/${owner}/${name}`,
    description: stringOrNull(value.description),
    stars: value.stars,
    forks: value.forks,
    watchers: watchersKnown ? (value.watchers as number) : null,
    watchersSource: watchersKnown ? 'subscribers_count' : 'unknown',
    openIssuesCount: value.openIssuesCount,
    primaryLanguage: stringOrNull(value.primaryLanguage),
    // NOASSERTION means GitHub could not identify a licence; it
    // is not a licence name and must never render as a badge.
    licenseSpdxId: spdx === 'NOASSERTION' ? null : spdx,
    licenseName: stringOrNull(value.licenseName),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    pushedAt: isValidDateString(value.pushedAt) ? value.pushedAt : null,
    archived: value.archived,
    isFork: value.isFork,
    disabled: typeof value.disabled === 'boolean' ? value.disabled : undefined,
    isTemplate: typeof value.isTemplate === 'boolean' ? value.isTemplate : undefined,
    sizeKb: isCount(value.sizeKb) ? value.sizeKb : null,
    defaultBranch: value.defaultBranch,
    fetchedAt: value.fetchedAt,
  };
}

/** Largest-remainder allocation of 1000 tenths of a percent.
 *  Deterministic: remainder ties break by bytes, then name. */
export function languagePercents(
  entries: { name: string; bytes: number }[],
  totalBytes: number,
): number[] {
  if (totalBytes <= 0) return entries.map(() => 0);
  const exactTenths = entries.map((e) => (e.bytes / totalBytes) * 1000);
  const tenths = exactTenths.map((t) => Math.floor(t));
  let remaining = 1000 - tenths.reduce((sum, t) => sum + t, 0);
  const order = entries
    .map((e, i) => ({ i, remainder: (exactTenths[i] as number) - (tenths[i] as number), bytes: e.bytes, name: e.name }))
    .sort((a, b) => b.remainder - a.remainder || b.bytes - a.bytes || a.name.localeCompare(b.name));
  for (const item of order) {
    if (remaining <= 0) break;
    // A zero-byte entry never receives a tenth.
    if (item.bytes <= 0) continue;
    tenths[item.i] = (tenths[item.i] as number) + 1;
    remaining -= 1;
  }
  return tenths.map((t) => t / 10);
}

/** Validate/repair a cached language breakdown: invalid entries
 *  drop, totalBytes is recomputed from bytes, and percentages
 *  are reallocated so they sum to exactly 100.0. */
export function normalizeCachedLanguages(value: unknown): LanguageBreakdown | null {
  if (!isRecord(value) || !Array.isArray(value.entries)) return null;
  if (!isValidDateString(value.fetchedAt)) return null;
  const raw = value.entries.filter(
    (e): e is { name: string; bytes: number } =>
      isRecord(e) &&
      typeof e.name === 'string' &&
      e.name.length > 0 &&
      typeof e.bytes === 'number' &&
      Number.isFinite(e.bytes) &&
      e.bytes >= 0,
  );
  const totalBytes = raw.reduce((sum, e) => sum + e.bytes, 0);
  const percents = languagePercents(raw, totalBytes);
  const entries = raw
    .map((e, i) => ({ name: e.name, bytes: e.bytes, percent: percents[i] as number }))
    .sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
  return { entries, totalBytes, fetchedAt: value.fetchedAt };
}
