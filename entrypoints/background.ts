// RepoRadar service worker — Build 2 (FR-02, FR-03, FR-04, FR-14).
// Routes messages only; holds no long-lived global state (spec §9.3)
// beyond the service instance, whose state lives in chrome.storage.
//   OPEN_PANEL: open the side panel for the requesting tab, or fall
//     back to opening the panel page as a full tab (§4.3).
//   ANALYZE_REPOSITORY: run the repository service (cache -> GitHub
//     API) and reply with ANALYSIS_COMPLETE / ANALYSIS_ERROR.
//     Batch 9: over the analysis port the same request streams
//     ANALYSIS_STAGE events (cached -> core -> trajectory /
//     supplyChain -> complete) so the panel renders the core
//     score first instead of waiting 10-12s for everything.
//     Every message is validated with the guards in
//     src/messaging/messages.ts — no unchecked casts.

import { testConnection } from '../src/diagnostics/connection';
import { ProviderError, type RepoRef } from '../src/domain/repository';
import {
  ANALYSIS_PORT_NAME,
  isAnalyzeRequest,
  isExtensionMessage,
  isRepoRequest,
  type ExtensionMessage,
} from '../src/messaging/messages';
import { getProviderForHost } from '../src/providers/registry';
import { RepositoryService, type ReportResult } from '../src/services/repository-service';
import { ChromeStorageCache } from '../src/storage/cache';

async function openPanel(tabId?: number): Promise<void> {
  const sidePanel = (
    browser as unknown as {
      sidePanel?: { open: (opts: { tabId?: number }) => Promise<void> };
    }
  ).sidePanel;

  let targetTabId = tabId;
  if (targetTabId === undefined) {
    const [active] = await browser.tabs.query({ active: true, currentWindow: true });
    targetTabId = active?.id;
  }

  if (sidePanel) {
    await sidePanel.open({ tabId: targetTabId });
    return;
  }

  // Fallback where the Side Panel API is unavailable.
  await browser.tabs.create({ url: browser.runtime.getURL('/sidepanel.html') });
}

function recordPanelError(error: unknown): void {
  void browser.storage.local
    .set({
      'reporadar:lastPanelError': {
        message: error instanceof Error ? error.message : String(error),
        at: new Date().toISOString(),
      },
    })
    .catch(() => undefined);
}

type AnalysisErrorMessage = Extract<ExtensionMessage, { type: 'ANALYSIS_ERROR' }>;

async function analysisError(
  service: RepositoryService,
  ref: RepoRef,
  owner: string,
  repo: string,
  requestId: string | undefined,
  error: unknown,
): Promise<AnalysisErrorMessage> {
  // Whether a cached report exists decides the error card's
  // honest primary action ("Show cached report" vs "Wait for
  // reset"), so it travels with the error.
  const hasCachedReport = await service.hasCachedReport(ref).catch(() => false);
  if (error instanceof ProviderError) {
    return {
      type: 'ANALYSIS_ERROR',
      requestId,
      repoId: `github:${owner}/${repo}`,
      code: error.code,
      message: error.message,
      detail: error.detail,
      status: error.status,
      rateLimit: error.rateLimit,
      hasCachedReport,
    };
  }
  return {
    type: 'ANALYSIS_ERROR',
    requestId,
    repoId: `github:${owner}/${repo}`,
    code: 'UNKNOWN',
    message: error instanceof Error ? error.message : 'Repository could not be loaded.',
    detail: error instanceof Error ? `${error.name}: ${error.message}` : null,
    status: null,
    rateLimit: null,
    hasCachedReport,
  };
}

function completeMessage(
  requestId: string | undefined,
  result: ReportResult,
): Extract<ExtensionMessage, { type: 'ANALYSIS_COMPLETE' }> {
  const { overview, report, activity, trajectory, supplyChain, verdict, timings } = result;
  return {
    type: 'ANALYSIS_COMPLETE',
    requestId,
    overview,
    report,
    activity,
    trajectory,
    supplyChain,
    verdict,
    timings,
  };
}

