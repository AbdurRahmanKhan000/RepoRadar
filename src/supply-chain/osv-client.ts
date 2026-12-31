// OSV vulnerability client — 0.3.0.
// Two steps, both against the free unauthenticated OSV API:
//   1. One POST to https://api.osv.dev/v1/querybatch for every
//      dependency at once (no per-package requests).
//   2. One GET to https://api.osv.dev/v1/vulns/{id} per
//      vulnerability found (capped at MAX_VULN_DETAILS, in
//      parallel, failure-isolated) — because the batch reply
//      carries only the id: severity and summary live in the
//      detail record. A failed detail fetch keeps the batch
//      record with unknown severity; it never fails the check.
// OSV reports severity as a CVSS *vector* string, never a
// number — the vector is scored by src/supply-chain/cvss.ts
// (FIRST.org CVSS 3.1 base formula). A record with no CVSS
// vector falls back to its database_specific.severity word.
// The extension sends OSV only package names + versions the
// user asked to check — no tokens, no repository data. fetch is
// bound to the global scope, the same lesson as
// GitHubApiClient: an unbound call throws "Illegal invocation"
// in a service worker.

import { z } from 'zod';

import { ProviderError } from '../domain/repository';
import { severityForCvssVector, severityForDbSpecific } from './cvss';
import { OSV_ECOSYSTEM, type Ecosystem, type SeverityLevel, type VulnerabilityInfo } from './types';

const OSV_API = 'https://api.osv.dev/v1';
const OSV_TIMEOUT_MS = 15_000;

/** Maximum detail fetches per analysis (a repo with more
 *  vulnerabilities keeps the batch records for the rest). */
export const MAX_VULN_DETAILS = 20;

const OsvVulnSchema = z
  .object({
    id: z.string(),
    aliases: z.array(z.string()).optional(),
    summary: z.string().optional(),
    severity: z
      .array(
        z.object({
          type: z.string(),
          score: z.string(),
        }),
      )
      .optional(),
  })
  .passthrough();

const OsvBatchResponseSchema = z.object({
  results: z.array(
    z.object({
      vulns: z.array(OsvVulnSchema).optional(),
    }),
  ),
});

