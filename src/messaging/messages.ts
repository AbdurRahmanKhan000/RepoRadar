// Extension message contracts — spec §16.2. Batch 9: ONE
// discriminated union for every message that crosses a context
// boundary, with runtime guards both sides use instead of
// unchecked casts. Progressive analysis runs over a long-lived
// port (ANALYSIS_PORT_NAME): the panel posts ANALYZE_REPOSITORY
// with a requestId, the background streams ANALYSIS_STAGE
// events (cached -> core -> trajectory/supplyChain -> complete)
// and finally ANALYSIS_COMPLETE / ANALYSIS_ERROR, all carrying
// the same requestId so stale responses are discarded.

import type { ActivityData } from '../domain/activity';
import type { ConnectionProbeResult } from '../diagnostics/connection';
import type { AnalysisStage, AnalysisStageTimings, RepositoryReport } from '../domain/report';
import type { OverviewResult, ProviderErrorCode, RateLimitInfo } from '../domain/repository';
import type { TrajectoryResult } from '../analysis/trajectory';
import type { Verdict } from '../analysis/verdict';
import type { SupplyChainData } from '../supply-chain/types';
import type { RepoContext } from '../shared/repo-url';

export type RepoId = `${string}/${string}`;

/** Port the side panel opens for one progressive analysis. */
export const ANALYSIS_PORT_NAME = 'reporadar-analysis';

/** Stages streamed during a progressive analysis. 'cached' and
 *  'core' carry a renderable score; 'trajectory'/'supplyChain'
 *  fill in their section (and recompute the verdict) when they
 *  land; 'complete' is the final result. */
export type { AnalysisStage };

export interface AnalysisResultPayload {
  overview: OverviewResult;
  report: RepositoryReport;
  activity: ActivityData;
  trajectory: TrajectoryResult;
  supplyChain: SupplyChainData;
  verdict: Verdict;
  timings: AnalysisStageTimings;
}

export type ExtensionMessage =
  | { type: 'REPOSITORY_CONTEXT'; owner: string; repo: string; url: string }
  | { type: 'REPOSITORY_CONTEXT_CLEARED'; url: string }
  | { type: 'OPEN_PANEL'; owner: string; repo: string }
  | {
      type: 'ANALYZE_REPOSITORY';
      owner: string;
      repo: string;
      forceRefresh?: boolean;
      /** Correlates stage/complete/error events; the panel
       *  discards anything not carrying its current requestId. */
      requestId?: string;
    }
  // Batch 3 — popup score summary, cache-only (zero network).
  | { type: 'GET_CACHED_REPORT_SUMMARY'; owner: string; repo: string }
  | {
      type: 'CACHED_REPORT_SUMMARY';
      overview: OverviewResult | null;
      report: RepositoryReport | null;
    }
  | {
      type: 'ANALYSIS_STAGE';
      requestId: string;
      repoId: RepoId;
      stage: AnalysisStage;
      result: AnalysisResultPayload;
    }
  | ({ type: 'ANALYSIS_COMPLETE'; requestId?: string } & AnalysisResultPayload)
  | {
      type: 'ANALYSIS_ERROR';
      requestId?: string;
      repoId: RepoId;
      code: ProviderErrorCode;
      message: string;
      detail?: string | null;
      status?: number | null;
      rateLimit?: RateLimitInfo | null;
      hasCachedReport?: boolean;
    }
  | { type: 'TEST_CONNECTION' }
  | { type: 'TEST_CONNECTION_RESULT'; results: ConnectionProbeResult[] }
  // 0.3.0 — retry just the supply-chain check (fresh OSV /
  // deps.dev lookups) without re-running the whole analysis.
  | { type: 'RETRY_SUPPLY_CHAIN'; owner: string; repo: string; branch: string }
  | { type: 'SUPPLY_CHAIN_RESULT'; supplyChain: SupplyChainData };

export type ExtensionMessageType = ExtensionMessage['type'];

