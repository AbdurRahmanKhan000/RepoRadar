// @vitest-environment jsdom
// Side-panel hooks (Refactor R3): the state machines extracted
// from App.tsx keep their behaviour — progressive stages with
// stale-request discard, saved list sync, compare selection cap
// and parallel load, export busy/error, diagnostics reset.
// Hooks are driven with client rendering (createRoot + act),
// the same pattern as the ErrorBoundary test; the `browser`
// global is a fake extension API backed by an in-memory store.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildReport } from '../../src/analysis/scoring';
import type { AnalysisResultPayload, LastRepoRecord } from '../../src/messaging/messages';
import { useAnalysis, type UseAnalysisResult } from '../../entrypoints/sidepanel/hooks/useAnalysis';
import { useCompare, type UseCompareResult } from '../../entrypoints/sidepanel/hooks/useCompare';
import {
  useDiagnostics,
  type UseDiagnosticsResult,
} from '../../entrypoints/sidepanel/hooks/useDiagnostics';
import { useExport, type UseExportResult } from '../../entrypoints/sidepanel/hooks/useExport';
import {
  useSavedRepos,
  type UseSavedReposResult,
} from '../../entrypoints/sidepanel/hooks/useSavedRepos';
import { activeRepo, FIXED_NOW } from './scoring-fixtures';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface FakePort {
  onMessage: { addListener: (fn: (m: unknown) => void) => void };
  onDisconnect: { addListener: (fn: () => void) => void };
  postMessage: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  emit: (message: unknown) => void;
}

const storageData = new Map<string, unknown>();
const storageListeners = new Set<(changes: Record<string, unknown>) => void>();
let lastPort: FakePort | null = null;
const sendMessage = vi.fn<(message: unknown) => Promise<unknown>>();
const downloadsDownload = vi.fn<(options: unknown) => Promise<number>>();

function installFakeBrowser(): void {
  lastPort = null;
  storageData.clear();
  storageListeners.clear();
  sendMessage.mockReset();
  downloadsDownload.mockReset().mockResolvedValue(1);
  const fake = {
    runtime: {
      connect: () => {
        let listener: ((m: unknown) => void) | null = null;
        const port: FakePort = {
          onMessage: {
            addListener: (fn) => {
              listener = fn;
            },
          },
          onDisconnect: { addListener: () => undefined },
          postMessage: vi.fn(),
          disconnect: vi.fn(),
          emit: (message) => listener?.(message),
        };
        lastPort = port;
        return port;
      },
      sendMessage,
      getURL: (path: string) => `chrome-extension://test${path}`,
    },
    storage: {
      local: {
        get: (key: string) => Promise.resolve({ [key]: storageData.get(key) }),
        set: (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) storageData.set(k, v);
          return Promise.resolve();
        },
      },
      onChanged: {
        addListener: (fn: (changes: Record<string, unknown>) => void) => storageListeners.add(fn),
        removeListener: (fn: (changes: Record<string, unknown>) => void) =>
          storageListeners.delete(fn),
      },
    },
    downloads: { download: downloadsDownload },
  };
  (globalThis as { browser?: unknown }).browser = fake;
  URL.createObjectURL = vi.fn(() => 'blob:test');
  URL.revokeObjectURL = vi.fn();
}

const roots: Root[] = [];
function renderHook<T>(useHook: () => T): { current: () => T } {
  let value: T;
  function Probe(): null {
    value = useHook();
    return null;
  }
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(<Probe />);
  });
  return { current: () => value };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function makePayload(owner = 'test', repo = 'repo'): AnalysisResultPayload {
  const { facts, activity } = activeRepo();
  const report = buildReport(facts, activity, { nowMs: FIXED_NOW, evidence: [] });
  return {
    overview: {
      ref: { platform: 'github', host: 'github.com', owner, repo },
      facts: { ...facts, owner, name: repo },
      languages: { entries: [], totalBytes: 0, fetchedAt: facts.fetchedAt },
      languagesError: null,
      liveError: null,
      evidence: [],
      rateLimit: null,
      fromCache: false,
      stale: false,
      fetchedAt: facts.fetchedAt,
    },
    report: { ...report, repoId: `github:${owner}/${repo}` },
    activity,
    trajectory: { status: 'insufficient' },
    supplyChain: { status: 'unknown' },
    verdict: { title: 'Use with caution' },
    timings: {},
  } as unknown as AnalysisResultPayload;
}