const OsvDetailSchema = z
  .object({
    id: z.string(),
    aliases: z.array(z.string()).optional(),
    summary: z.string().optional(),
    severity: z
      .array(
        z.object({
          type: z.string(),
          score: z.string(),
        }),
      )
      .optional(),
    database_specific: z
      .object({ severity: z.string().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

/** Map a CVSS numeric score to a severity level (CVSS v3
 *  bands, FIRST.org): 0.0 is None, 0.1–3.9 Low, 4.0–6.9 Medium,
 *  7.0–8.9 High, 9.0–10.0 Critical. No score — or an invalid
 *  one outside 0–10 — is 'unknown', never guessed. */
export function severityLevelForScore(score: number | null): SeverityLevel {
  if (score === null || Number.isNaN(score) || score < 0 || score > 10) return 'unknown';
  if (score >= 9) return 'critical';
  if (score >= 7) return 'high';
  if (score >= 4) return 'medium';
  if (score > 0) return 'low';
  return 'none';
}

/** Highest CVSS score in OSV's severity list, or null when OSV
 *  reported no numeric CVSS score. Entries whose score is a
 *  vector string (CVSS:3.1/...) are NOT numeric — they are
 *  scored by cvss.ts instead. Strict (Batch 7): the whole
 *  string must be a number in 0–10; "7.4abc" and "99" are
 *  rejected, not parseFloat-ed into a severity. */
export function highestCvssScore(
  severity: { type: string; score: string }[] | undefined,
): number | null {
  if (!severity) return null;
  let best: number | null = null;
  for (const entry of severity) {
    if (!entry.type.startsWith('CVSS')) continue;
    if (!/^\d+(\.\d+)?$/.test(entry.score.trim())) continue;
    const value = Number(entry.score);
    if (value < 0 || value > 10) continue;
    if (best === null || value > best) best = value;
  }
  return best;
}

/** Resolve a severity level + numeric score from a detail
 *  record. EVERY CVSS 3.1 vector and numeric score OSV reports
 *  is considered and the highest wins (Batch 7 — previously the
 *  first vector won, so a later higher vector was ignored).
 *  With no usable CVSS entry, the advisory's database_specific
 *  severity word is used; otherwise unknown — never guessed. */
export function severityFromDetail(detail: {
  severity?: { type: string; score: string }[];
  database_specific?: { severity?: string };
}): { level: SeverityLevel; score: number | null } {
  let best: number | null = null;
  for (const entry of detail.severity ?? []) {
    if (entry.type.startsWith('CVSS') && entry.score.startsWith('CVSS:3.1/')) {
      const scored = severityForCvssVector(entry.score);
      if (scored && (best === null || scored.score > best)) best = scored.score;
    }
  }
  const numeric = highestCvssScore(detail.severity);
  if (numeric !== null && (best === null || numeric > best)) best = numeric;
  if (best !== null) return { level: severityLevelForScore(best), score: best };
  return { level: severityForDbSpecific(detail.database_specific?.severity), score: null };
}

export interface OsvQuery {
  name: string;
  ecosystem: Ecosystem;
  version: string;
  /** Evidence strength from the manifest spec (Batch 7):
   *  'confirmed' for an exact pin, 'possible' for a range. */
  confirmation?: 'confirmed' | 'possible';
  dev?: boolean;
  versionSpec?: string | null;
}

const SEVERITY_RANK: Record<SeverityLevel, number> = {
  critical: 5,
  high: 4,
  medium: 3,
  low: 2,
  none: 1,
  unknown: 0,
};

/** Merge records that are the same advisory under different ids
 *  (CVE/GHSA alias sets intersect) for the same package: one
 *  advisory counts once, keeping the highest severity and the
 *  union of ids. */
export function dedupeVulnerabilities(vulns: VulnerabilityInfo[]): VulnerabilityInfo[] {
  const out: VulnerabilityInfo[] = [];
  for (const vuln of vulns) {
    const ids = new Set([vuln.id, ...(vuln.aliases ?? [])]);
    const existing = out.find(
      (v) =>
        v.ecosystem === vuln.ecosystem &&
        v.packageName === vuln.packageName &&
        v.version === vuln.version &&
        [v.id, ...(v.aliases ?? [])].some((id) => ids.has(id)),
    );
    if (!existing) {
      out.push({ ...vuln, aliases: [...(vuln.aliases ?? [])] });
      continue;
    }
    const mergedIds = new Set([existing.id, ...(existing.aliases ?? []), ...ids]);
    mergedIds.delete(existing.id);
    existing.aliases = [...mergedIds];
    if (SEVERITY_RANK[vuln.severity] > SEVERITY_RANK[existing.severity]) {
      existing.severity = vuln.severity;
      existing.cvssScore = vuln.cvssScore;
      if (vuln.summary && vuln.summary !== 'No summary provided.') {
        existing.summary = vuln.summary;
      }
    } else if (
      existing.cvssScore === null ||
      (vuln.cvssScore !== null && vuln.cvssScore > existing.cvssScore)
    ) {
      existing.cvssScore = vuln.cvssScore;
    }
    // A confirmed/runtime sighting of the same advisory is the
    // stronger evidence and wins over possible/dev.
    if (vuln.confirmation === 'confirmed') existing.confirmation = 'confirmed';
    if (vuln.dev === false) existing.dev = false;
  }
  return out;
}

export class OsvClient {
  private readonly fetchFn: typeof fetch;

  constructor(fetchFn: typeof fetch = fetch) {
    this.fetchFn = fetchFn.bind(globalThis);
  }

  /** Query OSV for all dependencies in ONE request, then enrich
   *  each vulnerability found with its detail record (severity +
   *  summary). Identical queries are deduplicated before the
   *  batch and detail records are fetched once per advisory id
   *  (Batch 7 — duplicates previously multiplied both the batch
   *  payload and the enrichment requests, part of the 5–7s
   *  first-load time). Throws ProviderError only when the batch
   *  itself fails — the caller treats that as "vulnerability
   *  check unknown", never as "no vulnerabilities". A failed
   *  detail fetch is isolated to that one vulnerability. */
  async queryBatch(queries: OsvQuery[]): Promise<VulnerabilityInfo[]> {
    const uniqueQueries = [
      ...new Map(
        queries.map((q) => [
          `${q.ecosystem}:${q.name}@${q.version}:${q.confirmation ?? ''}:${q.dev ? 'dev' : 'runtime'}`,
          q,
        ]),
      ).values(),
    ];
    if (uniqueQueries.length === 0) return [];
    let response: Response;
    try {
      response = await this.fetchFn(`${OSV_API}/querybatch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          queries: uniqueQueries.map((q) => ({
            package: { name: q.name, ecosystem: OSV_ECOSYSTEM[q.ecosystem] },
            version: q.version,
          })),
        }),
        signal: AbortSignal.timeout(OSV_TIMEOUT_MS),
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new ProviderError('NETWORK_ERROR', 'The vulnerability check timed out.', {
          detail: 'AbortError: OSV querybatch timed out',
        });
      }
      const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      throw new ProviderError('NETWORK_ERROR', 'Could not reach the vulnerability database (api.osv.dev).', {
        detail,
      });
    }
    if (!response.ok) {
      throw new ProviderError(
        'UNKNOWN',
        `The vulnerability database answered ${response.status}.`,
        { status: response.status },
      );
    }
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      throw new ProviderError('INVALID_RESPONSE', 'The vulnerability database returned unreadable data.', {
        status: response.status,
      });
    }
    const parsed = OsvBatchResponseSchema.safeParse(json);
    if (!parsed.success) {
      throw new ProviderError(
        'INVALID_RESPONSE',
        'The vulnerability database returned data in an unexpected shape.',
        { status: response.status },
      );
    }
    const out: VulnerabilityInfo[] = [];
    parsed.data.results.forEach((result, i) => {
      const query = uniqueQueries[i] as OsvQuery;
      for (const vuln of result.vulns ?? []) {
        // The batch reply carries only the id — severity and
        // summary are resolved from the detail record below.
        // Until then, unknown (never guessed) — and a numeric
        // score, if the batch ever sends one, is used directly.
        const cvss = highestCvssScore(vuln.severity);
        out.push({
          id: vuln.id,
          aliases: vuln.aliases ?? [],
          packageName: query.name,
          ecosystem: query.ecosystem,
          version: query.version,
          versionSpec: query.versionSpec ?? null,
          confirmation: query.confirmation ?? 'possible',
          dev: query.dev ?? false,
          severity: cvss === null ? 'unknown' : severityLevelForScore(cvss),
          cvssScore: cvss,
          summary: vuln.summary ?? 'No summary provided.',
        });
      }
    });
    await this.enrichDetails(out);
    return dedupeVulnerabilities(out);
  }

  /** Fetch the detail record for each distinct advisory id
   *  (capped, parallel, failure-isolated) and fill in its real
   *  severity, aliases and summary. The same id appearing for
   *  several packages is fetched once. A detail fetch that
   *  fails, times out, or returns an unexpected shape leaves
   *  that vulnerability as the batch described it. */
  private async enrichDetails(vulns: VulnerabilityInfo[]): Promise<void> {
    const byId = new Map<string, VulnerabilityInfo[]>();
    for (const vuln of vulns) {
      const list = byId.get(vuln.id) ?? [];
      list.push(vuln);
      byId.set(vuln.id, list);
    }
    const targets = [...byId.entries()].slice(0, MAX_VULN_DETAILS);
    await Promise.all(
      targets.map(async ([id, records]) => {
        let response: Response;
        try {
          response = await this.fetchFn(`${OSV_API}/vulns/${encodeURIComponent(id)}`, {
            signal: AbortSignal.timeout(OSV_TIMEOUT_MS),
          });
        } catch {
          return;
        }
        if (!response.ok) return;
        let json: unknown;
        try {
          json = await response.json();
        } catch {
          return;
        }
        const parsed = OsvDetailSchema.safeParse(json);
        if (!parsed.success) return;
        const detail = parsed.data;
        const resolved = severityFromDetail(detail);
        for (const vuln of records) {
          vuln.severity = resolved.level;
          vuln.cvssScore = resolved.score;
          if (detail.aliases) {
            vuln.aliases = [...new Set([...(vuln.aliases ?? []), ...detail.aliases])];
          }
          if (detail.summary) vuln.summary = detail.summary;
        }
      }),
    );
  }
}
