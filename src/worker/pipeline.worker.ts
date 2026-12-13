import { executeReconstructionPipeline } from '../pipeline';
import { loadFullRecordingDataset } from '../shared/idb-store';
import type {
  FullRecordingDataset,
  PipelineProgressUpdate,
} from '../shared/types';

export type WorkerRequestMessage =
  | {
      type: 'BUILD_FROM_IDB';
      requestId: string;
      sessionId: string;
    }
  | {
      type: 'BUILD_FROM_DATASET';
      requestId: string;
      dataset: FullRecordingDataset;
    };

export type WorkerResponseMessage =
  | {
      type: 'PIPELINE_PROGRESS';
      requestId: string;
      progress: PipelineProgressUpdate;
    }
  | {
      type: 'PIPELINE_COMPLETE';
      requestId: string;
      zipFileName: string;
      zipBuffer: ArrayBuffer;
      summary: {
        fileCount: number;
        zipByteSize: number;
        recoveredOriginalFiles: number;
        unpackedModules: number;
        integrationPointsCount: number;
        normalizedEndpointsCount: number;
        inferredTablesCount: number;
        edgeFunctionsCount: number;
      };
      textFilesPreview: Record<string, string>;
    }
  | {
      type: 'PIPELINE_ERROR';
      requestId: string;
      error: string;
    };

interface MinimalWorkerScope {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(
    type: 'message',
    listener: (event: MessageEvent<WorkerRequestMessage>) => void
  ): void;
}

const ctx = self as unknown as MinimalWorkerScope;

ctx.addEventListener('message', async (event: MessageEvent<WorkerRequestMessage>) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;

  try {
    let dataset: FullRecordingDataset;
    if (msg.type === 'BUILD_FROM_IDB') {
      ctx.postMessage({
        type: 'PIPELINE_PROGRESS',
        requestId: msg.requestId,
        progress: {
          sessionId: msg.sessionId,
          percent: 4,
          stage: 'loading-db',
          message: 'Streaming recorded chunks & payloads from local IndexedDB...',
        },
      } satisfies WorkerResponseMessage);
      dataset = await loadFullRecordingDataset(msg.sessionId);
    } else if (msg.type === 'BUILD_FROM_DATASET') {
      dataset = msg.dataset;
    } else {
      return;
    }

    const result = await executeReconstructionPipeline(dataset, (progress) => {
      ctx.postMessage({
        type: 'PIPELINE_PROGRESS',
        requestId: msg.requestId,
        progress,
      } satisfies WorkerResponseMessage);
    });

    const exactBuffer = result.zipBytes.buffer.slice(
      result.zipBytes.byteOffset,
      result.zipBytes.byteOffset + result.zipBytes.byteLength
    ) as ArrayBuffer;

    ctx.postMessage(
      {
        type: 'PIPELINE_COMPLETE',
        requestId: msg.requestId,
        zipFileName: result.zipFileName,
        zipBuffer: exactBuffer,
        summary: result.summary,
        textFilesPreview: result.textFilesPreview,
      } satisfies WorkerResponseMessage,
      [exactBuffer]
    );
  } catch (err) {
    ctx.postMessage({
      type: 'PIPELINE_ERROR',
      requestId: msg.requestId,
      error: err instanceof Error ? err.message : String(err),
    } satisfies WorkerResponseMessage);
  }
});
