// GitHub provider — the only RepoProvider in Build 2.
// Normalization rules (spec §5.1, §9.3):
//   - API fields map 1:1 to RepositoryFacts; nothing is invented.
//   - Null stays null. `open_issues_count` is carried with an
//     evidence limitation: GitHub counts open issues AND open PRs.
//   - Language bytes become percentages; rounding is documented
//     (1 decimal) and tested in Build 3's metrics work.
// Evidence: every normalized value is traceable to its endpoint,
// collection time and limitation. The scoring engine (Build 3)
// consumes these EvidenceItems, never raw API objects.

import {
  type CommitActivitySample,
  type CommitSample,
  type CommunityProfileSample,
  type ContributorSample,
  type IssueSample,
  type PullSample,
  type ReleaseSample,
} from '../../domain/activity';
import {
  ProviderError,
  languagePercents,
  type EvidenceItem,
  type LanguageBreakdown,
  type LanguageEntry,
  type RepoRef,
  type RepositoryFacts,
} from '../../domain/repository';
import { parseRepoFromUrl } from '../../shared/repo-url';
import type { ProviderFetchOptions, ProviderFetchResult, RepoProvider } from '../types';
import { EmptyResponseError, GitHubApiClient } from './client';
import {
  GitHubCommitActivitySchema,
  GitHubCommitsSchema,
  GitHubCommunityProfileSchema,
  GitHubContentsSchema,
  GitHubContributorsSchema,
  GitHubFileContentSchema,
  GitHubIssuesSchema,
  GitHubLanguagesSchema,
  GitHubPullsSchema,
  GitHubReleasesSchema,
  GitHubRepositorySchema,
  type GitHubCommit,
  type GitHubCommitActivity,
  type GitHubCommunityProfile,
  type GitHubContributor,
  type GitHubContents,
  type GitHubFileContent,
  type GitHubIssue,
  type GitHubPull,
  type GitHubRelease,
  type GitHubRepository,
} from './schemas';

export const GITHUB_REPO_SOURCE = 'GET /repos/{owner}/{repo}';
export const GITHUB_LANGUAGES_SOURCE = 'GET /repos/{owner}/{repo}/languages';

export function normalizeRepository(api: GitHubRepository, ref: RepoRef, fetchedAt: string): RepositoryFacts {
  // Canonical identity comes from the API's full_name, never the
  // URL the user happened to open: after a rename or a case
  // difference the URL spelling and the real repository disagree,
  // and every cache/saved/compare key must use the real one.
  const slash = api.full_name.indexOf('/');
  const owner = slash > 0 ? api.full_name.slice(0, slash) : ref.owner;
  const name = slash > 0 ? api.full_name.slice(slash + 1) : api.name;
  const spdx = api.license?.spdx_id ?? null;
  return {
    id: `github:${owner.toLowerCase()}/${name.toLowerCase()}`,
    platform: 'github',
    owner,
    name,
    fullName: `${owner}/${name}`,
    htmlUrl: api.html_url,
    description: api.description,
    stars: api.stargazers_count,
    forks: api.forks_count,
    // subscribers_count is the watcher count; watchers_count is
    // a legacy alias of the star count and is never used here.
    watchers: api.subscribers_count ?? null,
    watchersSource: api.subscribers_count == null ? 'unknown' : 'subscribers_count',
    openIssuesCount: api.open_issues_count,
    primaryLanguage: api.language,
    // NOASSERTION = GitHub could not identify the licence; it is
    // not a licence identifier and never renders as a badge.
    licenseSpdxId: spdx === 'NOASSERTION' ? null : spdx,
    licenseName: api.license?.name ?? null,
    createdAt: api.created_at,
    updatedAt: api.updated_at,
    pushedAt: api.pushed_at,
    archived: api.archived,
    isFork: api.fork,
    disabled: api.disabled ?? false,
    isTemplate: api.is_template ?? false,
    sizeKb: api.size ?? null,
    defaultBranch: api.default_branch,
    fetchedAt,
  };
}

