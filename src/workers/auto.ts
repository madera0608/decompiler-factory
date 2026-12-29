// src/workers/auto.ts
// Orquestador unico v2.1.0: descubrimiento, clasificacion vendor/runtime,
// recuperacion determinista inmediata (`recovered/` + `PROJECT_MAP.md`) y pipeline LLM opcional.
//
// Uso: npm run auto -- <ruta_proyecto_epay> [flags]

import { createHash } from 'node:crypto';
import path from 'node:path';
import { loadEnv, type AppEnvConfig } from '../config/env.ts';
import { RABBITMQ_TOPOLOGY } from '../config/models.ts';
import type { EmbedTaskMessage, ModuleStatus, ParsedChunkV2 } from '../domain/types.ts';
import { AstMetadataExtractor } from '../infrastructure/ast/AstMetadataExtractor.ts';
import { AstParserService } from '../infrastructure/ast/AstParserService.ts';
import {
  ProjectScannerService,
  TRIVIAL_STUB_MAX_CHARS,
  type ProjectScanResult,
  type SkippedFileEntry,
} from '../infrastructure/ast/ProjectScannerService.ts';
import { PostgresRepoV2 } from '../infrastructure/database/PostgresRepoV2.ts';
import { RabbitMQTopology } from '../infrastructure/queue/RabbitMQTopology.ts';
import { runAssemble } from './assemble.ts';
import { runWorkerStage } from './runWorker.ts';

export interface AutoCliOptions {
  targetArg?: string;
  projectName?: string;
  dryRun: boolean;
  deterministicOnly: boolean;
  fastOnly: boolean;
  includeNightly: boolean;
  skipDocs: boolean;
  maxLlmChunks?: number;
  reset: boolean;
  help: boolean;
}

const RESUMABLE_DONE_STATUSES = new Set<ModuleStatus>([
  'DOCS_DONE',
  'COMPLETED',
  'SKIPPED_RUNTIME',
]);

function parseFlagValue(args: string[], prefix: string): string | undefined {
  const match = args.find((a) => a.startsWith(prefix));
  return match ? match.slice(prefix.length) : undefined;
}

export function parseAutoArgs(args: string[]): AutoCliOptions {
  const help = args.includes('--help') || args.includes('-h');
  const targetArg = args.find((a) => !a.startsWith('-'));
  const projectName = parseFlagValue(args, '--project=');
  const dryRun = args.includes('--dry-run');
  const includeNightly = args.includes('--include-nightly');
  const fastOnly = args.includes('--fast-only') && !includeNightly;
  const deterministicOnly =
    args.includes('--deterministic-only') || (!dryRun && !fastOnly && !includeNightly);
  const skipDocs = args.includes('--skip-docs');
  const reset = args.includes('--reset');
  const rawMax = parseFlagValue(args, '--max-llm-chunks=');
  let maxLlmChunks: number | undefined;

  if (rawMax !== undefined) {
    const parsed = Number.parseInt(rawMax, 10);
    if (!Number.isFinite(parsed) || parsed < 1) {
      throw new Error(`Valor invalido para --max-llm-chunks="${rawMax}" (debe ser entero >= 1).`);
    }
    maxLlmChunks = parsed;
  }

  return {
    ...(targetArg !== undefined ? { targetArg } : {}),
    ...(projectName !== undefined ? { projectName } : {}),
    dryRun,
    deterministicOnly,
    fastOnly,
    includeNightly,
    skipDocs,
    ...(maxLlmChunks !== undefined ? { maxLlmChunks } : {}),
    reset,
    help,
  };
}

