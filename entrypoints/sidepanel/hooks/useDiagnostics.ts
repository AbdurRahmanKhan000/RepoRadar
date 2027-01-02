// Error-surface diagnostics (Refactor R3: extracted from
// App.tsx, behaviour unchanged): the connection test and the
// copy-diagnostics packet shown on the error card. Reset when a
// new analysis starts.

import { useCallback, useState } from 'react';

import type { ConnectionProbeResult } from '../../../src/diagnostics/connection';
import { isMessageOfType } from '../../../src/messaging/messages';
import { APP_VERSION } from '../../../src/shared/constants';
import type { PanelState } from './useAnalysis';

export interface ConnTestState {
  status: 'idle' | 'loading' | 'done';
  results: ConnectionProbeResult[] | null;
}

export interface UseDiagnosticsResult {
  connTest: ConnTestState;
  diagnosticsCopied: boolean;
  runConnectionTest: () => void;
  copyDiagnostics: (state: PanelState) => void;
  resetDiagnostics: () => void;
}

function fallbackCopy(text: string, done: () => void): void {
  const area = document.createElement('textarea');
  area.value = text;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  try {
    document.execCommand('copy');
    done();
  } catch {
    // Clipboard unavailable; the detail line already shows it.
  } finally {
    area.remove();
  }
}

export function useDiagnostics(): UseDiagnosticsResult {
  const [connTest, setConnTest] = useState<ConnTestState>({ status: 'idle', results: null });
  const [diagnosticsCopied, setDiagnosticsCopied] = useState(false);

  const resetDiagnostics = useCallback(() => {
    setConnTest({ status: 'idle', results: null });
    setDiagnosticsCopied(false);
  }, []);

  const runConnectionTest = useCallback(() => {
    setConnTest({ status: 'loading', results: null });
    void browser.runtime
      .sendMessage({ type: 'TEST_CONNECTION' })
      .then((response: unknown) => {
        setConnTest({
          status: 'done',
          results: isMessageOfType(response, 'TEST_CONNECTION_RESULT') ? response.results : null,
        });
      })
      .catch(() => setConnTest({ status: 'done', results: null }));
  }, []);

  const copyDiagnostics = useCallback((state: PanelState) => {
    if (state.status !== 'error') return;
    const packet = {
      repo: `${state.repo.owner}/${state.repo.repo}`,
      code: state.error.code,
      message: state.error.message,
      detail: state.error.detail,
      rateLimit: state.error.rateLimit,
      time: new Date().toISOString(),
      extensionVersion: APP_VERSION,
    };
    const text = JSON.stringify(packet, null, 2);
    const done = () => setDiagnosticsCopied(true);
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard
        .writeText(text)
        .then(done)
        .catch(() => fallbackCopy(text, done));
    } else {
      fallbackCopy(text, done);
    }
  }, []);

  return { connTest, diagnosticsCopied, runConnectionTest, copyDiagnostics, resetDiagnostics };
}
