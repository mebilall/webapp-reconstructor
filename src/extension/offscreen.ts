import type {
  WorkerRequestMessage,
  WorkerResponseMessage,
} from '../worker/pipeline.worker';

let activeBlobUrls: string[] = [];

function cleanupOldBlobs() {
  while (activeBlobUrls.length > 3) {
    const old = activeBlobUrls.shift();
    if (old) URL.revokeObjectURL(old);
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== 'webapp-reconstructor-offscreen') {
    return false;
  }

  if (message.type === 'RUN_PIPELINE_JOB' && typeof message.sessionId === 'string') {
    const sessionId: string = message.sessionId;
    const requestId = `job_${Date.now()}`;

    const worker = new Worker(
      new URL('../worker/pipeline.worker.ts', import.meta.url),
      { type: 'module' }
    );

    worker.addEventListener(
      'message',
      (ev: MessageEvent<WorkerResponseMessage>) => {
        const data = ev.data;
        if (!data || data.requestId !== requestId) return;

        if (data.type === 'PIPELINE_PROGRESS') {
          chrome.runtime
            .sendMessage({
              source: 'webapp-reconstructor-offscreen',
              type: 'OFFSCREEN_PROGRESS',
              progress: data.progress,
            })
            .catch(() => {});
        } else if (data.type === 'PIPELINE_COMPLETE') {
          cleanupOldBlobs();
          const blob = new Blob([data.zipBuffer], { type: 'application/zip' });
          const blobUrl = URL.createObjectURL(blob);
          activeBlobUrls.push(blobUrl);
          worker.terminate();
          sendResponse({
            ok: true,
            blobUrl,
            zipFileName: data.zipFileName,
            summary: data.summary,
          });
        } else if (data.type === 'PIPELINE_ERROR') {
          worker.terminate();
          sendResponse({
            ok: false,
            error: data.error,
          });
        }
      }
    );

    worker.addEventListener('error', (err) => {
      worker.terminate();
      sendResponse({
        ok: false,
        error: err.message || 'Pipeline Web Worker execution failed',
      });
    });

    worker.postMessage({
      type: 'BUILD_FROM_IDB',
      requestId,
      sessionId,
    } satisfies WorkerRequestMessage);

    return true; // Asynchronous sendResponse
  }

  return false;
});
