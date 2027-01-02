// Export (download) state (Refactor R3: extracted from
// App.tsx, behaviour unchanged): current report as JSON or
// Markdown, and the compare view as Markdown.

import { useCallback, useState } from 'react';

import { compareExportFilename, downloadFile, exportFilename } from '../../../src/export/download';
import { toReportJson } from '../../../src/export/json';
import { compareToMarkdown, reportToMarkdown } from '../../../src/export/markdown';
import type { AnalysisResultPayload } from '../../../src/messaging/messages';
import type { CompareViewState } from './useCompare';

export interface UseExportResult {
  exportError: string | null;
  exportBusy: boolean;
  exportCurrent: (result: AnalysisResultPayload | null, format: 'json' | 'md') => void;
  exportCompare: (compareView: CompareViewState | null) => void;
}

export function useExport(): UseExportResult {
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportBusy, setExportBusy] = useState(false);

  const exportCurrent = useCallback(
    (result: AnalysisResultPayload | null, format: 'json' | 'md') => {
      if (!result) return;
      setExportError(null);
      setExportBusy(true);
      const { overview: ov, report: rep, activity } = result;
      const filename = exportFilename(ov.facts.owner, ov.facts.name, format);
      const content =
        format === 'json' ? toReportJson(ov, rep, activity) : reportToMarkdown(ov, rep, activity);
      const mimeType = format === 'json' ? 'application/json' : 'text/markdown';
      void downloadFile(filename, content, mimeType).then((downloadResult) => {
        setExportBusy(false);
        if (!downloadResult.ok) setExportError(downloadResult.error);
      });
    },
    [],
  );

  const exportCompare = useCallback((compareView: CompareViewState | null) => {
    if (compareView?.status !== 'ready') return;
    setExportError(null);
    setExportBusy(true);
    void downloadFile(
      compareExportFilename(),
      compareToMarkdown(compareView.entries),
      'text/markdown',
    ).then((downloadResult) => {
      setExportBusy(false);
      if (!downloadResult.ok) setExportError(downloadResult.error);
    });
  }, []);

  return { exportError, exportBusy, exportCurrent, exportCompare };
}