const MESSAGE_TYPES: ReadonlySet<string> = new Set<ExtensionMessageType>([
  'REPOSITORY_CONTEXT',
  'REPOSITORY_CONTEXT_CLEARED',
  'OPEN_PANEL',
  'ANALYZE_REPOSITORY',
  'GET_CACHED_REPORT_SUMMARY',
  'CACHED_REPORT_SUMMARY',
  'ANALYSIS_STAGE',
  'ANALYSIS_COMPLETE',
  'ANALYSIS_ERROR',
  'TEST_CONNECTION',
  'TEST_CONNECTION_RESULT',
  'RETRY_SUPPLY_CHAIN',
  'SUPPLY_CHAIN_RESULT',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** Runtime guard: is this an extension message at all? */
export function isExtensionMessage(value: unknown): value is ExtensionMessage {
  return isRecord(value) && typeof value.type === 'string' && MESSAGE_TYPES.has(value.type);
}

export function isMessageOfType<T extends ExtensionMessageType>(
  value: unknown,
  type: T,
): value is Extract<ExtensionMessage, { type: T }> {
  return isExtensionMessage(value) && value.type === type;
}

/** Validate an ANALYZE_REPOSITORY request before spending any
 *  GitHub budget on it. */
export function isAnalyzeRequest(
  value: unknown,
): value is Extract<ExtensionMessage, { type: 'ANALYZE_REPOSITORY' }> {
  return (
    isMessageOfType(value, 'ANALYZE_REPOSITORY') &&
    isNonEmptyString(value.owner) &&
    isNonEmptyString(value.repo) &&
    (value.forceRefresh === undefined || typeof value.forceRefresh === 'boolean') &&
    (value.requestId === undefined || isNonEmptyString(value.requestId))
  );
}

export function isRepoRequest(
  value: unknown,
  type: 'GET_CACHED_REPORT_SUMMARY' | 'RETRY_SUPPLY_CHAIN' | 'OPEN_PANEL',
): value is Extract<ExtensionMessage, { type: typeof type }> {
  return (
    isMessageOfType(value, type) && isNonEmptyString(value.owner) && isNonEmptyString(value.repo)
  );
}

const ANALYSIS_STAGES: ReadonlySet<string> = new Set<AnalysisStage>([
  'cached',
  'core',
  'trajectory',
  'supplyChain',
  'complete',
]);

function isResultPayload(value: unknown): value is AnalysisResultPayload {
  return (
    isRecord(value) &&
    isRecord(value.overview) &&
    isRecord(value.report) &&
    isRecord(value.activity) &&
    isRecord(value.trajectory) &&
    isRecord(value.supplyChain) &&
    isRecord(value.verdict)
  );
}

/** Validate a streamed stage event (panel side). */
export function isAnalysisStageMessage(
  value: unknown,
): value is Extract<ExtensionMessage, { type: 'ANALYSIS_STAGE' }> {
  return (
    isMessageOfType(value, 'ANALYSIS_STAGE') &&
    isNonEmptyString(value.requestId) &&
    typeof value.stage === 'string' &&
    ANALYSIS_STAGES.has(value.stage) &&
    isResultPayload(value.result)
  );
}

export function isAnalysisCompleteMessage(
  value: unknown,
): value is Extract<ExtensionMessage, { type: 'ANALYSIS_COMPLETE' }> {
  return isMessageOfType(value, 'ANALYSIS_COMPLETE') && isResultPayload(value);
}

export function isAnalysisErrorMessage(
  value: unknown,
): value is Extract<ExtensionMessage, { type: 'ANALYSIS_ERROR' }> {
  return (
    isMessageOfType(value, 'ANALYSIS_ERROR') &&
    typeof value.code === 'string' &&
    typeof value.message === 'string'
  );
}

export function repositoryContextMessage(
  context: RepoContext,
  url: string,
): Extract<ExtensionMessage, { type: 'REPOSITORY_CONTEXT' }> {
  return { type: 'REPOSITORY_CONTEXT', owner: context.owner, repo: context.repo, url };
}

/** Storage key for the last repository context seen on github.com. */
export const LAST_REPO_STORAGE_KEY = 'reporadar:lastRepo';

export interface LastRepoRecord extends RepoContext {
  url: string;
  detectedAt: string;
}

/** Validate a stored last-repo record (untrusted storage). */
export function isLastRepoRecord(value: unknown): value is LastRepoRecord {
  return (
    isRecord(value) &&
    isNonEmptyString(value.owner) &&
    isNonEmptyString(value.repo) &&
    typeof value.url === 'string' &&
    typeof value.detectedAt === 'string'
  );
}
