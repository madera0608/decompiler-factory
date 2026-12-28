// src/workers/runWorker.ts
// Unico lanzador parametrizado v2.0.0: --mode=embed|triage|day|vision|nightly

import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { loadEnv, type AppEnvConfig } from '../config/env.ts';
import { RABBITMQ_TOPOLOGY } from '../config/models.ts';
import type {
  ArchitectDocsResult,
  CodeModuleRecordV2,
  DocsArchitectTaskMessage,
  EmbedTaskMessage,
  ExtractFastTaskMessage,
  LockName,
  ReconstructNightlyTaskMessage,
  TriageResult,
  TriageRoute,
  TriageTaskMessage,
  ValidationReportV2,
  VisionOcrTaskMessage,
  WorkerMode,
} from '../domain/types.ts';
import { OllamaClient } from '../infrastructure/ollama/OllamaClient.ts';
import { PostgresRepoV2 } from '../infrastructure/database/PostgresRepoV2.ts';
import { RabbitMQTopology } from '../infrastructure/queue/RabbitMQTopology.ts';
import { CodeValidatorService } from '../infrastructure/validation/CodeValidatorService.ts';

const VALID_MODES = new Set<WorkerMode>(['embed', 'triage', 'day', 'vision', 'nightly']);

function parseWorkerMode(args: string[]): WorkerMode {
  const flag = args.find((a) => a.startsWith('--mode='));
  const raw = flag ? flag.slice('--mode='.length) : '';
  if (!VALID_MODES.has(raw as WorkerMode)) {
    throw new Error(
      `Modo invalido "${raw}". Uso: npm run worker -- --mode=embed|triage|day|vision|nightly`
    );
  }
  return raw as WorkerMode;
}

function lockForMode(mode: WorkerMode): LockName {
  return mode === 'embed' || mode === 'triage' ? 'gpu-slot' : 'cpu-slot';
}

function fallbackTriageRoute(module: CodeModuleRecordV2): TriageRoute {
  const pkgs = new Set(module.astLiterals.npmPackages);
  if (
    module.astSqlArtifacts.usesMssql ||
    module.astSqlArtifacts.storedProcedures.length > 0 ||
    pkgs.has('stripe') ||
    pkgs.has('plaid') ||
    pkgs.has('square') ||
    pkgs.has('next-auth') ||
    pkgs.has('jose')
  ) {
    return 'reconstruct_nightly';
  }
  if (module.rawAstCode.length <= 700 && !module.astMetadata.hasTryCatch) {
    return 'extract_fast';
  }
  return 'docs_architect';
}

function buildEmbedText(module: CodeModuleRecordV2): string {
  const facts = [
    `Archivo: ${module.filePath}`,
    `Modulo: ${module.chunkName}`,
    `Capa: ${module.layer}`,
    module.astRoutes.length > 0 ? `Rutas: ${module.astRoutes.join(', ')}` : '',
    module.astHttpMethods.length > 0 ? `Metodos: ${module.astHttpMethods.join(', ')}` : '',
    module.astLiterals.npmPackages.length > 0
      ? `Paquetes: ${module.astLiterals.npmPackages.join(', ')}`
      : '',
    module.astSqlArtifacts.storedProcedures.length > 0
      ? `SP: ${module.astSqlArtifacts.storedProcedures.join(', ')}`
      : '',
    module.astReactMeta.hooks.length > 0 ? `Hooks: ${module.astReactMeta.hooks.join(', ')}` : '',
  ].filter(Boolean);

  return `${facts.join('\n')}\nCodigo:\n${module.rawAstCode}`;
}