export function repositoryEvidence(facts: RepositoryFacts): EvidenceItem[] {
  const at = facts.fetchedAt;
  return [
    { key: 'stars', value: facts.stars, source: GITHUB_REPO_SOURCE, observedAt: at },
    { key: 'forks', value: facts.forks, source: GITHUB_REPO_SOURCE, observedAt: at },
    {
      key: 'watchers',
      value: facts.watchers,
      source: GITHUB_REPO_SOURCE,
      observedAt: at,
      limitation:
        facts.watchers === null
          ? 'GitHub did not report subscribers_count; watchers_count is a star-count alias and is not used.'
          : 'From subscribers_count; watchers_count is a star-count alias and is not used.',
    },
    {
      key: 'openIssuesCount',
      value: facts.openIssuesCount,
      source: GITHUB_REPO_SOURCE,
      observedAt: at,
      limitation: 'GitHub counts open issues and open pull requests together in this field.',
    },
    { key: 'pushedAt', value: facts.pushedAt, source: GITHUB_REPO_SOURCE, observedAt: at },
    { key: 'license', value: facts.licenseSpdxId, source: GITHUB_REPO_SOURCE, observedAt: at },
    { key: 'archived', value: facts.archived, source: GITHUB_REPO_SOURCE, observedAt: at },
    { key: 'isFork', value: facts.isFork, source: GITHUB_REPO_SOURCE, observedAt: at },
    ...(facts.disabled !== undefined
      ? [{ key: 'disabled', value: facts.disabled, source: GITHUB_REPO_SOURCE, observedAt: at }]
      : []),
    ...(facts.isTemplate !== undefined
      ? [{ key: 'isTemplate', value: facts.isTemplate, source: GITHUB_REPO_SOURCE, observedAt: at }]
      : []),
  ];
}

export function normalizeLanguages(
  api: Record<string, number>,
  fetchedAt: string,
): LanguageBreakdown {
  const raw = Object.entries(api)
    .filter(([, bytes]) => Number.isFinite(bytes) && bytes >= 0)
    .map(([name, bytes]) => ({ name, bytes }))
    .sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
  const totalBytes = raw.reduce((sum, e) => sum + e.bytes, 0);
  // Largest-remainder tenths: displayed shares sum to exactly
  // 100.0 instead of 99.9/100.1 from independent rounding.
  const percents = languagePercents(raw, totalBytes);
  const entries: LanguageEntry[] = raw.map((e, i) => ({
    name: e.name,
    bytes: e.bytes,
    percent: percents[i] as number,
  }));
  return { entries, totalBytes, fetchedAt };
}

// --- Activity normalizers (Build 3). API objects become the bounded
// domain samples in src/domain/activity.ts. Nulls stay null; the
// issues endpoint's PRs are flagged, not dropped, so the service
// can count them separately.

export function normalizeContributors(api: GitHubContributor[]): ContributorSample[] {
  return api.map((c) => ({
    login: c.login,
    contributions: c.contributions,
    type: c.type ?? null,
    isBot: c.type === 'Bot' || /\[bot\]$/i.test(c.login),
  }));
}

export function normalizeCommits(api: GitHubCommit[]): CommitSample[] {
  // Author and committer stay separate (Batch 8): no fallback
  // from one to the other in identity or date.
  return api.map((c) => ({
    sha: c.sha,
    authorLogin: c.author?.login ?? null,
    committerLogin: c.committer?.login ?? null,
    authoredAt: c.commit.author?.date ?? null,
    committedAt: c.commit.committer?.date ?? null,
  }));
}

export function normalizeReleases(api: GitHubRelease[]): ReleaseSample[] {
  // Drafts are not published releases — exclude them from recency
  // and frequency. Pre-releases count: they are published.
  return api
    .filter((r) => !r.draft)
    .map((r) => ({ tagName: r.tag_name, publishedAt: r.published_at }));
}

export function normalizeIssues(api: GitHubIssue[]): IssueSample[] {
  return api.map((i) => ({
    number: i.number,
    state: i.state,
    createdAt: i.created_at,
    closedAt: i.closed_at,
    isPullRequest: i.pull_request !== undefined,
  }));
}