function printHelp(): void {
  console.log(`
decompiler-factory v2.1.0 — Full-Project Autopilot

Uso:
  npm run auto -- <ruta_proyecto_epay> [flags]

Flags:
  --project=<nombre>     Nombre de proyecto (default: PROJECT_NAME en .env o "epay")
  --dry-run              Descubre, clasifica vendor/runtime y muestra ETA sin escribir ni tocar PG/RabbitMQ
  --deterministic-only   Genera output/<project>/recovered/, PROJECT_MAP.md y project_index.json (sin LLM/PG/RabbitMQ)
                         [modo por defecto si no se indica --fast-only ni --include-nightly]
  --fast-only            Fase determinista + ingest + embed + triage (AST-first) + day (1.5b + granite4) + assemble
  --include-nightly      Igual que --fast-only + nightly (7b) + segunda pasada day (docs) + assemble
  --skip-docs            Omite granite4:tiny-h cuando solo se prioriza reconstruccion de codigo .ts
  --max-llm-chunks=<N>   Limita cuantos chunks nuevos se encolan en esta corrida (reanudable)
  --reset                Vacia tablas *_v2 y purga las 7 colas RabbitMQ de v2 antes de correr
  --help, -h             Muestra esta ayuda
`.trim());
}

function formatSeconds(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `~${mins} min`;
  const hrs = Math.floor(mins / 60);
  return `~${hrs}h ${mins % 60}m`;
}

function printScanSummary(scan: ProjectScanResult, label: string): void {
  const s = scan.summary;
  console.log(`\n[${label}] Proyecto="${scan.project.projectName}" | Origen="${scan.project.rootDir}"`);
  console.log(
    `  Archivos JS: total=${s.totalFilesDiscovered} | negocio=${s.businessFiles} | vendor_omitidos=${s.skippedVendorFiles} | runtime_omitidos=${s.skippedRuntimeFiles}`
  );
  console.log(
    `  Capas negocio: backend_nextjs=${s.apiRoutesCount} | shared=${s.sharedChunksCount} | frontend_react=${s.frontendChunksCount}`
  );
  console.log(
    `  Modulos: negocio=${s.totalBusinessModules} | shims_omitidos=${s.skippedShimModules} | stubs_triviales=${s.skippedStubModules} | chunks_LLM_est=${s.estimatedBusinessChunks}`
  );
  console.log(
    `  Artefactos: usp_* unicos=${s.uniqueStoredProcedures.length} | envVars unicas=${s.uniqueEnvVars.length} | deps_package.json=${scan.project.declaredDependencies.length}`
  );
  console.log(
    `  ETA estimada: --fast-only=${formatSeconds(scan.etaEstimate.fastOnlySeconds)} (${scan.etaEstimate.fastOnlyChunks} chunks 1.5b) | --include-nightly=${formatSeconds(scan.etaEstimate.includeNightlySeconds)} (+${scan.etaEstimate.nightlyChunks} chunks 7b)`
  );

  if (scan.skippedFiles.length > 0) {
    const sample = scan.skippedFiles.slice(0, 10).map((f) => ({
      archivo: f.relativePath,
      categoria: f.skipCategory,
      paquete: f.matchedVendorPackage ?? '-',
      kb: Number((f.sizeBytes / 1024).toFixed(1)),
    }));
    console.log('  Muestra de archivos omitidos:');
    console.table(sample);
  }
}

function buildSkippedSummaryChunk(
  file: SkippedFileEntry,
  reason: string
): ParsedChunkV2 {
  const rawAstCode = `// Omitido automaticamente (${file.skipCategory}): ${reason}`;
  return {
    layer: file.layer,
    filePath: file.relativePath,
    chunkName: `${path.basename(file.relativePath, path.extname(file.relativePath))}::skipped_${file.skipCategory}`,
    parentChunkName: null,
    partIndex: null,
    partTotal: null,
    contentSha256: createHash('sha256').update(rawAstCode, 'utf-8').digest('hex'),
    rawAstCode,
    status: 'SKIPPED_RUNTIME',
    astImports: [],
    astExports: [],
    astRoutes: [],
    astHttpMethods: [],
    astReactMeta: {
      isClientComponent: false,
      isServerComponent: file.layer === 'backend_nextjs',
      hasJsx: false,
      hooks: [],
      components: [],
    },
    astSqlArtifacts: {
      usesMssql: false,
      storedProcedures: [],
      verbs: [],
      tables: [],
    },
    astLiterals: {
      envVars: [],
      queues: [],
      urls: [],
      npmPackages: file.matchedVendorPackage ? [file.matchedVendorPackage] : [],
      httpStatuses: [],
      headers: [],
    },
    astMetadata: {
      hasAsync: false,
      hasTryCatch: false,
      isRuntimeBoilerplate: true,
      headerContext: '',
      tokenEstimate: 0,
      isIndivisible: false,
      skipCategory: file.skipCategory,
      matchedVendorPackage: file.matchedVendorPackage,
    },
  };
}