function formatArchitectMarkdown(
  chunkName: string,
  docs: ArchitectDocsResult | null,
  report: ValidationReportV2
): string {
  const sections: string[] = [`# ${chunkName}`];

  if (docs) {
    sections.push(
      `## Proposito\n${docs.purpose || 'No especificado.'}`,
      `## Reglas de Negocio\n${docs.businessRules.map((r) => `- ${r}`).join('\n') || '- Ninguna reportada.'}`,
      `## Entradas\n${docs.inputs.map((i) => `- ${i}`).join('\n') || '- Ninguna reportada.'}`,
      `## Salidas\n${docs.outputs.map((o) => `- ${o}`).join('\n') || '- Ninguna reportada.'}`,
      `## Dependencias\n${docs.dependencies.map((d) => `- ${d}`).join('\n') || '- Ninguna reportada.'}`,
      `## Puntos Seguros para Modificar\n${docs.safeEditPoints.map((p) => `- ${p}`).join('\n') || '- Ninguno reportado.'}`,
      `## Riesgos\n${docs.risks.map((r) => `- ${r}`).join('\n') || '- Ninguno reportado.'}`
    );
  } else {
    sections.push('## Documentacion\nNo se pudo parsear JSON estructurado de granite4:tiny-h.');
  }

  if (!report.isValid) {
    const alerts = [
      ...report.llmErrors,
      ...report.repeatedArrayPaths,
      ...report.syntaxErrors,
      ...report.missingArtifacts,
    ];
    sections.push(
      `---\n## Alertas de Validacion\n${alerts.map((a) => `- ${a}`).join('\n')}`
    );
  }

  return `${sections.join('\n\n')}\n`;
}