const record: LastRepoRecord = {
  owner: 'test',
  repo: 'repo',
  url: 'https://github.com/test/repo',
  detectedAt: new Date(FIXED_NOW).toISOString(),
};

beforeEach(() => {
  installFakeBrowser();
});

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => root.unmount());
  }
  document.body.innerHTML = '';
});

describe('useAnalysis', () => {
  it('streams core then complete, announcing each, and discards stale requests', async () => {
    const onAnalyzeStart = vi.fn();
    const hook = renderHook<UseAnalysisResult>(() => useAnalysis({ onAnalyzeStart }));
    await flush();
    expect(hook.current().state.status).toBe('idle');

    act(() => hook.current().analyze(record));
    expect(onAnalyzeStart).toHaveBeenCalledTimes(1);
    expect(hook.current().state.status).toBe('loading');
    const port = lastPort as FakePort;
    const posted = port.postMessage.mock.calls[0]?.[0] as { requestId: string };
    const payload = makePayload();

    // Stale requestId: discarded.
    act(() =>
      port.emit({
        type: 'ANALYSIS_STAGE',
        stage: 'core',
        requestId: 'req-stale',
        result: payload,
      }),
    );
    expect(hook.current().state.status).toBe('loading');

    act(() =>
      port.emit({
        type: 'ANALYSIS_STAGE',
        stage: 'core',
        requestId: posted.requestId,
        result: payload,
      }),
    );
    expect(hook.current().state.status).toBe('ready');
    expect(hook.current().announcement).toContain('Score ready for test/repo');

    act(() => port.emit({ type: 'ANALYSIS_COMPLETE', requestId: posted.requestId, ...payload }));
    expect(hook.current().announcement).toContain('Analysis complete for test/repo');
    expect(port.disconnect).toHaveBeenCalled();

    // A late error never blanks a rendered score.
    act(() =>
      port.emit({
        type: 'ANALYSIS_ERROR',
        requestId: posted.requestId,
        code: 'NETWORK_ERROR',
        message: 'boom',
      }),
    );
    expect(hook.current().state.status).toBe('ready');
  });

  it('error before any result renders the error state', async () => {
    const hook = renderHook<UseAnalysisResult>(() => useAnalysis());
    await flush();
    act(() => hook.current().analyze(record));
    const port = lastPort as FakePort;
    const posted = port.postMessage.mock.calls[0]?.[0] as { requestId: string };
    act(() =>
      port.emit({
        type: 'ANALYSIS_ERROR',
        requestId: posted.requestId,
        code: 'NOT_FOUND',
        message: 'not found',
        hasCachedReport: false,
      }),
    );
    expect(hook.current().state.status).toBe('error');
  });
});

describe('useSavedRepos', () => {
  it('loads, saves, and removes through storage', async () => {
    const onRemoved = vi.fn();
    const hook = renderHook<UseSavedReposResult>(() => useSavedRepos({ onRemoved }));
    await flush();
    expect(hook.current().savedRepos).toEqual([]);

    const payload = makePayload();
    act(() =>
      hook.current().toggleSaveCurrent({
        overview: payload.overview,
        report: payload.report,
        currentRepoId: payload.report.repoId,
        isCurrentSaved: false,
      }),
    );
    await flush();
    expect(hook.current().savedRepos).toHaveLength(1);
    expect(hook.current().savedRepos[0]?.repoId).toBe('github:test/repo');

    act(() => hook.current().removeSaved('github:test/repo'));
    await flush();
    expect(hook.current().savedRepos).toEqual([]);
    expect(onRemoved).toHaveBeenCalledWith('github:test/repo');
  });
});