function enrichChunkForAuto(
  chunk: ParsedChunkV2,
  scanner: ProjectScannerService,
  scan: ProjectScanResult
): ParsedChunkV2 {
  const resolvedRefs = scanner.resolveRefsForCodeSnippet(
    chunk.rawAstCode,
    scan.moduleMap,
    chunk.filePath
  );
  const trimmedLen = chunk.rawAstCode.trim().length;
  const isTrivialStub =
    trimmedLen < TRIVIAL_STUB_MAX_CHARS &&
    chunk.astSqlArtifacts.storedProcedures.length === 0 &&
    chunk.astHttpMethods.length === 0 &&
    chunk.astExports.length === 0;

  const skipCategory =
    chunk.status === 'SKIPPED_RUNTIME'
      ? chunk.astMetadata.skipCategory ?? 'framework_runtime'
      : isTrivialStub
        ? 'trivial_stub'
        : undefined;

  return {
    ...chunk,
    status: isTrivialStub ? 'SKIPPED_RUNTIME' : chunk.status,
    astMetadata: {
      ...chunk.astMetadata,
      ...(skipCategory ? { skipCategory } : {}),
      ...(isTrivialStub ? { isRuntimeBoilerplate: true } : {}),
      ...(resolvedRefs.length > 0 ? { resolvedModuleRefs: resolvedRefs } : {}),
    },
  };
}

function applyPropagatedHttpMethods(
  chunk: ParsedChunkV2,
  extractor: AstMetadataExtractor
): ParsedChunkV2 {
  if (!chunk.propagatedHttpMethods || chunk.propagatedHttpMethods.length === 0) {
    return chunk;
  }
  const missing = chunk.propagatedHttpMethods.some((m) => !chunk.astHttpMethods.includes(m));
  if (!missing) return chunk;

  const facts = extractor.extract(chunk.rawAstCode, {
    filePath: chunk.filePath,
    layer: chunk.layer,
    headerContext: chunk.astMetadata.headerContext,
    isIndivisible: chunk.astMetadata.isIndivisible,
    propagatedHttpMethods: chunk.propagatedHttpMethods,
  });
  return {
    ...chunk,
    astHttpMethods: facts.astHttpMethods,
  };
}