function formatReconstructionReport(
  chunkName: string,
  summary: string,
  notes: string[],
  report: ValidationReportV2
): string {
  const lines = [
    `\n\n---\n## Reconstruccion Nocturna (${chunkName})`,
    summary || 'Sin resumen adicional.',
  ];
  if (notes.length > 0) {
    lines.push('### Notas de Preservacion', ...notes.map((n) => `- ${n}`));
  }
  if (!report.isValid || report.warnings.length > 0) {
    lines.push('### Validacion');
    for (const err of [
      ...report.syntaxErrors,
      ...report.missingArtifacts,
      ...report.llmErrors,
    ]) {
      lines.push(`- ERROR: ${err}`);
    }
    for (const warn of report.warnings) {
      lines.push(`- WARN: ${warn}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

async function writeCandidateFiles(
  env: AppEnvConfig,
  module: CodeModuleRecordV2,
  code: string | null,
  markdown: string | null
): Promise<void> {
  const safeChunk = module.chunkName.replace(/[^a-zA-Z0-9_-]/g, '_');
  const targetDir = path.resolve(
    process.cwd(),
    env.outputDir,
    module.projectName,
    module.layer,
    path.dirname(module.filePath)
  );
  await fs.mkdir(targetDir, { recursive: true });

  if (code !== null) {
    const ext =
      module.layer === 'frontend_react' || module.astReactMeta.hasJsx ? '.tsx' : '.ts';
    await fs.writeFile(path.join(targetDir, `${safeChunk}${ext}`), code, 'utf-8');
  }
  if (markdown !== null) {
    await fs.writeFile(path.join(targetDir, `${safeChunk}.md`), markdown, 'utf-8');
  }
}

function createSerialMutex(): <T>(fn: () => Promise<T>) => Promise<T> {
  let chain: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => undefined);
    return next;
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runEmbedMode(
  env: AppEnvConfig,
  ollama: OllamaClient,
  repo: PostgresRepoV2,
  queue: RabbitMQTopology,
  shouldStop: () => boolean
): Promise<void> {
  const batchSize = env.pipeline.embedBatchSize;
  const idleUnloadMs = 60_000;
  let lastWorkAt = Date.now();
  let modelLoaded = false;

  console.log(
    `[Worker:embed] Escuchando '${RABBITMQ_TOPOLOGY.queues.embed.name}' (lotes=${batchSize}, keep_alive=${env.pipeline.embedKeepAlive})...`
  );

  while (!shouldStop()) {
    const batch = await queue.getBatch<EmbedTaskMessage>(
      RABBITMQ_TOPOLOGY.queues.embed.name,
      batchSize
    );

    if (batch.length === 0) {
      if (modelLoaded && Date.now() - lastWorkAt > idleUnloadMs) {
        console.log('[Worker:embed] Cola inactiva; liberando VRAM 940M (keep_alive=0).');
        await ollama.unloadModel('embed');
        modelLoaded = false;
      }
      await sleep(2000);
      continue;
    }

    lastWorkAt = Date.now();
    const loadedItems: Array<{
      item: (typeof batch)[number];
      module: CodeModuleRecordV2;
      text: string;
    }> = [];

    for (const item of batch) {
      try {
        const mod = await repo.getModuleById(item.payload.moduleId);
        if (!mod || mod.status === 'SKIPPED_RUNTIME') {
          queue.ackMessage(item.msg);
          continue;
        }
        loadedItems.push({ item, module: mod, text: buildEmbedText(mod) });
      } catch (err) {
        await queue.failMessage(RABBITMQ_TOPOLOGY.queues.embed.name, item.msg, err);
      }
    }

    if (loadedItems.length === 0) continue;

    try {
      const embedOutput = await ollama.embedBatch(
        loadedItems.map((x) => x.text),
        env.pipeline.embedKeepAlive
      );
      modelLoaded = true;

      await repo.recordLlmExecution({
        projectName: loadedItems[0]!.module.projectName,
        moduleId: loadedItems.length === 1 ? loadedItems[0]!.module.id : null,
        queueName: RABBITMQ_TOPOLOGY.queues.embed.name,
        telemetry: embedOutput.telemetry,
      });

      for (let i = 0; i < loadedItems.length; i += 1) {
        const entry = loadedItems[i]!;
        const vector = embedOutput.embeddings[i]!;
        await repo.updateEmbeddingAndIndexed(entry.module.id, vector);

        const triageMsg: TriageTaskMessage = {
          moduleId: entry.module.id,
          projectName: entry.module.projectName,
          attempt: 0,
          enqueuedAt: new Date().toISOString(),
        };
        await queue.publish(RABBITMQ_TOPOLOGY.queues.triage.routingKey, triageMsg);
        queue.ackMessage(entry.item.msg);
      }

      console.log(
        `[Worker:embed] Lote indexado (${loadedItems.length} modulos) en ${embedOutput.telemetry.durationMs}ms.`
      );
    } catch (err) {
      console.error('[Worker:embed] Error en lote /api/embed:', err);
      for (const entry of loadedItems) {
        await queue.failMessage(RABBITMQ_TOPOLOGY.queues.embed.name, entry.item.msg, err);
      }
    }
  }

  if (modelLoaded) {
    console.log('[Worker:embed] Apagando: liberando VRAM 940M (keep_alive=0).');
    await ollama.unloadModel('embed').catch(() => undefined);
  }
}

async function runTriageMode(
  ollama: OllamaClient,
  repo: PostgresRepoV2,
  queue: RabbitMQTopology,
  validator: CodeValidatorService
): Promise<void> {
  console.log(`[Worker:triage] Escuchando '${RABBITMQ_TOPOLOGY.queues.triage.name}' (prefetch=1)...`);

  await queue.consumeSequential<TriageTaskMessage>(
    RABBITMQ_TOPOLOGY.queues.triage.name,
    async (payload) => {
      const mod = await repo.getModuleById(payload.moduleId);
      if (!mod || mod.status === 'SKIPPED_RUNTIME') return;

      const output = await ollama.triageChunk({
        filePath: mod.filePath,
        chunkName: mod.chunkName,
        layer: mod.layer,
        code: mod.rawAstCode,
        astFacts: mod,
      });

      const validation = validator.validateStructuredResponse(output.telemetry, output.parsed);

      await repo.recordLlmExecution({
        projectName: mod.projectName,
        moduleId: mod.id,
        queueName: RABBITMQ_TOPOLOGY.queues.triage.name,
        telemetry: {
          ...output.telemetry,
          status: validation.isValid ? 'OK' : 'VALIDATION_WARNING',
        },
      });

      const triageResult: TriageResult =
        output.parsed && validation.isValid
          ? output.parsed
          : {
              route: fallbackTriageRoute(mod),
              complexity: 'medium',
              domain: 'fallback-ast',
              reason:
                output.parseError ||
                validation.llmErrors.join('; ') ||
                'Clasificacion de respaldo por hechos AST.',
              needsReconstruction: fallbackTriageRoute(mod) === 'reconstruct_nightly',
            };

      await repo.saveTriageResult(mod.id, triageResult, validation);

      const enqueuedAt = new Date().toISOString();
      if (triageResult.route === 'extract_fast') {
        const msg: ExtractFastTaskMessage = {
          moduleId: mod.id,
          projectName: mod.projectName,
          triageReason: triageResult.reason,
          attempt: 0,
          enqueuedAt,
        };
        await queue.publish(RABBITMQ_TOPOLOGY.queues.extractFast.routingKey, msg);
      } else if (triageResult.route === 'reconstruct_nightly') {
        const msg: ReconstructNightlyTaskMessage = {
          moduleId: mod.id,
          projectName: mod.projectName,
          triageReason: triageResult.reason,
          attempt: 0,
          enqueuedAt,
        };
        await queue.publish(RABBITMQ_TOPOLOGY.queues.reconstructNightly.routingKey, msg);
      } else {
        const msg: DocsArchitectTaskMessage = {
          moduleId: mod.id,
          projectName: mod.projectName,
          triageReason: triageResult.reason,
          attempt: 0,
          enqueuedAt,
        };
        await queue.publish(RABBITMQ_TOPOLOGY.queues.docsArchitect.routingKey, msg);
      }

      console.log(
        `[Worker:triage] ${mod.chunkName} -> ${triageResult.route} (${output.telemetry.durationMs}ms)`
      );
    }
  );
}

async function runDayMode(
  env: AppEnvConfig,
  ollama: OllamaClient,
  repo: PostgresRepoV2,
  queue: RabbitMQTopology,
  validator: CodeValidatorService
): Promise<void> {
  const runSerial = createSerialMutex();
  console.log(
    `[Worker:day] Escuchando serialmente '${RABBITMQ_TOPOLOGY.queues.extractFast.name}' y '${RABBITMQ_TOPOLOGY.queues.docsArchitect.name}'...`
  );

  await queue.consumeSequential<ExtractFastTaskMessage>(
    RABBITMQ_TOPOLOGY.queues.extractFast.name,
    async (payload) => {
      await runSerial(async () => {
        const mod = await repo.getModuleById(payload.moduleId);
        if (!mod) return;

        const output = await ollama.extractFastDeobfuscation({
          filePath: mod.filePath,
          chunkName: mod.chunkName,
          layer: mod.layer,
          code: mod.rawAstCode,
          astFacts: mod,
        });

        const validation = validator.validateStructuredResponse(output.telemetry, output.parsed);

        await repo.recordLlmExecution({
          projectName: mod.projectName,
          moduleId: mod.id,
          queueName: RABBITMQ_TOPOLOGY.queues.extractFast.name,
          telemetry: {
            ...output.telemetry,
            status: validation.isValid ? 'OK' : 'VALIDATION_WARNING',
          },
        });

        const safeExtraction = output.parsed ?? {
          summary: '',
          renamedSymbols: [],
          keyBehaviors: [],
          needsArchitectDocs: true,
        };

        await repo.saveFastExtraction(
          mod.id,
          safeExtraction,
          validation,
          validation.isValid ? 'EXTRACT_FAST_DONE' : 'NEEDS_REVIEW'
        );

        if (safeExtraction.needsArchitectDocs) {
          const nextMsg: DocsArchitectTaskMessage = {
            moduleId: mod.id,
            projectName: mod.projectName,
            triageReason: 'Escalado desde q.extract.fast',
            attempt: 0,
            enqueuedAt: new Date().toISOString(),
          };
          await queue.publish(RABBITMQ_TOPOLOGY.queues.docsArchitect.routingKey, nextMsg);
        }

        console.log(
          `[Worker:day:extract] ${mod.chunkName} -> valid=${validation.isValid} (${output.telemetry.durationMs}ms)`
        );
      });
    }
  );

  await queue.consumeSequential<DocsArchitectTaskMessage>(
    RABBITMQ_TOPOLOGY.queues.docsArchitect.name,
    async (payload) => {
      await runSerial(async () => {
        const mod = await repo.getModuleById(payload.moduleId);
        if (!mod) return;

        const ragContext = await repo.findSimilarModules(mod.id, mod.projectName, 2);
        const output = await ollama.analyzeAndDocumentArchitect({
          filePath: mod.filePath,
          chunkName: mod.chunkName,
          layer: mod.layer,
          code: mod.rawAstCode,
          astFacts: mod,
          ragContext,
        });

        const validation = validator.validateStructuredResponse(output.telemetry, output.parsed);

        await repo.recordLlmExecution({
          projectName: mod.projectName,
          moduleId: mod.id,
          queueName: RABBITMQ_TOPOLOGY.queues.docsArchitect.name,
          telemetry: {
            ...output.telemetry,
            status: validation.isValid ? 'OK' : 'VALIDATION_WARNING',
          },
        });

        const docsMd = formatArchitectMarkdown(mod.chunkName, output.parsed, validation);
        await repo.saveArchitectDocs(
          mod.id,
          output.parsed,
          docsMd,
          validation,
          validation.isValid ? 'DOCS_DONE' : 'NEEDS_REVIEW'
        );

        await writeCandidateFiles(env, mod, null, docsMd);
        console.log(
          `[Worker:day:architect] ${mod.chunkName} -> valid=${validation.isValid} (${output.telemetry.durationMs}ms)`
        );
      });
    }
  );
}

async function runVisionMode(
  ollama: OllamaClient,
  repo: PostgresRepoV2,
  queue: RabbitMQTopology,
  validator: CodeValidatorService
): Promise<void> {
  console.log(
    `[Worker:vision] Escuchando '${RABBITMQ_TOPOLOGY.queues.visionOcr.name}' (qwen3.5:2b-q4_K_M en espera)...`
  );

  await queue.consumeSequential<VisionOcrTaskMessage>(
    RABBITMQ_TOPOLOGY.queues.visionOcr.name,
    async (payload) => {
      const imagePath = path.resolve(process.cwd(), payload.imagePath);
      const imageBuffer = await fs.readFile(imagePath);
      const imageBase64 = imageBuffer.toString('base64');

      const input = payload.routeHint
        ? { imageBase64, routeHint: payload.routeHint }
        : { imageBase64 };
      const output = await ollama.describeUiScreenshot(input);
      const validation = validator.validateStructuredResponse(output.telemetry, output.parsed);

      await repo.recordLlmExecution({
        projectName: payload.projectName,
        visualArtifactId: payload.artifactId,
        queueName: RABBITMQ_TOPOLOGY.queues.visionOcr.name,
        telemetry: {
          ...output.telemetry,
          status: validation.isValid ? 'OK' : 'VALIDATION_WARNING',
        },
      });

      const descriptionMd = output.parsed
        ? [
            `# ${output.parsed.visibleTitle || 'Captura UI'}`,
            `Ruta sugerida: ${output.parsed.routeOrSectionHint || 'No visible'}`,
            `## Textos Visibles\n${output.parsed.visibleTexts.map((t) => `- ${t}`).join('\n')}`,
            `## Elementos Interactivos\n${output.parsed.interactiveElements.map((e) => `- ${e}`).join('\n')}`,
            `## Columnas\n${output.parsed.dataColumns.map((c) => `- ${c}`).join('\n')}`,
          ].join('\n\n')
        : 'OCR sin salida JSON valida.';

      await repo.saveVisualArtifactResult({
        artifactId: payload.artifactId,
        ocrResult: output.parsed,
        descriptionMd,
        status: validation.isValid ? 'COMPLETED' : 'NEEDS_REVIEW',
      });

      console.log(
        `[Worker:vision] ${payload.artifactId} -> valid=${validation.isValid} (${output.telemetry.durationMs}ms)`
      );
    }
  );
}