export function normalizePulls(api: GitHubPull[]): PullSample[] {
  return api.map((p) => ({
    number: p.number,
    state: p.state,
    mergedAt: p.merged_at,
    closedAt: p.closed_at,
  }));
}

export function normalizeCommunityProfile(api: GitHubCommunityProfile): CommunityProfileSample {
  // Per-file validation: null/absent = absent (false); an object
  // with url/html_url strings = present (true); anything else is
  // malformed for THAT file only (null = unknown), never a reason
  // to discard the other five signals.
  const check = (file: unknown): boolean | null => {
    if (file === null || file === undefined) return false;
    if (typeof file === 'object' && !Array.isArray(file)) {
      const f = file as Record<string, unknown>;
      if (typeof f.url === 'string' && typeof f.html_url === 'string') return true;
    }
    return null;
  };
  return {
    readme: check(api.files.readme),
    license: check(api.files.license),
    contributing: check(api.files.contributing),
    codeOfConduct: check(api.files.code_of_conduct),
    issueTemplate: check(api.files.issue_template),
    pullRequestTemplate: check(api.files.pull_request_template),
    healthPercentage: api.health_percentage ?? null,
  };
}

/** CI is present only when .github/workflows contains at least
 *  one workflow FILE (.yml/.yaml). A README, a subdirectory or
 *  any other entry in that folder is not a workflow (Batch 8). */
export function normalizeCiPresence(api: GitHubContents): boolean {
  return api.some((e) => e.type === 'file' && /\.ya?ml$/i.test(e.name));
}

// --- 0.3.0 normalizers: commit activity, root listing, file content. ---

export function normalizeCommitActivity(api: GitHubCommitActivity): CommitActivitySample[] {
  return api.map((w) => ({ week: w.week, total: w.total, days: w.days }));
}

/** Root contents listing -> root entry paths. `truncated` when
 *  the listing hit the contents API's 1,000-entry cap: absence
 *  of a manifest then proves nothing. */
export function normalizeRootListing(api: GitHubContents): {
  entries: { path: string; type: string }[];
  truncated: boolean;
} {
  return {
    entries: api.map((e) => ({ path: e.name, type: e.type })),
    truncated: api.length >= 1000,
  };
}

/** Decode a contents-API base64 payload to text. The API wraps
 *  lines at 60 columns, so whitespace is stripped first. */