describe('useCompare', () => {
  it('caps selection at 3 with a limit message and toggles off', () => {
    const hook = renderHook<UseCompareResult>(() => useCompare());
    act(() => hook.current().toggleCompare('github:a/one'));
    act(() => hook.current().toggleCompare('github:b/two'));
    act(() => hook.current().toggleCompare('github:c/three'));
    act(() => hook.current().toggleCompare('github:d/four'));
    expect(hook.current().compareSelected).toHaveLength(3);
    expect(hook.current().compareLimitMessage).toBe('Compare is limited to 3 repositories.');
    act(() => hook.current().toggleCompare('github:a/one'));
    expect(hook.current().compareSelected).toEqual(['github:b/two', 'github:c/three']);
    act(() => hook.current().removeFromSelection('github:b/two'));
    expect(hook.current().compareSelected).toEqual(['github:c/three']);
  });

  it('runCompare reuses the current result and fetches the rest', async () => {
    const other = makePayload('other', 'repo');
    sendMessage.mockResolvedValue({ type: 'ANALYSIS_COMPLETE', ...other });
    const hook = renderHook<UseCompareResult>(() => useCompare());
    act(() => hook.current().toggleCompare('github:test/repo'));
    act(() => hook.current().toggleCompare('github:other/repo'));
    act(() => hook.current().runCompare(makePayload()));
    expect(hook.current().compareView?.status).toBe('loading');
    await flush();
    const view = hook.current().compareView;
    expect(view?.status).toBe('ready');
    if (view?.status === 'ready') expect(view.entries).toHaveLength(2);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    act(() => hook.current().closeCompare());
    expect(hook.current().compareView).toBeNull();
  });
});

describe('useExport', () => {
  it('exports the current report and clears busy', async () => {
    const hook = renderHook<UseExportResult>(() => useExport());
    act(() => hook.current().exportCurrent(makePayload(), 'json'));
    expect(hook.current().exportBusy).toBe(true);
    await flush();
    expect(hook.current().exportBusy).toBe(false);
    expect(hook.current().exportError).toBeNull();
    expect(downloadsDownload).toHaveBeenCalledTimes(1);
  });

  it('no-ops without a result or a ready compare view', async () => {
    const hook = renderHook<UseExportResult>(() => useExport());
    act(() => hook.current().exportCurrent(null, 'md'));
    act(() => hook.current().exportCompare(null));
    await flush();
    expect(hook.current().exportBusy).toBe(false);
    expect(downloadsDownload).not.toHaveBeenCalled();
  });
});

describe('useDiagnostics', () => {
  it('runs the connection test and resets', async () => {
    sendMessage.mockResolvedValue({
      type: 'TEST_CONNECTION_RESULT',
      results: [{ host: 'api.github.com', ok: true, status: 200, elapsedMs: 12, error: null }],
    });
    const hook = renderHook<UseDiagnosticsResult>(() => useDiagnostics());
    act(() => hook.current().runConnectionTest());
    expect(hook.current().connTest.status).toBe('loading');
    await flush();
    expect(hook.current().connTest.status).toBe('done');
    expect(hook.current().connTest.results).toHaveLength(1);
    act(() => hook.current().resetDiagnostics());
    expect(hook.current().connTest).toEqual({ status: 'idle', results: null });
    expect(hook.current().diagnosticsCopied).toBe(false);
  });

  it('copyDiagnostics only acts on the error state', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const hook = renderHook<UseDiagnosticsResult>(() => useDiagnostics());
    act(() => hook.current().copyDiagnostics({ status: 'idle' }));
    expect(writeText).not.toHaveBeenCalled();
    act(() =>
      hook.current().copyDiagnostics({
        status: 'error',
        repo: record,
        error: {
          code: 'NETWORK_ERROR',
          message: 'boom',
          status: null,
          detail: 'x',
          rateLimit: null,
        },
        hasCachedReport: false,
      }),
    );
    await flush();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(hook.current().diagnosticsCopied).toBe(true);
  });
});