async function runNightlyMode(
  env: AppEnvConfig,
  ollama: OllamaClient,
  repo: PostgresRepoV2,
  queue: RabbitMQTopology,
  validator: CodeValidatorService
): Promise<void> {
  console.log(
    `[Worker:nightly] Escuchando '${RABBITMQ_TOPOLOGY.queues.reconstructNightly.name}' (qwen2.5-coder:7b)...`
  );

  await queue.consumeSequential<ReconstructNightlyTaskMessage>(
    RABBITMQ_TOPOLOGY.queues.reconstructNightly.name,
    async (payload) => {
      const mod = await repo.getModuleById(payload.moduleId);
      if (!mod) return;

      const ragContext = await repo.findSimilarModules(mod.id, mod.projectName, 2);
      const output = await ollama.reconstructHeavyTypeScript({
        filePath: mod.filePath,
        chunkName: mod.chunkName,
        layer: mod.layer,
        code: mod.rawAstCode,
        astFacts: mod,
        ragContext,
        isIndivisible: mod.astMetadata.isIndivisible,
      });

      const reconstructedTs = output.parsed?.typescript ?? '';
      const validation = validator.validateReconstruction({
        rawAstCode: mod.rawAstCode,
        reconstructedTs,
        isReact: mod.layer === 'frontend_react' || mod.astReactMeta.hasJsx,
        astFacts: mod,
        telemetry: output.telemetry,
        parsedJson: output.parsed,
      });

      for (const attempt of output.attempts) {
        await repo.recordLlmExecution({
          projectName: mod.projectName,
          moduleId: mod.id,
          queueName: RABBITMQ_TOPOLOGY.queues.reconstructNightly.name,
          telemetry: {
            ...attempt,
            status:
              attempt === output.telemetry && !validation.isValid
                ? 'VALIDATION_WARNING'
                : attempt.status,
          },
        });
      }

      const reportMd = formatReconstructionReport(
        mod.chunkName,
        output.parsed?.summary ?? '',
        output.parsed?.preservedNotes ?? [],
        validation
      );

      await repo.saveNightlyReconstruction(
        mod.id,
        reconstructedTs,
        reportMd,
        validation,
        validation.isValid ? 'COMPLETED' : 'NEEDS_REVIEW'
      );

      await writeCandidateFiles(env, mod, reconstructedTs, reportMd);
      console.log(
        `[Worker:nightly] ${mod.chunkName} -> valid=${validation.isValid} retryCtx=${output.retriedWithExtendedCtx} (${output.telemetry.durationMs}ms)`
      );
    }
  );
}

