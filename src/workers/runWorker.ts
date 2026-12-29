// src/workers/runWorker.ts
// Unico lanzador parametrizado v2.0.4: --mode=embed|triage|day|vision|nightly [--exit-when-empty]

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
import { OllamaClient, buildRawDiagnostics } from '../infrastructure/ollama/OllamaClient.ts';
import { PostgresRepoV2 } from '../infrastructure/database/PostgresRepoV2.ts';
import { RabbitMQTopology, type QueueName } from '../infrastructure/queue/RabbitMQTopology.ts';
import { CodeValidatorService } from '../infrastructure/validation/CodeValidatorService.ts';

const VALID_MODES = new Set<WorkerMode>(['embed', 'triage', 'day', 'vision', 'nightly']);
const CRITICAL_PACKAGES = new Set(['stripe', 'plaid', 'square', 'next-auth', 'zod', 'jose']);
const EXIT_EMPTY_GRACE_MS = 3000;
export const SHORT_SP_MAX_CHARS = 550;
export const SHORT_SP_MAX_TOKENS = 160;

function parseWorkerMode(args: string[]): WorkerMode {
  const flag = args.find((a) => a.startsWith('--mode='));
  const raw = flag ? flag.slice('--mode='.length) : '';
  if (!VALID_MODES.has(raw as WorkerMode)) {
    throw new Error(
      `Modo invalido "${raw}". Uso: npm run worker -- --mode=embed|triage|day|vision|nightly [--exit-when-empty]`
    );
  }
  return raw as WorkerMode;
}

function lockForMode(mode: WorkerMode): LockName {
  return mode === 'embed' || mode === 'triage' ? 'gpu-slot' : 'cpu-slot';
}

function queuesForMode(mode: WorkerMode): QueueName[] {
  switch (mode) {
    case 'embed':
      return [RABBITMQ_TOPOLOGY.queues.embed.name];
    case 'triage':
      return [RABBITMQ_TOPOLOGY.queues.triage.name];
    case 'day':
      return [
        RABBITMQ_TOPOLOGY.queues.extractFast.name,
        RABBITMQ_TOPOLOGY.queues.docsArchitect.name,
      ];
    case 'vision':
      return [RABBITMQ_TOPOLOGY.queues.visionOcr.name];
    case 'nightly':
      return [RABBITMQ_TOPOLOGY.queues.reconstructNightly.name];
  }
}