async function runIncrementalIngest(
  env: AppEnvConfig,
  scanner: ProjectScannerService,
  scan: ProjectScanResult,
  options: { reset: boolean; skipDocs: boolean; maxLlmChunks?: number }
): Promise<{
  totalChunks: number;
  enqueuedChunks: number;
  skippedChunks: number;
  resumedUnchanged: number;
  deferredByLimit: number;
}> {
  const repo = new PostgresRepoV2(env.pg);
  const queue = new RabbitMQTopology(env.rabbitmq);
  const extractor = new AstMetadataExtractor();
  const astService = new AstParserService({
    maxChunkChars: env.pipeline.maxChunkChars,
    metadataExtractor: extractor,
  });

  let totalChunks = 0;
  let enqueuedChunks = 0;
  let skippedChunks = 0;
  let resumedUnchanged = 0;
  let deferredByLimit = 0;

  try {
    await queue.connect();

    if (options.reset) {
      console.log('[Auto:reset] Vaciando tablas *_v2 y purgando las 7 colas RabbitMQ de v2...');
      await repo.resetV2Tables();
      const purged = await queue.purgeAllV2Queues();
      console.log('[Auto:reset] Colas purgadas:', purged);
    }

    // Registrar archivos omitidos (vendor_dependency / framework_runtime) como filas ligeras SKIPPED_RUNTIME
    for (const sk of scan.skippedFiles) {
      const summaryChunk = buildSkippedSummaryChunk(sk, sk.reason);
      await repo.upsertAstModule(scan.project.projectName, summaryChunk);
      skippedChunks += 1;
      totalChunks += 1;
    }

    // Procesar solo archivos de negocio reales
    for (const rf of scan.recoveredFiles) {
      const parsedChunks = (
        await astService.formatAndChunkFile(rf.absolutePath, rf.relativePath, rf.layer)
      ).map((chunk) =>
        enrichChunkForAuto(applyPropagatedHttpMethods(chunk, extractor), scanner, scan)
      );

      for (const chunk of parsedChunks) {
        totalChunks += 1;
        const upsert = await repo.upsertAstModule(scan.project.projectName, chunk);

        if (chunk.status === 'SKIPPED_RUNTIME') {
          skippedChunks += 1;
          continue;
        }

        const alreadyDone =
          !options.reset &&
          upsert.unchanged &&
          (RESUMABLE_DONE_STATUSES.has(upsert.status) ||
            (options.skipDocs && upsert.status === 'EXTRACT_FAST_DONE'));

        if (alreadyDone) {
          resumedUnchanged += 1;
          continue;
        }

        if (options.maxLlmChunks !== undefined && enqueuedChunks >= options.maxLlmChunks) {
          deferredByLimit += 1;
          continue;
        }

        const msg: EmbedTaskMessage = {
          moduleId: upsert.id,
          projectName: scan.project.projectName,
          attempt: 0,
          enqueuedAt: new Date().toISOString(),
        };
        await queue.publish(RABBITMQ_TOPOLOGY.queues.embed.routingKey, msg);
        enqueuedChunks += 1;
      }
    }

    return { totalChunks, enqueuedChunks, skippedChunks, resumedUnchanged, deferredByLimit };
  } finally {
    await queue.close().catch(() => undefined);
    await repo.close().catch(() => undefined);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cli = parseAutoArgs(args);

  if (cli.help || !cli.targetArg) {
    printHelp();
    process.exit(cli.help ? 0 : 1);
  }

  const startedAt = Date.now();
  const env = loadEnv();
  const projectName = cli.projectName || env.projectName;
  const scanner = new ProjectScannerService();

  const scan = await scanner.scanProject(cli.targetArg, {
    projectName,
    inputDir: env.inputDir,
    maxChunkChars: env.pipeline.maxChunkChars,
    skipDocs: cli.skipDocs,
  });

  if (cli.dryRun) {
    printScanSummary(scan, 'Auto --dry-run');
    console.log('\n[Auto --dry-run] Sin escritura en disco ni conexion a PG/RabbitMQ/Ollama.');
    return;
  }

  const totalStages = cli.deterministicOnly ? 1 : cli.includeNightly ? (cli.skipDocs ? 6 : 7) : 5;
  let stage = 1;

  console.log(
    `\n[Auto ${stage}/${totalStages}] Fase determinista: escribiendo recovered/, PROJECT_MAP.md y project_index.json...`
  );
  const written = await scanner.writeRecoveredArtifacts(scan, env.outputDir);
  printScanSummary(scan, `Auto ${stage}/${totalStages}`);
  console.log(
    `[Auto ${stage}/${totalStages}] Escritos ${written.writtenFiles} archivos en ${written.projectOutDir}/recovered/ (+ PROJECT_MAP.md, project_index.json) en ${((Date.now() - startedAt) / 1000).toFixed(1)}s.`
  );

  if (cli.deterministicOnly) {
    console.log(
      `\n[Auto] Listo para editar codigo en ${written.projectOutDir}/recovered/. Para ejecutar IA despues usa --fast-only o --include-nightly.`
    );
    return;
  }

  stage += 1;
  console.log(
    `\n[Auto ${stage}/${totalStages}] Ingesta incremental${cli.reset ? ' (--reset)' : ' (reanudable)'}...`
  );
  const ingestStats = await runIncrementalIngest(env, scanner, scan, {
    reset: cli.reset,
    skipDocs: cli.skipDocs,
    ...(cli.maxLlmChunks !== undefined ? { maxLlmChunks: cli.maxLlmChunks } : {}),
  });
  console.log(
    `[Auto ${stage}/${totalStages}] total=${ingestStats.totalChunks} | encolados=${ingestStats.enqueuedChunks} | omitidos=${ingestStats.skippedChunks} | reanudados_ok=${ingestStats.resumedUnchanged} | diferidos_limite=${ingestStats.deferredByLimit}`
  );

  stage += 1;
  console.log(`\n[Auto ${stage}/${totalStages}] Ejecutando worker --mode=embed --exit-when-empty...`);
  await runWorkerStage('embed', {
    env,
    exitWhenEmpty: true,
    totalHint: ingestStats.enqueuedChunks,
    registerSignalHandlers: true,
  });

  stage += 1;
  console.log(`\n[Auto ${stage}/${totalStages}] Ejecutando worker --mode=triage --exit-when-empty (AST-first)...`);
  await runWorkerStage('triage', {
    env,
    exitWhenEmpty: true,
    totalHint: ingestStats.enqueuedChunks,
    registerSignalHandlers: true,
  });

  stage += 1;
  console.log(
    `\n[Auto ${stage}/${totalStages}] Ejecutando worker --mode=day --exit-when-empty${cli.skipDocs ? ' (--skip-docs)' : ''}...`
  );
  await runWorkerStage('day', {
    env,
    exitWhenEmpty: true,
    skipDocs: cli.skipDocs,
    totalHint: ingestStats.enqueuedChunks,
    registerSignalHandlers: true,
  });

  if (cli.includeNightly) {
    stage += 1;
    console.log(
      `\n[Auto ${stage}/${totalStages}] Ejecutando worker --mode=nightly --exit-when-empty (qwen2.5-coder:7b)...`
    );
    await runWorkerStage('nightly', {
      env,
      exitWhenEmpty: true,
      skipDocs: cli.skipDocs,
      totalHint: scan.etaEstimate.nightlyChunks,
      registerSignalHandlers: true,
    });

    if (!cli.skipDocs) {
      stage += 1;
      console.log(
        `\n[Auto ${stage}/${totalStages}] Segunda pasada --mode=day --exit-when-empty (docs encadenados desde nightly)...`
      );
      await runWorkerStage('day', {
        env,
        exitWhenEmpty: true,
        skipDocs: false,
        totalHint: scan.etaEstimate.nightlyChunks,
        registerSignalHandlers: true,
      });
    }
  }

  console.log(`\n[Auto] Ensamblando proyecto '${projectName}' en output/${projectName}/assembled/...`);
  const assembled = await runAssemble({ projectName, outputDir: env.outputDir, env });

  // Reportar estado final y pendientes en q.reconstruct.nightly si se corrio --fast-only
  const repo = new PostgresRepoV2(env.pg);
  const queue = new RabbitMQTopology(env.rabbitmq);
  try {
    const statusCounts = await repo.getProjectStatusCounts(projectName);
    await queue.connect();
    const nightlyStats = await queue.getQueueStats(RABBITMQ_TOPOLOGY.queues.reconstructNightly.name);
    console.log('\n[Auto] Estado final en code_modules_v2:', statusCounts);
    console.log(
      `[Auto] Assemble: unidades=${assembled.totalUnits} | validas=${assembled.validUnits} | con_errores=${assembled.invalidUnits} -> ${assembled.baseOut}`
    );
    if (cli.fastOnly && nightlyStats.messageCount > 0) {
      console.log(
        `[Auto] Quedan ${nightlyStats.messageCount} chunks complejos en q.reconstruct.nightly. Ejecuta con --include-nightly cuando quieras procesarlos con 7b.`
      );
    }
  } finally {
    await queue.close().catch(() => undefined);
    await repo.close().catch(() => undefined);
  }

  console.log(
    `[Auto] Pipeline v2.1.0 finalizado en ${formatSeconds(Math.round((Date.now() - startedAt) / 1000))}.`
  );
}

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]).endsWith(path.join('src', 'workers', 'auto.ts'));

if (isDirectRun) {
  main().catch((err) => {
    console.error('[Auto v2.1.0] Error fatal:', err);
    process.exit(1);
  });
}