export default defineBackground(() => {
  const service = new RepositoryService(new ChromeStorageCache());

  // Progressive analysis port (Batch 9). One port per analysis;
  // stage events and the final result travel in order, all
  // carrying the panel's requestId.
  browser.runtime.onConnect.addListener((port) => {
    if (port.name !== ANALYSIS_PORT_NAME) return;
    port.onMessage.addListener((message: unknown) => {
      if (!isAnalyzeRequest(message)) return;
      const { owner, repo, forceRefresh, requestId } = message;
      const provider = getProviderForHost('github.com');
      const ref: RepoRef = { platform: provider.platform, host: 'github.com', owner, repo };
      const post = (msg: ExtensionMessage) => {
        try {
          port.postMessage(msg);
        } catch {
          // Panel closed mid-analysis; the work still finishes
          // and caches, it just has nowhere to report.
        }
      };
      void (async () => {
        try {
          const result = await service.getReport(ref, {
            forceRefresh: Boolean(forceRefresh),
            onStage: (stage, stageResult) => {
              if (stage === 'complete') return;
              const { overview, report, activity, trajectory, supplyChain, verdict, timings } =
                stageResult;
              post({
                type: 'ANALYSIS_STAGE',
                requestId: requestId ?? '',
                repoId: `github:${owner}/${repo}`,
                stage,
                result: { overview, report, activity, trajectory, supplyChain, verdict, timings },
              });
            },
          });
          post(completeMessage(requestId, result));
        } catch (error) {
          post(await analysisError(service, ref, owner, repo, requestId, error));
        }
      })();
    });
  });

  browser.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
    if (!isExtensionMessage(message)) return false;

    if (message.type === 'OPEN_PANEL') {
      if (!isRepoRequest(message, 'OPEN_PANEL')) return false;
      // sidePanel.open requires a user gesture — the click that
      // sent this message is that gesture.
      void openPanel(sender.tab?.id).catch(recordPanelError);
      return false;
    }

    if (message.type === 'TEST_CONNECTION') {
      // Connection diagnostics (fixes 0.2.1): probe both hosts
      // the extension depends on and report the raw outcome per
      // host. fetch is bound to the global scope for the same
      // reason as in GitHubApiClient: an unbound call throws
      // "Illegal invocation" in a service worker.
      void testConnection(fetch.bind(globalThis)).then((results) => {
        sendResponse({ type: 'TEST_CONNECTION_RESULT', results });
      });
      return true;
    }

    if (message.type === 'ANALYZE_REPOSITORY') {
      // Non-progressive route (compare): one request, one reply.
      if (!isAnalyzeRequest(message)) return false;
      const { owner, repo, forceRefresh, requestId } = message;
      void (async () => {
        const provider = getProviderForHost('github.com');
        const ref: RepoRef = { platform: provider.platform, host: 'github.com', owner, repo };
        try {
          const result = await service.getReport(ref, {
            forceRefresh: Boolean(forceRefresh),
          });
          sendResponse(completeMessage(requestId, result));
        } catch (error) {
          sendResponse(await analysisError(service, ref, owner, repo, requestId, error));
        }
      })();
      return true;
    }

    if (message.type === 'GET_CACHED_REPORT_SUMMARY') {
      // Batch 3 — the popup is cache-only: it must never spend
      // GitHub budget just to show a score.
      if (!isRepoRequest(message, 'GET_CACHED_REPORT_SUMMARY')) return false;
      const { owner, repo } = message;
      void (async () => {
        const provider = getProviderForHost('github.com');
        const ref: RepoRef = { platform: provider.platform, host: 'github.com', owner, repo };
        const summary = await service.getCachedReportSummary(ref).catch(() => null);
        sendResponse({
          type: 'CACHED_REPORT_SUMMARY',
          overview: summary?.overview ?? null,
          report: summary?.report ?? null,
        });
      })();
      return true;
    }

    if (message.type === 'RETRY_SUPPLY_CHAIN') {
      // 0.3.0 — retry just the supply-chain section (fresh OSV /
      // deps.dev lookups, cache bypassed). Never throws.
      if (!isRepoRequest(message, 'RETRY_SUPPLY_CHAIN')) return false;
      const { owner, repo } = message;
      void (async () => {
        const provider = getProviderForHost('github.com');
        const ref: RepoRef = { platform: provider.platform, host: 'github.com', owner, repo };
        const supplyChain = await service.getSupplyChain(
          ref,
          { forceRefresh: true, budgetOverride: true },
          Date.now(),
        );
        sendResponse({ type: 'SUPPLY_CHAIN_RESULT', supplyChain });
      })();
      return true;
    }

    // REPOSITORY_CONTEXT(_CLEARED) is stored/cleared by the
    // content script itself; the background only receives it.
    return false;
  });
});
