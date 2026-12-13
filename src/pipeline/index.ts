import type {
  FullRecordingDataset,
  PipelineBuildResult,
  PipelineProgressUpdate,
} from '../shared/types';
import { formatJsOrTs } from './ast-unminifier';
import { runStage1SourceMapRecovery } from './stage1-sourcemaps';
import { runStage2BundleUnpacking } from './stage2-unbundler';
import { runStage3BackendAnnotator } from './stage3-annotator';
import { runStage4BlueprintGeneration } from './stage4-blueprint';
import { packageReconstructionZip } from './zip-packager';

export async function executeReconstructionPipeline(
  dataset: FullRecordingDataset,
  onProgress?: (update: PipelineProgressUpdate) => void
): Promise<PipelineBuildResult> {
  const sessionId = dataset.metadata.sessionId;
  const report = (
    percent: number,
    stage: PipelineProgressUpdate['stage'],
    message: string,
    detail?: string
  ) => {
    onProgress?.({ sessionId, percent, stage, message, detail });
  };

  report(
    10,
    'stage-1-sourcemaps',
    'Stage 1/4: Recovering original source trees from .js.map and .css.map files...'
  );
  const sourceMapStage = runStage1SourceMapRecovery(
    dataset.scripts,
    dataset.stylesheets
  );

  const mutableFilesByPath = new Map<string, string>();
  for (const rec of sourceMapStage.recoveredFiles) {
    const isTsLike = /\.(tsx?|jsx?)$/.test(rec.outputPath);
    const content = isTsLike
      ? await formatJsOrTs(rec.content, /\.tsx?$/.test(rec.outputPath))
      : rec.content;
    mutableFilesByPath.set(rec.outputPath, content);
  }

  report(
    28,
    'stage-2-unbundling',
    `Stage 2/4: Unpacking bundles & running AST unminification (${dataset.scripts.length} script chunks)...`
  );
  const unpackedModules = await runStage2BundleUnpacking(
    dataset.scripts,
    sourceMapStage.coveredChunkUrls,
    (detail, ratio = 0.5) =>
      report(
        Math.min(56, Math.round(28 + ratio * 28)),
        'stage-2-unbundling',
        'Stage 2/4: AST unminifying & formatting ES modules...',
        detail
      )
  );

  for (const mod of unpackedModules) {
    mutableFilesByPath.set(mod.outputPath, mod.code);
  }

  report(
    60,
    'stage-4-supabase-blueprint',
    `Stage 3/4: Inferring OpenAPI 3.1, TypeScript schemas & Supabase PostgreSQL DDL (${dataset.networkCalls.length} calls)...`
  );
  const blueprint = await runStage4BlueprintGeneration(
    dataset.networkCalls,
    dataset.metadata.options.appNameOverride || dataset.metadata.appName,
    dataset.metadata.origin
  );

  report(
    74,
    'stage-3-annotating',
    'Stage 4/4: Resolving runtime Error().stack traces & injecting [SUPABASE_INTEGRATION_POINT] markers...'
  );
  const annotationResult = runStage3BackendAnnotator({
    networkCalls: dataset.networkCalls,
    scripts: dataset.scripts,
    sourceMapStage,
    unpackedModules,
    endpointByCallId: blueprint.endpointByCallId,
    mutableFilesByPath,
  });

  return packageReconstructionZip({
    dataset,
    recoveredFiles: sourceMapStage.recoveredFiles,
    unpackedModules,
    mutableFilesByPath,
    integrationPoints: annotationResult.integrationPoints,
    actionTimeline: annotationResult.actionTimeline,
    blueprint,
    onProgress: (upd) => report(upd.percent, upd.stage, upd.message, upd.detail),
  });
}