function hasMinifiedCodeSignals(code: string): boolean {
  return (
    /\(\s*0\s*,/.test(code) ||
    /[(,]\s*[a-z]\s*:\s*any\b/.test(code) ||
    /\(\s*[a-z]\s*,\s*[a-z](?:\s*,\s*[a-z])?\s*\)\s*=>/.test(code)
  );
}

export type DeterministicTriageDecision =
  | { skip: true; reason: string }
  | { skip: false; triageResult: TriageResult };

/**
 * Evalua primero las reglas deterministas del AST (v2.0.3 AST-first).
 * Si retorna una decision, el worker NO llama a `qwen3:0.6b`.
 * Si retorna `null`, el chunk es ambiguo y se consulta a `qwen3:0.6b`.
 */
export function evaluateAstOverride(
  module: Pick<
    CodeModuleRecordV2,
    | 'rawAstCode'
    | 'astRoutes'
    | 'astHttpMethods'
    | 'astSqlArtifacts'
    | 'astLiterals'
    | 'astMetadata'
  >
): DeterministicTriageDecision | null {
  if (module.astMetadata.isRuntimeBoilerplate) {
    return {
      skip: true,
      reason: 'Marcado como boilerplate de runtime Next.js (SKIPPED_RUNTIME).',
    };
  }

  const pkgs = new Set(module.astLiterals.npmPackages);
  const hasSql =
    module.astSqlArtifacts.usesMssql || module.astSqlArtifacts.storedProcedures.length > 0;
  const hasHttpMethods = module.astHttpMethods.length > 0;
  const hasCriticalPackage = [...CRITICAL_PACKAGES].some((pkg) => pkgs.has(pkg));
  const hasMinifiedSignals = hasMinifiedCodeSignals(module.rawAstCode);

  const reasons: string[] = [];
  if (hasSql) reasons.push('SQL/mssql/usp_* detectado');
  if (hasHttpMethods) reasons.push(`metodos HTTP [${module.astHttpMethods.join(',')}]`);
  if (hasCriticalPackage) {
    const matched = [...CRITICAL_PACKAGES].filter((p) => pkgs.has(p));
    reasons.push(`paquetes criticos [${matched.join(',')}]`);
  }
  if (hasMinifiedSignals) reasons.push('codigo minificado detectado');

  if (reasons.length === 0) {
    return null;
  }

  const isShortSpWrapper =
    hasSql &&
    module.astSqlArtifacts.storedProcedures.length <= 1 &&
    !module.astMetadata.hasTryCatch &&
    module.astHttpMethods.length < 2 &&
    module.rawAstCode.trim().length <= SHORT_SP_MAX_CHARS &&
    module.astMetadata.tokenEstimate <= SHORT_SP_MAX_TOKENS;

  const isComplex =
    !isShortSpWrapper &&
    (module.astMetadata.tokenEstimate >= 350 ||
      (hasSql && module.astMetadata.hasTryCatch) ||
      (hasSql && module.astSqlArtifacts.storedProcedures.length >= 2) ||
      (hasSql && module.rawAstCode.trim().length > SHORT_SP_MAX_CHARS) ||
      module.astHttpMethods.length >= 2);
  const route: TriageRoute = isComplex ? 'reconstruct_nightly' : 'extract_fast';
  const domain = hasSql
    ? 'database-sql'
    : hasCriticalPackage
      ? 'security-or-payments'
      : 'api-route';

  return {
    skip: false,
    triageResult: {
      route,
      complexity: isComplex ? 'high' : isShortSpWrapper ? 'low' : 'medium',
      domain,
      reason: isShortSpWrapper
        ? `Override AST wrapper SP corto (${module.rawAstCode.trim().length} chars <= ${SHORT_SP_MAX_CHARS}, sin try/catch) -> extract_fast`
        : `Override AST (${reasons.join('; ')})`,
      needsReconstruction: true,
      routingSource: 'ast_override',
    },
  };
}

/**
 * Enrutamiento hibrido determinista que protege contra decisiones ambiguas de `qwen3:0.6b`.
 */
export function resolveDeterministicRoute(
  module: Pick<
    CodeModuleRecordV2,
    | 'rawAstCode'
    | 'astRoutes'
    | 'astHttpMethods'
    | 'astSqlArtifacts'
    | 'astLiterals'
    | 'astMetadata'
  >,
  llmTriage?: TriageResult | null
): DeterministicTriageDecision {
  const override = evaluateAstOverride(module);
  if (override !== null) {
    return override;
  }

  if (llmTriage) {
    return {
      skip: false,
      triageResult: {
        ...llmTriage,
        reason: llmTriage.reason.trim() || `Clasificado por qwen3:0.6b -> ${llmTriage.route}`,
        routingSource: 'llm_triage',
      },
    };
  }

  const fallbackRoute: TriageRoute =
    module.rawAstCode.length <= 700 && !module.astMetadata.hasTryCatch
      ? 'extract_fast'
      : 'docs_architect';

  return {
    skip: false,
    triageResult: {
      route: fallbackRoute,
      complexity: fallbackRoute === 'extract_fast' ? 'low' : 'medium',
      domain: 'fallback-ast',
      reason: 'Clasificacion de respaldo por tamano/estructura AST.',
      needsReconstruction: false,
      routingSource: 'ast_override',
    },
  };
}

function mergeValidationReports(
  priorCodeReport: ValidationReportV2 | null,
  docsReport: ValidationReportV2
): ValidationReportV2 {
  if (!priorCodeReport) {
    return docsReport;
  }
  const dedupe = (items: string[]): string[] => [...new Set(items)];
  const syntaxErrors = dedupe([...priorCodeReport.syntaxErrors, ...docsReport.syntaxErrors]);
  const missingArtifacts = dedupe([
    ...priorCodeReport.missingArtifacts,
    ...docsReport.missingArtifacts,
  ]);
  const minifiedTraces = dedupe([
    ...priorCodeReport.minifiedTraces,
    ...docsReport.minifiedTraces,
  ]);
  const llmErrors = dedupe([...priorCodeReport.llmErrors, ...docsReport.llmErrors]);
  const repeatedArrayPaths = dedupe([
    ...priorCodeReport.repeatedArrayPaths,
    ...docsReport.repeatedArrayPaths,
  ]);
  const warnings = dedupe([...priorCodeReport.warnings, ...docsReport.warnings]);
  const rawResponseHead = docsReport.rawResponseHead ?? priorCodeReport.rawResponseHead;
  const rawResponseTail = docsReport.rawResponseTail ?? priorCodeReport.rawResponseTail;

  return {
    isValid:
      syntaxErrors.length === 0 &&
      missingArtifacts.length === 0 &&
      llmErrors.length === 0 &&
      repeatedArrayPaths.length === 0,
    syntaxErrors,
    missingArtifacts,
    minifiedTraces,
    llmErrors,
    repeatedArrayPaths,
    warnings,
    ...(rawResponseHead !== undefined ? { rawResponseHead } : {}),
    ...(rawResponseTail !== undefined ? { rawResponseTail } : {}),
  };
}

function createOkValidationReport(): ValidationReportV2 {
  return {
    isValid: true,
    syntaxErrors: [],
    missingArtifacts: [],
    minifiedTraces: [],
    llmErrors: [],
    repeatedArrayPaths: [],
    warnings: [],
  };
}

/**
 * Regla determinista AST tras `q.extract.fast` para decidir si escala a `q.docs.architect`.
 */
export function shouldSendToArchitectDocs(
  module: Pick<
    CodeModuleRecordV2,
    'astRoutes' | 'astHttpMethods' | 'astSqlArtifacts' | 'astLiterals' | 'astMetadata'
  >
): boolean {
  if (module.astSqlArtifacts.usesMssql || module.astSqlArtifacts.storedProcedures.length > 0) {
    return true;
  }
  if (module.astRoutes.length > 0 || module.astHttpMethods.length > 0) {
    return true;
  }
  const pkgs = new Set(module.astLiterals.npmPackages);
  if (pkgs.has('mssql') || [...CRITICAL_PACKAGES].some((pkg) => pkgs.has(pkg))) {
    return true;
  }
  if (
    module.astMetadata.tokenEstimate >= 250 &&
    (module.astMetadata.hasAsync || module.astMetadata.hasTryCatch)
  ) {
    return true;
  }
  return false;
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

function buildFallbackTsContent(module: CodeModuleRecordV2): string {
  return `// Fallback a raw_ast_code: reconstructed_ts invalido o trivial (${module.chunkName})\n${module.rawAstCode}\n`;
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

async function logRemainingQueueCount(queue: RabbitMQTopology, queueName: QueueName): Promise<number> {
  try {
    const stats = await queue.getQueueStats(queueName);
    console.log(`[Queue] Restantes en ${queueName}: ready=${stats.messageCount}`);
    return stats.messageCount;
  } catch {
    return -1;
  }
}

async function waitUntilQueuesEmpty(
  queue: RabbitMQTopology,
  queueNames: QueueName[],
  getInFlight: () => number,
  shouldStop: () => boolean
): Promise<void> {
  let emptySince: number | null = null;

  while (!shouldStop()) {
    if (getInFlight() > 0) {
      emptySince = null;
      await sleep(500);
      continue;
    }

    let totalReady = 0;
    for (const q of queueNames) {
      const stats = await queue.getQueueStats(q);
      totalReady += stats.messageCount;
    }

    if (totalReady === 0 && getInFlight() === 0) {
      if (emptySince === null) {
        emptySince = Date.now();
      } else if (Date.now() - emptySince >= EXIT_EMPTY_GRACE_MS) {
        console.log(
          `[Worker] Colas vacias (${queueNames.join(', ')}) tras ${EXIT_EMPTY_GRACE_MS}ms de gracia; saliendo limpiamente.`
        );
        return;
      }
    } else {
      emptySince = null;
    }

    await sleep(500);
  }
}

async function runEmbedMode(
  env: AppEnvConfig,
  ollama: OllamaClient,
  repo: PostgresRepoV2,
  queue: RabbitMQTopology,
  shouldStop: () => boolean,
  exitWhenEmpty: boolean
): Promise<void> {
  const batchSize = env.pipeline.embedBatchSize;
  const idleUnloadMs = 60_000;
  let lastWorkAt = Date.now();
  let modelLoaded = false;
  let emptySince: number | null = null;

  console.log(
    `[Worker:embed] Escuchando '${RABBITMQ_TOPOLOGY.queues.embed.name}' (lotes=${batchSize}, keep_alive=${env.pipeline.embedKeepAlive}, exitWhenEmpty=${exitWhenEmpty})...`
  );

  while (!shouldStop()) {
    const batch = await queue.getBatch<EmbedTaskMessage>(
      RABBITMQ_TOPOLOGY.queues.embed.name,
      batchSize
    );

    if (batch.length === 0) {
      if (exitWhenEmpty) {
        const stats = await queue.getQueueStats(RABBITMQ_TOPOLOGY.queues.embed.name);
        if (stats.messageCount === 0) {
          if (emptySince === null) {
            emptySince = Date.now();
          } else if (Date.now() - emptySince >= EXIT_EMPTY_GRACE_MS) {
            console.log('[Worker:embed] Cola vacia tras ventana de gracia; saliendo limpiamente.');
            break;
          }
          await sleep(500);
          continue;
        }
        emptySince = null;
      }

      if (modelLoaded && Date.now() - lastWorkAt > idleUnloadMs) {
        console.log('[Worker:embed] Cola inactiva; liberando VRAM 940M (keep_alive=0).');
        await ollama.unloadModel('embed');
        modelLoaded = false;
      }
      await sleep(2000);
      continue;
    }

    emptySince = null;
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
      await logRemainingQueueCount(queue, RABBITMQ_TOPOLOGY.queues.embed.name);
    } catch (err) {
      console.error('[Worker:embed] Error en lote /api/embed:', err);
      for (const entry of loadedItems) {
        await queue.failMessage(RABBITMQ_TOPOLOGY.queues.embed.name, entry.item.msg, err);
      }
    }
  }

  if (modelLoaded) {
    console.log('[Worker:embed] Liberando VRAM 940M (keep_alive=0).');
    await ollama.unloadModel('embed').catch(() => undefined);
  }
}

async function publishTriageRoute(
  queue: Pick<RabbitMQTopology, 'publish'>,
  mod: CodeModuleRecordV2,
  triageResult: TriageResult
): Promise<void> {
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
}

/**
 * Procesa un mensaje de triage aplicando AST-first (v2.0.3):
 * solo invoca `qwen3:0.6b` cuando `evaluateAstOverride` retorna `null`.
 */
export async function processTriageMessage(
  payload: TriageTaskMessage,
  deps: {
    ollama: Pick<OllamaClient, 'triageChunk'>;
    repo: Pick<
      PostgresRepoV2,
      'getModuleById' | 'updateStatus' | 'recordLlmExecution' | 'saveTriageResult'
    >;
    queue: Pick<RabbitMQTopology, 'publish'>;
    validator: CodeValidatorService;
  }
): Promise<{ usedLlm: boolean; skipped: boolean; route?: TriageRoute }> {
  const mod = await deps.repo.getModuleById(payload.moduleId);
  if (!mod || mod.status === 'SKIPPED_RUNTIME') {
    return { usedLlm: false, skipped: true };
  }

  const override = evaluateAstOverride(mod);
  if (override !== null) {
    if (override.skip) {
      await deps.repo.updateStatus(mod.id, 'SKIPPED_RUNTIME');
      console.log(`[Worker:triage] ${mod.chunkName} -> SKIPPED_RUNTIME (ast_override sin LLM)`);
      return { usedLlm: false, skipped: true };
    }

    const triageResult = override.triageResult;
    await deps.repo.saveTriageResult(mod.id, triageResult, createOkValidationReport());
    await publishTriageRoute(deps.queue, mod, triageResult);
    console.log(
      `[Worker:triage] ${mod.chunkName} -> ${triageResult.route} (ast_override sin LLM)`
    );
    return { usedLlm: false, skipped: false, route: triageResult.route };
  }

  const output = await deps.ollama.triageChunk({
    filePath: mod.filePath,
    chunkName: mod.chunkName,
    layer: mod.layer,
    code: mod.rawAstCode,
    astFacts: mod,
  });

  const validation = deps.validator.validateStructuredResponse(
    output.telemetry,
    output.parsed,
    {
      rawResponseHead: output.rawResponseHead,
      rawResponseTail: output.rawResponseTail,
    }
  );

  await deps.repo.recordLlmExecution({
    projectName: mod.projectName,
    moduleId: mod.id,
    queueName: RABBITMQ_TOPOLOGY.queues.triage.name,
    telemetry: {
      ...output.telemetry,
      status: validation.isValid ? 'OK' : 'VALIDATION_WARNING',
    },
  });

  const decision = resolveDeterministicRoute(
    mod,
    output.parsed && validation.isValid ? output.parsed : null
  );
  if (decision.skip) {
    await deps.repo.updateStatus(mod.id, 'SKIPPED_RUNTIME');
    console.log(`[Worker:triage] ${mod.chunkName} -> SKIPPED_RUNTIME`);
    return { usedLlm: true, skipped: true };
  }

  const triageResult = decision.triageResult;
  await deps.repo.saveTriageResult(mod.id, triageResult, validation);
  await publishTriageRoute(deps.queue, mod, triageResult);

  console.log(
    `[Worker:triage] ${mod.chunkName} -> ${triageResult.route} (source=${triageResult.routingSource}, needsReconstruction=${triageResult.needsReconstruction}, ${output.telemetry.durationMs}ms)`
  );
  return { usedLlm: true, skipped: false, route: triageResult.route };
}

async function runTriageMode(
  ollama: OllamaClient,
  repo: PostgresRepoV2,
  queue: RabbitMQTopology,
  validator: CodeValidatorService,
  trackInFlight: (delta: number) => void
): Promise<void> {
  const queueName = RABBITMQ_TOPOLOGY.queues.triage.name;
  console.log(`[Worker:triage] Escuchando '${queueName}' (AST-first, prefetch=1)...`);

  await queue.consumeSequential<TriageTaskMessage>(queueName, async (payload) => {
    trackInFlight(1);
    try {
      await processTriageMessage(payload, { ollama, repo, queue, validator });
    } finally {
      await logRemainingQueueCount(queue, queueName);
      trackInFlight(-1);
    }
  });
}

async function runDayMode(
  env: AppEnvConfig,
  ollama: OllamaClient,
  repo: PostgresRepoV2,
  queue: RabbitMQTopology,
  validator: CodeValidatorService,
  trackInFlight: (delta: number) => void,
  options?: { skipDocs?: boolean; progress?: StageProgressReporter }
): Promise<void> {
  const runSerial = createSerialMutex();
  const extractQueue = RABBITMQ_TOPOLOGY.queues.extractFast.name;
  const docsQueue = RABBITMQ_TOPOLOGY.queues.docsArchitect.name;
  const skipDocs = Boolean(options?.skipDocs);
  console.log(
    `[Worker:day] Escuchando serialmente '${extractQueue}' (raw_code)${skipDocs ? ' (--skip-docs activo)' : ` y '${docsQueue}'`}...`
  );

  await queue.consumeSequential<ExtractFastTaskMessage>(extractQueue, async (payload) => {
    trackInFlight(1);
    try {
      await runSerial(async () => {
        const mod = await repo.getModuleById(payload.moduleId);
        if (!mod) return;

        // v2.0.3: qwen2.5-coder:1.5b reconstruye TS directo (`raw_code`) evitando duplicar resumen con granite4:tiny-h.
        const output = await ollama.reconstructFastTypeScript({
          filePath: mod.filePath,
          chunkName: mod.chunkName,
          layer: mod.layer,
          code: mod.rawAstCode,
          astFacts: mod,
        });

        const reconstructedTs = output.reconstructedTs;
        const preValidation = validator.validateReconstruction({
          rawAstCode: mod.rawAstCode,
          reconstructedTs,
          isReact: mod.layer === 'frontend_react' || mod.astReactMeta.hasJsx,
          astFacts: mod,
          telemetry: output.telemetry,
        });
        const diagnostics =
          output.rawResponseHead !== undefined || output.rawResponseTail !== undefined
            ? {
                rawResponseHead: output.rawResponseHead,
                rawResponseTail: output.rawResponseTail,
              }
            : !preValidation.isValid
              ? buildRawDiagnostics(output.rawText)
              : undefined;
        const validation: ValidationReportV2 = diagnostics
          ? {
              ...preValidation,
              ...(diagnostics.rawResponseHead !== undefined
                ? { rawResponseHead: diagnostics.rawResponseHead }
                : {}),
              ...(diagnostics.rawResponseTail !== undefined
                ? { rawResponseTail: diagnostics.rawResponseTail }
                : {}),
            }
          : preValidation;

        await repo.recordLlmExecution({
          projectName: mod.projectName,
          moduleId: mod.id,
          queueName: extractQueue,
          telemetry: {
            ...output.telemetry,
            status: validation.isValid ? 'OK' : 'VALIDATION_WARNING',
          },
        });

        await repo.saveFastReconstruction(
          mod.id,
          reconstructedTs,
          validation,
          validation.isValid ? 'EXTRACT_FAST_DONE' : 'NEEDS_REVIEW'
        );

        const isReact = mod.layer === 'frontend_react' || mod.astReactMeta.hasJsx;
        const tsPassesBabel =
          reconstructedTs.trim().length > 0 &&
          validator.checkTypeScriptSyntax(reconstructedTs, isReact).length === 0;
        // v2.0.4: emitir siempre el .ts (reconstruido valido o fallback comentado a raw_ast_code)
        await writeCandidateFiles(
          env,
          mod,
          tsPassesBabel ? reconstructedTs : buildFallbackTsContent(mod),
          null
        );

        const escalateToDocs = !skipDocs && shouldSendToArchitectDocs(mod);
        if (escalateToDocs) {
          const nextMsg: DocsArchitectTaskMessage = {
            moduleId: mod.id,
            projectName: mod.projectName,
            triageReason: 'Escalado determinista AST desde q.extract.fast',
            attempt: 0,
            enqueuedAt: new Date().toISOString(),
          };
          await queue.publish(RABBITMQ_TOPOLOGY.queues.docsArchitect.routingKey, nextMsg);
        }

        console.log(
          `[Worker:day:extract] ${mod.chunkName} -> valid=${validation.isValid}, escalateDocs=${escalateToDocs} (${output.telemetry.durationMs}ms)${options?.progress ? options.progress.tick() : ''}`
        );
      });
    } finally {
      await logRemainingQueueCount(queue, extractQueue);
      trackInFlight(-1);
    }
  });

  if (skipDocs) {
    return;
  }

  await queue.consumeSequential<DocsArchitectTaskMessage>(docsQueue, async (payload) => {
    trackInFlight(1);
    try {
      await runSerial(async () => {
        const mod = await repo.getModuleById(payload.moduleId);
        if (!mod) return;

        const isReact = mod.layer === 'frontend_react' || mod.astReactMeta.hasJsx;
        const hasSubstantiveReconstructedTs =
          Boolean(mod.reconstructedTs?.trim()) &&
          validator.checkTypeScriptSyntax(mod.reconstructedTs ?? '', isReact).length === 0;

        const ragContext = await repo.findSimilarModules(mod.id, mod.projectName, 2);
        const output = await ollama.analyzeAndDocumentArchitect({
          filePath: mod.filePath,
          chunkName: mod.chunkName,
          layer: mod.layer,
          code: mod.rawAstCode,
          astFacts: mod,
          ragContext,
          reconstructedTs: hasSubstantiveReconstructedTs ? mod.reconstructedTs : null,
        });

        const docsValidation = validator.validateStructuredResponse(
          output.telemetry,
          output.parsed,
          {
            rawResponseHead: output.rawResponseHead,
            rawResponseTail: output.rawResponseTail,
          }
        );
        const mergedValidation = mergeValidationReports(mod.validationReport, docsValidation);

        await repo.recordLlmExecution({
          projectName: mod.projectName,
          moduleId: mod.id,
          queueName: docsQueue,
          telemetry: {
            ...output.telemetry,
            status: docsValidation.isValid ? 'OK' : 'VALIDATION_WARNING',
          },
        });

        const docsMd = formatArchitectMarkdown(mod.chunkName, output.parsed, mergedValidation);
        await repo.saveArchitectDocs(
          mod.id,
          output.parsed,
          docsMd,
          mergedValidation,
          mergedValidation.isValid ? 'DOCS_DONE' : 'NEEDS_REVIEW'
        );

        await writeCandidateFiles(env, mod, null, docsMd);
        console.log(
          `[Worker:day:architect] ${mod.chunkName} -> valid=${mergedValidation.isValid} (${output.telemetry.durationMs}ms)${options?.progress ? options.progress.tick() : ''}`
        );
      });
    } finally {
      await logRemainingQueueCount(queue, docsQueue);
      trackInFlight(-1);
    }
  });
}

async function runVisionMode(
  ollama: OllamaClient,
  repo: PostgresRepoV2,
  queue: RabbitMQTopology,
  validator: CodeValidatorService,
  trackInFlight: (delta: number) => void
): Promise<void> {
  const queueName = RABBITMQ_TOPOLOGY.queues.visionOcr.name;
  console.log(
    `[Worker:vision] Escuchando '${queueName}' (qwen3.5:2b-q4_K_M en espera)...`
  );

  await queue.consumeSequential<VisionOcrTaskMessage>(queueName, async (payload) => {
    trackInFlight(1);
    try {
      const imagePath = path.resolve(process.cwd(), payload.imagePath);
      const imageBuffer = await fs.readFile(imagePath);
      const imageBase64 = imageBuffer.toString('base64');

      const input = payload.routeHint
        ? { imageBase64, routeHint: payload.routeHint }
        : { imageBase64 };
      const output = await ollama.describeUiScreenshot(input);
      const validation = validator.validateStructuredResponse(
        output.telemetry,
        output.parsed,
        {
          rawResponseHead: output.rawResponseHead,
          rawResponseTail: output.rawResponseTail,
        }
      );

      await repo.recordLlmExecution({
        projectName: payload.projectName,
        visualArtifactId: payload.artifactId,
        queueName,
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
    } finally {
      await logRemainingQueueCount(queue, queueName);
      trackInFlight(-1);
    }
  });
}

/**
 * Procesa un mensaje de `q.reconstruct.nightly` (qwen2.5-coder:7b, `raw_code`).
 * NO escribe prosa en `documentation_md`: si aplica `shouldSendToArchitectDocs`, encola a `q.docs.architect`.
 */
export async function processNightlyMessage(
  payload: ReconstructNightlyTaskMessage,
  deps: {
    env: AppEnvConfig;
    ollama: Pick<OllamaClient, 'reconstructHeavyTypeScript'>;
    repo: Pick<
      PostgresRepoV2,
      'getModuleById' | 'recordLlmExecution' | 'saveNightlyReconstruction'
    > & {
      findSimilarModules?: PostgresRepoV2['findSimilarModules'];
    };
    queue: Pick<RabbitMQTopology, 'publish'>;
    validator: CodeValidatorService;
    writeFiles?: boolean;
    skipDocs?: boolean;
  }
): Promise<{ valid: boolean; enqueuedDocs: boolean }> {
  const mod = await deps.repo.getModuleById(payload.moduleId);
  if (!mod) {
    return { valid: false, enqueuedDocs: false };
  }

  // v2.0.4: Aislamiento RAG en reconstruccion de codigo (sin codigo de otros chunks).
  const output = await deps.ollama.reconstructHeavyTypeScript({
    filePath: mod.filePath,
    chunkName: mod.chunkName,
    layer: mod.layer,
    code: mod.rawAstCode,
    astFacts: mod,
    isIndivisible: mod.astMetadata.isIndivisible,
  });

  const reconstructedTs = output.reconstructedTs;
  const preValidation = deps.validator.validateReconstruction({
    rawAstCode: mod.rawAstCode,
    reconstructedTs,
    isReact: mod.layer === 'frontend_react' || mod.astReactMeta.hasJsx,
    astFacts: mod,
    telemetry: output.telemetry,
  });

  const diagnostics =
    output.rawResponseHead !== undefined || output.rawResponseTail !== undefined
      ? {
          rawResponseHead: output.rawResponseHead,
          rawResponseTail: output.rawResponseTail,
        }
      : !preValidation.isValid
        ? buildRawDiagnostics(output.rawText)
        : undefined;

  const validation: ValidationReportV2 = diagnostics
    ? {
        ...preValidation,
        ...(diagnostics.rawResponseHead !== undefined
          ? { rawResponseHead: diagnostics.rawResponseHead }
          : {}),
        ...(diagnostics.rawResponseTail !== undefined
          ? { rawResponseTail: diagnostics.rawResponseTail }
          : {}),
      }
    : preValidation;

  for (const attempt of output.attempts) {
    await deps.repo.recordLlmExecution({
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

  // v2.0.3: qwen2.5-coder:7b solo persiste reconstructed_ts y validation_report (nunca prosa en documentation_md).
  await deps.repo.saveNightlyReconstruction(
    mod.id,
    reconstructedTs,
    validation,
    validation.isValid ? 'COMPLETED' : 'NEEDS_REVIEW'
  );

  if (deps.writeFiles !== false) {
    const isReact = mod.layer === 'frontend_react' || mod.astReactMeta.hasJsx;
    const tsPassesBabel =
      reconstructedTs.trim().length > 0 &&
      deps.validator.checkTypeScriptSyntax(reconstructedTs, isReact).length === 0;
    await writeCandidateFiles(
      deps.env,
      mod,
      tsPassesBabel ? reconstructedTs : buildFallbackTsContent(mod),
      null
    );
  }

  let enqueuedDocs = false;
  if (!deps.skipDocs && shouldSendToArchitectDocs(mod) && !mod.documentationMd?.trim()) {
    const docsMsg: DocsArchitectTaskMessage = {
      moduleId: mod.id,
      projectName: mod.projectName,
      triageReason: validation.isValid
        ? 'Documentacion posterior a reconstruccion nightly'
        : 'Documentacion con respaldo AST tras validacion nightly fallida',
      attempt: 0,
      enqueuedAt: new Date().toISOString(),
    };
    await deps.queue.publish(RABBITMQ_TOPOLOGY.queues.docsArchitect.routingKey, docsMsg);
    enqueuedDocs = true;
  }

  console.log(
    `[Worker:nightly] ${mod.chunkName} -> valid=${validation.isValid} retryCtx=${output.retriedWithExtendedCtx} enqueuedDocs=${enqueuedDocs} (${output.telemetry.durationMs}ms)`
  );
  return { valid: validation.isValid, enqueuedDocs };
}

async function runNightlyMode(
  env: AppEnvConfig,
  ollama: OllamaClient,
  repo: PostgresRepoV2,
  queue: RabbitMQTopology,
  validator: CodeValidatorService,
  trackInFlight: (delta: number) => void,
  options?: { skipDocs?: boolean; progress?: StageProgressReporter }
): Promise<void> {
  const queueName = RABBITMQ_TOPOLOGY.queues.reconstructNightly.name;
  console.log(
    `[Worker:nightly] Escuchando '${queueName}' (qwen2.5-coder:7b raw_code${options?.skipDocs ? ', --skip-docs' : ''})...`
  );

  await queue.consumeSequential<ReconstructNightlyTaskMessage>(queueName, async (payload) => {
    trackInFlight(1);
    try {
      await processNightlyMessage(payload, {
        env,
        ollama,
        repo,
        queue,
        validator,
        skipDocs: Boolean(options?.skipDocs),
      });
      if (options?.progress) {
        console.log(`[Worker:nightly]${options.progress.tick()}`);
      }
    } finally {
      await logRemainingQueueCount(queue, queueName);
      trackInFlight(-1);
    }
  });
}

export interface StageProgressReporter {
  tick: () => string;
}

function createStageProgressReporter(totalHint: number | undefined): StageProgressReporter | undefined {
  if (!totalHint || totalHint <= 0) return undefined;
  let done = 0;
  const startedAt = Date.now();
  return {
    tick: () => {
      done += 1;
      const pct = Math.min(100, Math.round((done / totalHint) * 100));
      const elapsedSec = Math.max(1, (Date.now() - startedAt) / 1000);
      const remaining = Math.max(0, totalHint - done);
      const etaSec = Math.round((elapsedSec / done) * remaining);
      return ` [progreso: ${done}/${totalHint} | ${pct}% | ETA ~${etaSec}s]`;
    },
  };
}

export interface RunWorkerStageOptions {
  env?: AppEnvConfig;
  exitWhenEmpty?: boolean;
  skipDocs?: boolean;
  totalHint?: number;
  registerSignalHandlers?: boolean;
}

export async function runWorkerStage(
  mode: WorkerMode,
  options: RunWorkerStageOptions = {}
): Promise<void> {
  const env = options.env ?? loadEnv();
  const exitWhenEmpty = Boolean(options.exitWhenEmpty);
  const skipDocs = Boolean(options.skipDocs);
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
    await repo.close();
    throw new Error(
      `[Worker:${mode}] Candado '${lockName}' ocupado por otro proceso. Abortando para proteger VRAM/RAM.`
    );
  }

  console.log(
    `[Worker:${mode}] Candado '${lockName}' adquirido por ${ownerId} (TTL=${env.pipeline.lockTtlSeconds}s, exitWhenEmpty=${exitWhenEmpty}).`
  );

  const renewIntervalMs = Math.max(10_000, Math.floor((env.pipeline.lockTtlSeconds * 1000) / 3));
  const renewTimer = setInterval(() => {
    repo.renewLock(lockName, ownerId, env.pipeline.lockTtlSeconds).catch((err) => {
      console.error(`[Worker:${mode}] Error renovando candado '${lockName}':`, err);
    });
  }, renewIntervalMs);
  renewTimer.unref();

  let stopping = false;
  let inFlightCount = 0;
  const trackInFlight = (delta: number): void => {
    inFlightCount = Math.max(0, inFlightCount + delta);
  };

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

  const onSigInt = () => {
    void handleShutdown('SIGINT');
  };
  const onSigTerm = () => {
    void handleShutdown('SIGTERM');
  };
  if (options.registerSignalHandlers !== false) {
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);
  }

  const modeQueues =
    mode === 'day' && skipDocs
      ? [RABBITMQ_TOPOLOGY.queues.extractFast.name]
      : queuesForMode(mode);
  const progress = createStageProgressReporter(options.totalHint);

  try {
    await queue.connect();

    if (mode === 'embed') {
      await runEmbedMode(env, ollama, repo, queue, () => stopping, exitWhenEmpty);
    } else {
      if (mode === 'triage') {
        await runTriageMode(ollama, repo, queue, validator, trackInFlight);
      } else if (mode === 'day') {
        await runDayMode(env, ollama, repo, queue, validator, trackInFlight, {
          skipDocs,
          ...(progress ? { progress } : {}),
        });
      } else if (mode === 'vision') {
        await runVisionMode(ollama, repo, queue, validator, trackInFlight);
      } else if (mode === 'nightly') {
        await runNightlyMode(env, ollama, repo, queue, validator, trackInFlight, {
          skipDocs,
          ...(progress ? { progress } : {}),
        });
      }

      if (exitWhenEmpty) {
        await waitUntilQueuesEmpty(queue, modeQueues, () => inFlightCount, () => stopping);
      } else {
        await shutdownPromise;
      }

      if (mode === 'triage') {
        await ollama.unloadModel('triage').catch(() => undefined);
      }
    }
  } finally {
    if (options.registerSignalHandlers !== false) {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
    }
    clearInterval(renewTimer);
    await queue.close().catch(() => undefined);
    await repo.releaseLock(lockName, ownerId).catch(() => undefined);
    await repo.close().catch(() => undefined);
    console.log(`[Worker:${mode}] Candado '${lockName}' liberado. Proceso finalizado.`);
  }
}

async function main(): Promise<void> {
  const env = loadEnv();
  const args = process.argv.slice(2);
  const mode = parseWorkerMode(args);
  const exitWhenEmpty = args.includes('--exit-when-empty');
  const skipDocs = args.includes('--skip-docs');
  try {
    await runWorkerStage(mode, { env, exitWhenEmpty, skipDocs });
  } catch (err) {
    if (err instanceof Error && err.message.includes('ocupado por otro proceso')) {
      console.error(err.message);
      process.exit(2);
    }
    throw err;
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]).endsWith(path.join('src', 'workers', 'runWorker.ts'));

if (isDirectRun) {
  main().catch((err) => {
    console.error('[Worker] Error fatal:', err);
    process.exit(1);
  });
}
