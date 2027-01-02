// Stage emission for progressive rendering (Batch 9): a
// throwing progress listener never fails the analysis.
import type { AnalysisStage, AnalysisStageTimings } from '../domain/report';
import type { ReportResult } from './result-assembly';

export type StageEmitter = (stage: AnalysisStage, result: ReportResult) => void;

export function createStageEmitter(
  onStage: StageEmitter | undefined,
): StageEmitter {
  return (stage, result) => {
    try {
      onStage?.(stage, result);
    } catch {
      // A broken progress listener never fails the analysis.
    }
  };
}

export function emptyStageTimings(): AnalysisStageTimings {
  return {
    cacheMs: null,
    overviewMs: null,
    coreMs: null,
    trajectoryMs: null,
    supplyChainMs: null,
    totalMs: null,
  };
}
