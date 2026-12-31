// Zod schemas for GitHub REST API payloads — spec §11 (Zod
// recommended: runtime validation of external API payloads).
// The API returns far more fields than we use; .passthrough() keeps
// validation strict on the fields we rely on and tolerant of the
// rest. Nullable fields stay nullable — unknown is null, never zero.

import { z } from 'zod';

/** A count GitHub reports: a non-negative safe integer. Negative,
 *  fractional, NaN/Infinity or absurd values are a malformed
 *  payload, not data to render (Batch 8). */
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
/** An ISO timestamp that actually parses as a date. */
const isoDate = z.string().refine((v) => Number.isFinite(Date.parse(v)), {
  message: 'expected a parseable ISO date',
});
const nonEmpty = z.string().min(1);

export const GitHubRepositorySchema = z
  .object({
    id: count,
    name: nonEmpty,
    // Canonical "owner/repo" from the API — the identity source
    // after a rename or case difference (Batch 8).
    full_name: z.string().regex(/^[^/\s]+\/[^/\s]+$/),
    html_url: z.string().url(),
    description: z.string().nullable(),
    stargazers_count: count,
    forks_count: count,
    // Legacy alias of stargazers_count. Accepted so the payload
    // parses, NEVER used as the watcher count.
    watchers_count: count.optional(),
    // The real watcher/subscriber count. Optional/nullable:
    // absent means unknown, never the star count.
    subscribers_count: count.nullable().optional(),
    open_issues_count: count,
    size: count.optional(),
    disabled: z.boolean().optional(),
    is_template: z.boolean().optional(),
    language: z.string().nullable(),
    license: z
      .object({
        key: z.string().nullable().optional(),
        name: z.string().nullable().optional(),
        spdx_id: z.string().nullable().optional(),
      })
      .nullable(),
    created_at: isoDate,
    updated_at: isoDate,
    pushed_at: isoDate.nullable(),
    archived: z.boolean(),
    fork: z.boolean(),
    // May contain slashes (feature/foo) — carried verbatim.
    default_branch: nonEmpty,
  })
  .passthrough();

export type GitHubRepository = z.infer<typeof GitHubRepositorySchema>;

/** Languages endpoint: { "TypeScript": 12345, "JavaScript": 678 } */
export const GitHubLanguagesSchema = z.record(nonEmpty, z.number().finite().nonnegative());

export type GitHubLanguages = z.infer<typeof GitHubLanguagesSchema>;

// --- Activity endpoints (Build 3). Each schema validates only the
// fields RepoRadar uses; .passthrough() tolerates the rest. Nullable
// fields stay nullable — unknown is null, never zero.

export const GitHubContributorSchema = z
  .object({
    login: nonEmpty,
    contributions: count,
    type: z.string().nullable().optional(),
  })
  .passthrough();

export type GitHubContributor = z.infer<typeof GitHubContributorSchema>;

export const GitHubContributorsSchema = z.array(GitHubContributorSchema);

export const GitHubCommitSchema = z
  .object({
    sha: nonEmpty,
    // Author and committer are separate identities; either may
    // be unlinked (null) or lack a login.
    author: z
      .object({ login: z.string().nullable().optional(), type: z.string().nullable().optional() })
      .passthrough()
      .nullable(),
    committer: z
      .object({ login: z.string().nullable().optional(), type: z.string().nullable().optional() })
      .passthrough()
      .nullable(),
    commit: z.object({
      author: z.object({ date: isoDate.nullable().optional() }).passthrough().nullable(),
      committer: z.object({ date: isoDate.nullable().optional() }).passthrough().nullable(),
    }),
  })
  .passthrough();

export type GitHubCommit = z.infer<typeof GitHubCommitSchema>;

export const GitHubCommitsSchema = z.array(GitHubCommitSchema);

export const GitHubReleaseSchema = z
  .object({
    tag_name: nonEmpty,
    published_at: isoDate.nullable(),
    draft: z.boolean(),
    prerelease: z.boolean(),
  })
  .passthrough();

export type GitHubRelease = z.infer<typeof GitHubReleaseSchema>;

export const GitHubReleasesSchema = z.array(GitHubReleaseSchema);

export const GitHubIssueSchema = z
  .object({
    number: count.positive(),
    state: z.enum(['open', 'closed']),
    created_at: isoDate,
    closed_at: isoDate.nullable(),
    // Present on pull requests returned by the issues endpoint.
    pull_request: z.object({}).passthrough().optional(),
  })
  .passthrough();

export type GitHubIssue = z.infer<typeof GitHubIssueSchema>;

export const GitHubIssuesSchema = z.array(GitHubIssueSchema);

export const GitHubPullSchema = z
  .object({
    number: count.positive(),
    state: z.enum(['open', 'closed']),
    merged_at: isoDate.nullable(),
    closed_at: isoDate.nullable(),
  })
  .passthrough();

export type GitHubPull = z.infer<typeof GitHubPullSchema>;

export const GitHubPullsSchema = z.array(GitHubPullSchema);

/** Community profile: files.* is an object with url/html_url when
 *  the file exists, null when it does not, and may be absent.
 *  Each entry is validated PER FILE in the normalizer (Batch 8):
 *  one malformed entry makes only that signal unknown, so the
 *  schema deliberately accepts unknown entry shapes here. */
export const GitHubCommunityProfileSchema = z
  .object({
    health_percentage: z.number().finite().min(0).max(100).nullable().optional(),
    files: z
      .object({
        readme: z.unknown().optional(),
        license: z.unknown().optional(),
        contributing: z.unknown().optional(),
        code_of_conduct: z.unknown().optional(),
        issue_template: z.unknown().optional(),
        pull_request_template: z.unknown().optional(),
      })
      .passthrough(),
  })
  .passthrough();

export type GitHubCommunityProfile = z.infer<typeof GitHubCommunityProfileSchema>;

/** Directory listing from /contents/.github/workflows: an array of
 *  entries. A file (single object) would fail this schema — the
 *  service treats that as an unknown CI state, not as "present". */
export const GitHubContentsSchema = z.array(
  z.object({ name: nonEmpty, type: nonEmpty }).passthrough(),
);

export type GitHubContents = z.infer<typeof GitHubContentsSchema>;

// --- 0.3.0: commit activity (trajectory) + file contents
// (supply chain). Root listing reuses GitHubContentsSchema. ---

/** GET /stats/commit_activity: 52 weeks of {total, week (Unix
 *  seconds), days[7]}. A 202 ("still computing") returns {} —
 *  that fails this schema on purpose; the provider catches the
 *  202 and retries with bounded backoff (see provider.ts). */
export const GitHubCommitActivitySchema = z.array(
  z
    .object({
      total: count,
      week: count,
      days: z.array(count),
    })
    .passthrough(),
);

export type GitHubCommitActivity = z.infer<typeof GitHubCommitActivitySchema>;

/** GET /contents/{path} for a single file: base64 content. A
 *  directory listing (array) fails this schema — the caller
 *  treats that as an unreadable manifest, not as content. */
export const GitHubFileContentSchema = z
  .object({
    content: z.string(),
    encoding: nonEmpty,
    size: count,
  })
  .passthrough();

export type GitHubFileContent = z.infer<typeof GitHubFileContentSchema>;