export function decodeFileContent(api: GitHubFileContent): string {
  const clean = api.content.replace(/\s/g, '');
  const bytes = Uint8Array.from(atob(clean), (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Batch 6 — commit-activity 202 ("still computing") retries.
 *  GitHub computes stats on demand and one retry after 3 s was
 *  often not enough (owner: arkDrop collected, DevCost-Lens
 *  unavailable minutes later). Bounded backoff: up to 4 attempts
 *  total, waiting 0.5 s / 1.5 s / 3 s between them (Batch 9 capped the total wait at 5 s and decoupled the fetch from the core score, so retries no longer block first paint) — but a retry is
 *  only spent when the reported budget can afford it: with
 *  ≤2 requests remaining we stop and report unknown, preserving
 *  the Batch 3 budget rules. Unknown remaining (no headers)
 *  still retries, bounded by the attempt cap. Worst case is
 *  +3 requests over a single attempt, only while GitHub keeps
 *  answering 202. A commits-sample fallback was rejected: the
 *  sample is the newest 100 commits in 90 days, so weekly
 *  buckets from it would be cap-biased and could not honestly
 *  stand in for 52-week stats. */
export const COMMIT_ACTIVITY_202_DELAYS_MS = [500, 1_500, 3_000] as const;
export const COMMIT_ACTIVITY_MIN_REMAINING_TO_RETRY = 3;

export function shouldRetryCommitActivity(
  attempt: number,
  remaining: number | null | undefined,
): boolean {
  if (attempt >= COMMIT_ACTIVITY_202_DELAYS_MS.length) return false;
  if (remaining !== null && remaining !== undefined) {
    return remaining >= COMMIT_ACTIVITY_MIN_REMAINING_TO_RETRY;
  }
  return true;
}

/**
 * Truncation truth (Batch 8): the Link header decides when
 * GitHub sends one — rel="next" means more pages exist, its
 * absence on a full page means the sample is complete. Only
 * with no Link header at all does the old full-page heuristic
 * apply (a full page MAY be truncated).
 */
export function truncatedFor(
  hasNextPage: boolean | null | undefined,
  returned: number,
  limit: number,
): boolean {
  if (hasNextPage !== null && hasNextPage !== undefined) return hasNextPage;
  return returned === limit;
}

/** Empty-repository answers: 409 Conflict ("Git Repository is
 *  empty") on commits/contents, 204 No Content on
 *  contributors/stats. Both mean an honest empty sample, not a
 *  failed endpoint (Batch 8). */
export function isEmptyRepositoryError(error: unknown): boolean {
  return (
    error instanceof EmptyResponseError ||
    (error instanceof ProviderError && error.status === 409)
  );
}

function emptyResult<T>(error: unknown, data: T): ProviderFetchResult<T> {
  const e = error as { rateLimit?: ProviderFetchResult<T>['rateLimit']; fetchedAt?: string };
  return {
    data,
    etag: null,
    rateLimit: e.rateLimit ?? null,
    notModified: false,
    fetchedAt: e.fetchedAt ?? new Date().toISOString(),
    truncated: false,
  };
}

export class GitHubProvider implements RepoProvider {
  readonly platform = 'github' as const;
  readonly hosts = ['github.com', 'www.github.com'] as const;
  readonly label = 'GitHub';
  private readonly client: GitHubApiClient;

  constructor(client: GitHubApiClient = new GitHubApiClient()) {
    this.client = client;
  }

  parseRepoFromUrl(url: string | URL): RepoRef | null {
    // Reuse the tested GitHub URL parser from Build 1.
    const parsed = parseRepoFromUrl(url);
    if (!parsed) return null;
    const host = typeof url === 'string' ? new URL(url).hostname : url.hostname;
    return { platform: 'github', host, owner: parsed.owner, repo: parsed.repo };
  }

  async getRepository(
    ref: RepoRef,
    options: ProviderFetchOptions = {},
  ): Promise<ProviderFetchResult<RepositoryFacts>> {
    const path = `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}`;
    const res = await this.client.request(path, GitHubRepositorySchema, options);
    const facts = normalizeRepository(res.data, ref, res.fetchedAt);
    return { data: facts, etag: res.etag, rateLimit: res.rateLimit, notModified: false, fetchedAt: res.fetchedAt };
  }

  async getLanguages(
    ref: RepoRef,
    options: ProviderFetchOptions = {},
  ): Promise<ProviderFetchResult<LanguageBreakdown>> {
    const path = `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}/languages`;
    const res = await this.client.request(path, GitHubLanguagesSchema, options);
    return {
      data: normalizeLanguages(res.data, res.fetchedAt),
      etag: res.etag,
      rateLimit: res.rateLimit,
      notModified: false,
      fetchedAt: res.fetchedAt,
    };
  }

  private repoPath(ref: RepoRef, suffix: string): string {
    return `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}${suffix}`;
  }

  async getContributors(
    ref: RepoRef,
    options: ProviderFetchOptions = {},
  ): Promise<ProviderFetchResult<ContributorSample[]>> {
    try {
      const res = await this.client.request(
        this.repoPath(ref, '/contributors?per_page=100'),
        GitHubContributorsSchema,
        options,
      );
      return {
        data: normalizeContributors(res.data),
        etag: res.etag,
        rateLimit: res.rateLimit,
        notModified: false,
        fetchedAt: res.fetchedAt,
        truncated: truncatedFor(res.hasNextPage, res.data.length, 100),
      };
    } catch (error) {
      if (isEmptyRepositoryError(error)) return emptyResult(error, []);
      throw error;
    }
  }

  async getCommits(
    ref: RepoRef,
    options: ProviderFetchOptions & { sinceIso?: string } = {},
  ): Promise<ProviderFetchResult<CommitSample[]>> {
    const query = options.sinceIso
      ? `?per_page=100&since=${encodeURIComponent(options.sinceIso)}`
      : '?per_page=100';
    try {
      const res = await this.client.request(this.repoPath(ref, `/commits${query}`), GitHubCommitsSchema, options);
      return {
        data: normalizeCommits(res.data),
        etag: res.etag,
        rateLimit: res.rateLimit,
        notModified: false,
        fetchedAt: res.fetchedAt,
        truncated: truncatedFor(res.hasNextPage, res.data.length, 100),
      };
    } catch (error) {
      // 409 on an empty repository: no commits is the truth.
      if (isEmptyRepositoryError(error)) return emptyResult(error, []);
      throw error;
    }
  }

  async getReleases(
    ref: RepoRef,
    options: ProviderFetchOptions = {},
  ): Promise<ProviderFetchResult<ReleaseSample[]>> {
    try {
      const res = await this.client.request(
        this.repoPath(ref, '/releases?per_page=20'),
        GitHubReleasesSchema,
        options,
      );
      return {
        data: normalizeReleases(res.data),
        etag: res.etag,
        rateLimit: res.rateLimit,
        notModified: false,
        fetchedAt: res.fetchedAt,
        truncated: truncatedFor(res.hasNextPage, res.data.length, 20),
      };
    } catch (error) {
      if (isEmptyRepositoryError(error)) return emptyResult(error, []);
      throw error;
    }
  }

  async getIssues(
    ref: RepoRef,
    options: ProviderFetchOptions = {},
  ): Promise<ProviderFetchResult<IssueSample[]>> {
    try {
      const res = await this.client.request(
        this.repoPath(ref, '/issues?state=all&per_page=100'),
        GitHubIssuesSchema,
        options,
      );
      return {
        data: normalizeIssues(res.data),
        etag: res.etag,
        rateLimit: res.rateLimit,
        notModified: false,
        fetchedAt: res.fetchedAt,
        truncated: truncatedFor(res.hasNextPage, res.data.length, 100),
      };
    } catch (error) {
      if (isEmptyRepositoryError(error)) return emptyResult(error, []);
      throw error;
    }
  }

  async getPulls(
    ref: RepoRef,
    options: ProviderFetchOptions = {},
  ): Promise<ProviderFetchResult<PullSample[]>> {
    try {
      const res = await this.client.request(
        this.repoPath(ref, '/pulls?state=all&per_page=100'),
        GitHubPullsSchema,
        options,
      );
      return {
        data: normalizePulls(res.data),
        etag: res.etag,
        rateLimit: res.rateLimit,
        notModified: false,
        fetchedAt: res.fetchedAt,
        truncated: truncatedFor(res.hasNextPage, res.data.length, 100),
      };
    } catch (error) {
      if (isEmptyRepositoryError(error)) return emptyResult(error, []);
      throw error;
    }
  }

  async getCommunityProfile(
    ref: RepoRef,
    options: ProviderFetchOptions = {},
  ): Promise<ProviderFetchResult<CommunityProfileSample>> {
    const res = await this.client.request(
      this.repoPath(ref, '/community/profile'),
      GitHubCommunityProfileSchema,
      options,
    );
    return {
      data: normalizeCommunityProfile(res.data),
      etag: res.etag,
      rateLimit: res.rateLimit,
      notModified: false,
      fetchedAt: res.fetchedAt,
    };
  }

  async getCiPresence(
    ref: RepoRef,
    options: ProviderFetchOptions = {},
  ): Promise<ProviderFetchResult<boolean>> {
    try {
      const res = await this.client.request(
        this.repoPath(ref, '/contents/.github/workflows'),
        GitHubContentsSchema,
        options,
      );
      return {
        data: normalizeCiPresence(res.data),
        etag: res.etag,
        rateLimit: res.rateLimit,
        notModified: false,
        fetchedAt: res.fetchedAt,
      };
    } catch (error) {
      // A missing .github/workflows directory (404) means "no CI
      // workflows", not an error — the CI signal scores 0.
      if (
        (error instanceof ProviderError && error.code === 'NOT_FOUND') ||
        isEmptyRepositoryError(error)
      ) {
        return {
          data: false,
          etag: null,
          rateLimit:
            error instanceof ProviderError || error instanceof EmptyResponseError
              ? error.rateLimit
              : null,
          notModified: false,
          fetchedAt: new Date().toISOString(),
        };
      }
      throw error;
    }
  }

  async getCommitActivity(
    ref: RepoRef,
    options: ProviderFetchOptions = {},
  ): Promise<ProviderFetchResult<CommitActivitySample[] | null>> {
    // GitHub computes these stats on demand: the first call often
    // answers 202 with an empty body ("still computing"). The
    // client surfaces that as INVALID_RESPONSE with status 202
    // (the {} body fails the array schema on purpose). Retry with
    // bounded backoff while the budget allows (see
    // shouldRetryCommitActivity); if it is still computing, the
    // sample is unknown (data null) — never zero, never an error
    // for the whole report.
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await this.client.request(
          this.repoPath(ref, '/stats/commit_activity'),
          GitHubCommitActivitySchema,
          options,
        );
        return {
          data: normalizeCommitActivity(res.data),
          etag: res.etag,
          rateLimit: res.rateLimit,
          notModified: false,
          fetchedAt: res.fetchedAt,
          diagnostics: { status: 200, attempts: attempt + 1 },
        };
      } catch (error) {
        if (isEmptyRepositoryError(error)) {
          // 204/409: GitHub has no commit activity to report —
          // an empty sample (insufficient history), not unknown.
          const empty = emptyResult(error, [] as CommitActivitySample[] | null);
          empty.diagnostics = {
            status: error instanceof ProviderError ? error.status : 204,
            attempts: attempt + 1,
          };
          return empty;
        }
        const stillComputing =
          error instanceof ProviderError && error.code === 'INVALID_RESPONSE' && error.status === 202;
        if (!stillComputing) throw error;
        if (shouldRetryCommitActivity(attempt, error.rateLimit?.remaining)) {
          await sleep(COMMIT_ACTIVITY_202_DELAYS_MS[attempt] as number);
          continue;
        }
        return {
          data: null,
          etag: null,
          rateLimit: error.rateLimit,
          notModified: false,
          fetchedAt: new Date().toISOString(),
          diagnostics: { status: 202, attempts: attempt + 1 },
        };
      }
    }
  }

  async getRootListing(
    ref: RepoRef,
    options: ProviderFetchOptions = {},
  ): Promise<
    ProviderFetchResult<{ entries: { path: string; type: string }[]; truncated: boolean }>
  > {
    // One root listing finds the root manifests. The recursive
    // git tree this replaced downloaded every path in the repo
    // and could be silently truncated on large repos, making
    // "no manifest found" false (Batch 3).
    try {
      const res = await this.client.request(
        this.repoPath(ref, '/contents/'),
        GitHubContentsSchema,
        options,
      );
      return {
        data: normalizeRootListing(res.data),
        etag: res.etag,
        rateLimit: res.rateLimit,
        notModified: false,
        fetchedAt: res.fetchedAt,
      };
    } catch (error) {
      // Empty repository: no root entries, no manifests — known,
      // not unknown.
      if (isEmptyRepositoryError(error)) {
        return emptyResult(error, { entries: [], truncated: false });
      }
      throw error;
    }
  }

  async getFileContent(
    ref: RepoRef,
    path: string,
    options: ProviderFetchOptions = {},
  ): Promise<ProviderFetchResult<string>> {
    const encoded = path
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/');
    const res = await this.client.request(
      this.repoPath(ref, `/contents/${encoded}`),
      GitHubFileContentSchema,
      options,
    );
    return {
      data: decodeFileContent(res.data),
      etag: res.etag,
      rateLimit: res.rateLimit,
      notModified: false,
      fetchedAt: res.fetchedAt,
    };
  }
}