async function main(): Promise<void> {
  const env = loadEnv();
  const mode = parseWorkerMode(process.argv.slice(2));
  const lockName = lockForMode(mode);
  const ownerId = `${os.hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;

  const repo = new PostgresRepoV2(env.pg);
  const queue = new RabbitMQTopology(env.rabbitmq);
  const validator = new CodeValidatorService();
  const ollama = new OllamaClient({
    baseUrl: env.ollama.baseUrl,
    numThread: env.ollama.numThread,
    timeoutMs: env.ollama.timeoutMs,
    defaultNumCtx: env.pipeline.defaultNumCtx,
    nightlyExtendedCtx: env.pipeline.nightlyExtendedCtx,
    nightlyExtendedPredict: env.pipeline.nightlyExtendedPredict,
    models: env.ollama.models,
  });

  const lock = await repo.acquireLock(lockName, ownerId, mode, env.pipeline.lockTtlSeconds);
  if (!lock) {
    console.error(
      `[Worker:${mode}] Candado '${lockName}' ocupado por otro proceso. Abortando para proteger VRAM/RAM.`
    );
    await repo.close();
    process.exit(2);
  }

  console.log(
    `[Worker:${mode}] Candado '${lockName}' adquirido por ${ownerId} (TTL=${env.pipeline.lockTtlSeconds}s).`
  );

  const renewIntervalMs = Math.max(10_000, Math.floor((env.pipeline.lockTtlSeconds * 1000) / 3));
  const renewTimer = setInterval(() => {
    repo.renewLock(lockName, ownerId, env.pipeline.lockTtlSeconds).catch((err) => {
      console.error(`[Worker:${mode}] Error renovando candado '${lockName}':`, err);
    });
  }, renewIntervalMs);
  renewTimer.unref();

  let stopping = false;
  let resolveShutdown: (() => void) | null = null;
  const shutdownPromise = new Promise<void>((resolve) => {
    resolveShutdown = resolve;
  });

  const handleShutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    console.log(`\n[Worker:${mode}] Senal ${signal} recibida; cerrando de forma segura...`);
    resolveShutdown?.();
  };

  process.on('SIGINT', () => {
    void handleShutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void handleShutdown('SIGTERM');
  });

  try {
    await queue.connect();

    if (mode === 'embed') {
      await runEmbedMode(env, ollama, repo, queue, () => stopping);
    } else if (mode === 'triage') {
      await runTriageMode(ollama, repo, queue, validator);
      await shutdownPromise;
      await ollama.unloadModel('triage').catch(() => undefined);
    } else if (mode === 'day') {
      await runDayMode(env, ollama, repo, queue, validator);
      await shutdownPromise;
    } else if (mode === 'vision') {
      await runVisionMode(ollama, repo, queue, validator);
      await shutdownPromise;
    } else if (mode === 'nightly') {
      await runNightlyMode(env, ollama, repo, queue, validator);
      await shutdownPromise;
    }
  } finally {
    clearInterval(renewTimer);
    await queue.close().catch(() => undefined);
    await repo.releaseLock(lockName, ownerId).catch(() => undefined);
    await repo.close().catch(() => undefined);
    console.log(`[Worker:${mode}] Candado '${lockName}' liberado. Proceso finalizado.`);
  }
}

main().catch((err) => {
  console.error('[Worker] Error fatal:', err);
  process.exit(1);
});
