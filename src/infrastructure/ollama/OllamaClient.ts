// src/infrastructure/ollama/OllamaClient.ts
// Cliente HTTP nativo (node:http, sin fetch/undici) para Ollama 0.40.26.

import http from 'node:http';
import {
  ARCHITECT_DOCS_SCHEMA,
  FIXED_SYSTEM_PROMPTS,
  MODEL_PROFILES,
} from '../../config/models.ts';
import type {
  ArchitectDocsResult,
  DeterministicAstFacts,
  FastExtractionResult,
  LlmExecutionTelemetry,
  NightlyReconstructionResult,
  RagContextSnippet,
  TriageResult,
  TriageRoute,
  VisionOcrResult,
} from '../../domain/types.ts';
import { estimateTokens } from '../ast/AstMetadataExtractor.ts';

export interface OllamaRawResponse {
  response?: string;
  embeddings?: number[][];
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  prompt_eval_cached_count?: number;
  eval_count?: number;
  total_duration?: number;
  error?: string;
}

export interface OllamaTransportRequest {
  url: string;
  payload: Record<string, unknown>;
  stream: boolean;
  timeoutMs: number;
}

export type OllamaTransport = (req: OllamaTransportRequest) => Promise<OllamaRawResponse>;

export interface OllamaClientConfig {
  baseUrl?: string;
  numThread?: number;
  timeoutMs?: number;
  defaultNumCtx?: number;
  nightlyExtendedCtx?: number;
  nightlyExtendedPredict?: number;
  models?: {
    embed?: string;
    triage?: string;
    fastExtract?: string;
    vision?: string;
    architect?: string;
    nightly?: string;
  };
  transport?: OllamaTransport;
}

export interface ChunkPromptInput {
  filePath: string;
  chunkName: string;
  layer: string;
  code: string;
  astFacts: DeterministicAstFacts;
  ragContext?: RagContextSnippet[];
  isIndivisible?: boolean;
  reconstructedTs?: string | null;
}

export interface EmbedBatchOutput {
  embeddings: number[][];
  telemetry: LlmExecutionTelemetry;
}

export interface RawResponseDiagnostics {
  rawResponseHead: string;
  rawResponseTail: string;
}

export interface StructuredLlmOutput<T> {
  rawText: string;
  parsed: T | null;
  parseError: string | null;
  telemetry: LlmExecutionTelemetry;
  rawResponseHead?: string;
  rawResponseTail?: string;
}

export interface RawCodeLlmOutput {
  rawText: string;
  reconstructedTs: string;
  telemetry: LlmExecutionTelemetry;
  rawResponseHead?: string;
  rawResponseTail?: string;
}

export interface NightlyReconstructionOutput extends StructuredLlmOutput<NightlyReconstructionResult> {
  reconstructedTs: string;
  attempts: LlmExecutionTelemetry[];
  retriedWithExtendedCtx: boolean;
}

const CODE_LINE_START_RE =
  /^\s*(?:import\b|export\b|const\b|let\b|var\b|function\b|async\s+function\b|class\b|interface\b|type\b|declare\b|enum\b|\/\/|\/\*|['"]use\s+(?:client|server)['"])/;

/**
 * Limpia bloques markdown ```ts ... ``` y cualquier preambulo minimo antes de la primera linea de codigo.
 */
export function stripCodeFences(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return '';

  const closedBlock = trimmed.match(
    /```(?:typescript|ts|tsx|javascript|js)?[ \t]*\r?\n([\s\S]*?)```/i
  );
  if (closedBlock?.[1] !== undefined) {
    return closedBlock[1].trim();
  }

  // Si se trunco sin cierre ```, quitar apertura markdown
  const unclosedFence = trimmed.match(
    /```(?:typescript|ts|tsx|javascript|js)?[ \t]*\r?\n([\s\S]*)$/i
  );
  const withoutOpenFence =
    unclosedFence?.[1] !== undefined
      ? unclosedFence[1].replace(/\r?\n?```[ \t]*$/, '')
      : trimmed.replace(/^```(?:typescript|ts|tsx|javascript|js)?[ \t]*\r?\n?/i, '').replace(/\r?\n?```[ \t]*$/i, '');

  const lines = withoutOpenFence.split(/\r?\n/);
  const firstCodeIdx = lines.findIndex((line) => CODE_LINE_START_RE.test(line));
  if (firstCodeIdx > 0 && firstCodeIdx <= 4) {
    return lines.slice(firstCodeIdx).join('\n').trim();
  }

  return withoutOpenFence.trim();
}

export function buildRawDiagnostics(rawText: string): RawResponseDiagnostics {
  return {
    rawResponseHead: rawText.slice(0, 300),
    rawResponseTail: rawText.length > 500 ? rawText.slice(-500) : rawText,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function nsToMs(totalDurationNs: number | undefined, fallbackMs: number): number {
  if (typeof totalDurationNs === 'number' && Number.isFinite(totalDurationNs) && totalDurationNs > 0) {
    return Math.round(totalDurationNs / 1_000_000);
  }
  return Math.max(0, Math.round(fallbackMs));
}

function formatConditionalImportHints(input: ChunkPromptInput): string {
  const hints: string[] = [];
  if (input.astFacts.astSqlArtifacts.usesMssql) {
    hints.push('Si usas `sql.*`, incluye `import sql from "mssql";`.');
  }
  if (/\bNextRequest\b/.test(input.code) || input.astFacts.astHttpMethods.length > 0) {
    hints.push('Si tipas `NextRequest`, incluye `import type { NextRequest } from "next/server";`.');
  }
  return hints.length > 0 ? `Imports condicionales requeridos:\n${hints.join('\n')}` : '';
}

function formatVerifiedAstContext(facts: DeterministicAstFacts): string {
  const lines: string[] = [];
  if (facts.astRoutes.length > 0) lines.push(`routes: ${facts.astRoutes.join(', ')}`);
  if (facts.astHttpMethods.length > 0) lines.push(`httpMethods: ${facts.astHttpMethods.join(', ')}`);
  if (facts.astExports.length > 0) lines.push(`exports: ${facts.astExports.join(', ')}`);
  if (facts.astLiterals.npmPackages.length > 0) {
    lines.push(`packages: ${facts.astLiterals.npmPackages.join(', ')}`);
  }
  if (facts.astSqlArtifacts.usesMssql) {
    lines.push(
      `sql: mssql=true verbs=[${facts.astSqlArtifacts.verbs.join(',')}] sp=[${facts.astSqlArtifacts.storedProcedures.join(',')}] tables=[${facts.astSqlArtifacts.tables.join(',')}]`
    );
  }
  if (facts.astLiterals.httpStatuses.length > 0) {
    lines.push(`httpStatuses: ${facts.astLiterals.httpStatuses.join(', ')}`);
  }
  if (facts.astReactMeta.isClientComponent || facts.astReactMeta.hasJsx || facts.astReactMeta.hooks.length > 0) {
    lines.push(
      `react: client=${facts.astReactMeta.isClientComponent} server=${facts.astReactMeta.isServerComponent} jsx=${facts.astReactMeta.hasJsx} hooks=[${facts.astReactMeta.hooks.join(',')}]`
    );
  }
  if (facts.astLiterals.envVars.length > 0) {
    lines.push(`envVars: ${facts.astLiterals.envVars.join(', ')}`);
  }
  if (facts.astLiterals.headers.length > 0) {
    lines.push(`headers: ${facts.astLiterals.headers.join(', ')}`);
  }
  lines.push(
    `flags: async=${facts.astMetadata.hasAsync} tryCatch=${facts.astMetadata.hasTryCatch}`
  );
  return lines.join('\n');
}

function formatArchitectRagSummary(snippets: RagContextSnippet[] | undefined): string {
  if (!snippets || snippets.length === 0) return '';
  return snippets
    .slice(0, 2)
    .map((s) => {
      const parts = [
        s.chunkName,
        s.astExports && s.astExports.length > 0 ? `exports=[${s.astExports.join(',')}]` : '',
        s.usesMssql !== undefined ? `usesMssql=${s.usesMssql}` : '',
        s.storedProcedures && s.storedProcedures.length > 0
          ? `storedProcedures=[${s.storedProcedures.join(',')}]`
          : '',
      ].filter(Boolean);
      return `- ${parts.join(' | ')}`;
    })
    .join('\n');
}

function tryParseJson<T>(raw: string): { parsed: T | null; parseError: string | null } {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*\n?/i, '')
    .replace(/\n?```$/i, '')
    .trim();
  if (!cleaned) {
    return { parsed: null, parseError: 'Respuesta vacia de Ollama.' };
  }
  try {
    return { parsed: JSON.parse(cleaned) as T, parseError: null };
  } catch (err) {
    return {
      parsed: null,
      parseError: err instanceof Error ? err.message : 'JSON invalido devuelto por Ollama.',
    };
  }
}

export class OllamaClient {
  private readonly baseUrl: string;
  private readonly numThread: number;
  private readonly timeoutMs: number;
  private readonly defaultNumCtx: number;
  private readonly nightlyExtendedCtx: number;
  private readonly nightlyExtendedPredict: number;
  private readonly models: {
    embed: string;
    triage: string;
    fastExtract: string;
    vision: string;
    architect: string;
    nightly: string;
  };
  private readonly transport: OllamaTransport;

  constructor(config: OllamaClientConfig = {}) {
    this.baseUrl = (config.baseUrl ?? 'http://127.0.0.1:11434').replace(/\/+$/, '');
    this.numThread = config.numThread ?? 4;
    this.timeoutMs = config.timeoutMs ?? 30 * 60 * 1000;
    this.defaultNumCtx = config.defaultNumCtx ?? 2048;
    this.nightlyExtendedCtx = config.nightlyExtendedCtx ?? 3072;
    this.nightlyExtendedPredict = config.nightlyExtendedPredict ?? 1200;
    this.models = {
      embed: config.models?.embed ?? MODEL_PROFILES.embed.modelName,
      triage: config.models?.triage ?? MODEL_PROFILES.triage.modelName,
      fastExtract: config.models?.fastExtract ?? MODEL_PROFILES.fastExtract.modelName,
      vision: config.models?.vision ?? MODEL_PROFILES.vision.modelName,
      architect: config.models?.architect ?? MODEL_PROFILES.architect.modelName,
      nightly: config.models?.nightly ?? MODEL_PROFILES.nightly.modelName,
    };
    this.transport =
      config.transport ??
      ((req) =>
        req.stream
          ? this.postStreamRequest(req.url, JSON.stringify(req.payload), req.timeoutMs)
          : this.postJsonRequest(req.url, JSON.stringify(req.payload), req.timeoutMs));
  }

  /**
   * Genera embeddings vector(1024) en lote via `/api/embed` (nunca `/api/embeddings`).
   */
  async embedBatch(texts: string[], keepAlive?: string | number): Promise<EmbedBatchOutput> {
    if (texts.length === 0) {
      return {
        embeddings: [],
        telemetry: {
          modelName: this.models.embed,
          endpoint: '/api/embed',
          taskType: 'embed',
          isRetry: false,
          doneReason: 'stop',
          promptEvalCount: 0,
          promptEvalCachedCount: 0,
          evalCount: 0,
          durationMs: 0,
          numCtx: this.defaultNumCtx,
          numPredict: null,
          numGpu: null,
          status: 'OK',
          errorMessage: null,
        },
      };
    }

    const payload: Record<string, unknown> = {
      model: this.models.embed,
      input: texts,
      truncate: true,
      keep_alive: keepAlive ?? MODEL_PROFILES.embed.keepAlive,
      options: {
        num_ctx: this.defaultNumCtx,
      },
    };

    const start = Date.now();
    const raw = await this.transport({
      url: `${this.baseUrl}/api/embed`,
      payload,
      stream: false,
      timeoutMs: this.timeoutMs,
    });
    const elapsed = Date.now() - start;

    const embeddings = raw.embeddings ?? [];
    if (embeddings.length !== texts.length) {
      throw new Error(
        `Ollama /api/embed devolvio ${embeddings.length} vectores para ${texts.length} entradas.`
      );
    }

    const expectedDims = MODEL_PROFILES.embed.embeddingDimensions ?? 1024;
    for (const vec of embeddings) {
      if (vec.length !== expectedDims) {
        throw new Error(
          `Dimension de embedding inesperada: ${vec.length} (se esperaba ${expectedDims}).`
        );
      }
    }

    const telemetry: LlmExecutionTelemetry = {
      modelName: this.models.embed,
      endpoint: '/api/embed',
      taskType: 'embed',
      isRetry: false,
      doneReason: raw.done_reason ?? 'stop',
      promptEvalCount: raw.prompt_eval_count ?? null,
      promptEvalCachedCount: raw.prompt_eval_cached_count ?? null,
      evalCount: raw.eval_count ?? null,
      durationMs: nsToMs(raw.total_duration, elapsed),
      numCtx: this.defaultNumCtx,
      numPredict: null,
      numGpu: null,
      status: 'OK',
      errorMessage: null,
    };

    return { embeddings, telemetry };
  }

  /**
   * Descarga explicitamente un modelo de VRAM/RAM usando POST /api/generate `{ model, keep_alive: 0 }` sin `prompt`.
   */
  async unloadModel(role: 'embed' | 'triage'): Promise<void> {
    const modelName = role === 'embed' ? this.models.embed : this.models.triage;
    await this.transport({
      url: `${this.baseUrl}/api/generate`,
      payload: { model: modelName, keep_alive: 0 },
      stream: false,
      timeoutMs: 30_000,
    });
  }

  /**
   * Triage en GPU 940M (`qwen3:0.6b`) con `"think": false` en la raiz del JSON.
   */
  async triageChunk(input: ChunkPromptInput): Promise<StructuredLlmOutput<TriageResult>> {
    const profile = MODEL_PROFILES.triage;
    const prompt = [
      `Archivo: ${input.filePath} | Fragmento: ${input.chunkName} | Capa: ${input.layer}`,
      'Hechos AST verificados (usa estos datos de rutas, SQL, stored procedures y paquetes como fuente confiable):',
      formatVerifiedAstContext(input.astFacts),
      'Codigo:',
      input.code,
      'Devuelve el JSON de clasificacion con un `reason` breve en espanol (nunca vacio).',
    ].join('\n\n');

    const payload: Record<string, unknown> = {
      model: this.models.triage,
      system: FIXED_SYSTEM_PROMPTS.triage,
      prompt,
      think: false, // Obligatorio en la raiz (nunca en options)
      format: 'json',
      stream: false,
      keep_alive: profile.keepAlive,
      options: {
        num_ctx: this.defaultNumCtx,
        num_predict: profile.numPredict,
        temperature: 0,
      },
    };

    return this.executeStructuredGenerate<TriageResult>({
      payload,
      stream: false,
      modelName: this.models.triage,
      taskType: 'triage',
      numCtx: this.defaultNumCtx,
      numPredict: profile.numPredict,
      numGpu: null,
      isRetry: false,
      normalize: (parsed) => {
        const route = parsed.route;
        const validRoute: TriageRoute =
          route === 'extract_fast' ||
          route === 'docs_architect' ||
          route === 'reconstruct_nightly'
            ? route
            : 'docs_architect';
        return {
          route: validRoute,
          complexity:
            parsed.complexity === 'low' ||
            parsed.complexity === 'medium' ||
            parsed.complexity === 'high'
              ? parsed.complexity
              : 'medium',
          domain: typeof parsed.domain === 'string' ? parsed.domain : 'general',
          reason: typeof parsed.reason === 'string' ? parsed.reason : '',
          needsReconstruction:
            typeof parsed.needsReconstruction === 'boolean'
              ? parsed.needsReconstruction
              : validRoute === 'reconstruct_nightly',
        };
      },
    });
  }

  /**
   * Reconstruccion rapida directa (`raw_code`, sin JSON ni RAG de codigo vecino) en CPU/RAM con `qwen2.5-coder:1.5b`.
   */
  async reconstructFastTypeScript(input: ChunkPromptInput): Promise<RawCodeLlmOutput> {
    const profile = MODEL_PROFILES.fastExtract;
    const importHints = formatConditionalImportHints(input);
    const sections = [
      `Archivo: ${input.filePath} | Fragmento: ${input.chunkName} | Capa: ${input.layer}`,
      'Hechos AST verificados (preservar todos, incluidos exports reales):',
      formatVerifiedAstContext(input.astFacts),
      ...(importHints ? [importHints] : []),
      'Codigo JS compilado a reconstruir a TypeScript (no inventar stubs ni funciones externas):',
      input.code,
    ];
    const prompt = sections.join('\n\n');

    const estimatedPromptTokens = estimateTokens(
      `${FIXED_SYSTEM_PROMPTS.fastReconstruct}\n${prompt}`
    );
    const maxPredict = profile.numPredict ?? 700;
    const dynamicPredict = clamp(this.defaultNumCtx - estimatedPromptTokens - 64, 350, maxPredict);

    const payload: Record<string, unknown> = {
      model: this.models.fastExtract,
      system: FIXED_SYSTEM_PROMPTS.fastReconstruct,
      prompt,
      stream: true,
      keep_alive: profile.keepAlive,
      options: {
        num_gpu: 0,
        num_thread: this.numThread,
        num_ctx: this.defaultNumCtx,
        num_predict: dynamicPredict,
        temperature: 0,
      },
    };

    return this.executeRawCodeGenerate({
      payload,
      stream: true,
      modelName: this.models.fastExtract,
      taskType: 'extract_fast',
      numCtx: this.defaultNumCtx,
      numPredict: dynamicPredict,
      numGpu: 0,
      isRetry: false,
    });
  }

  /**
   * Desofuscacion rapida JSON en CPU/RAM (`qwen2.5-coder:1.5b`, `num_gpu: 0`).
   * Conservado por compatibilidad; en v2.0.3 `runWorker --mode=day` usa `reconstructFastTypeScript`.
   */
  async extractFastDeobfuscation(
    input: ChunkPromptInput
  ): Promise<StructuredLlmOutput<FastExtractionResult>> {
    const profile = MODEL_PROFILES.fastExtract;
    const prompt = [
      `Archivo: ${input.filePath} | Fragmento: ${input.chunkName} | Capa: ${input.layer}`,
      'Hechos AST verificados:',
      formatVerifiedAstContext(input.astFacts),
      'Codigo:',
      input.code,
    ].join('\n\n');

    const payload: Record<string, unknown> = {
      model: this.models.fastExtract,
      system: FIXED_SYSTEM_PROMPTS.fastExtract,
      prompt,
      format: 'json',
      stream: true,
      keep_alive: profile.keepAlive,
      options: {
        num_gpu: 0,
        num_thread: this.numThread,
        num_ctx: this.defaultNumCtx,
        num_predict: profile.numPredict,
        temperature: 0,
      },
    };

    return this.executeStructuredGenerate<FastExtractionResult>({
      payload,
      stream: true,
      modelName: this.models.fastExtract,
      taskType: 'extract_fast',
      numCtx: this.defaultNumCtx,
      numPredict: profile.numPredict,
      numGpu: 0,
      isRetry: false,
    });
  }

  /**
   * Arquitecto/documentador principal en CPU/RAM (`granite4:tiny-h`, `num_gpu: 0`).
   * REGLA CRITICA: JSON Schema SOLO en `format`, NUNCA duplicado en `system` ni `prompt`.
   */
  async analyzeAndDocumentArchitect(
    input: ChunkPromptInput
  ): Promise<StructuredLlmOutput<ArchitectDocsResult>> {
    const profile = MODEL_PROFILES.architect;
    // Resumen determinista de vecinos (sin volcar codigo fuente de otros chunks)
    const ragSummary = formatArchitectRagSummary(input.ragContext);
    const sections = [
      `Archivo: ${input.filePath} | Fragmento: ${input.chunkName} | Capa: ${input.layer}`,
      'Hechos AST verificados:',
      formatVerifiedAstContext(input.astFacts),
    ];
    if (ragSummary) {
      sections.push('Vecinos relacionados (resumen AST):', ragSummary);
    }

    // Presupuesto v2.0.4: mantener prompt_eval_count <= ~1,150 tokens (margen num_predict >= 700 en num_ctx=2048).
    const maxPromptTokens = Math.min(1150, Math.max(512, this.defaultNumCtx - 700 - 64));
    const maxSupportChars = 1600;
    const basePromptPrefix = `${FIXED_SYSTEM_PROMPTS.architect}\n${sections.join('\n\n')}`;
    const reconstructedClean = input.reconstructedTs?.trim() ?? '';

    if (reconstructedClean.length > 0) {
      const cappedTs =
        reconstructedClean.length > maxSupportChars
          ? reconstructedClean.slice(0, maxSupportChars)
          : reconstructedClean;
      const bothTokens = estimateTokens(
        `${basePromptPrefix}\nCodigo origen:\n${input.code}\nTypeScript reconstruido:\n${cappedTs}`
      );
      if (bothTokens <= maxPromptTokens) {
        sections.push('Codigo origen:', input.code);
        sections.push('TypeScript reconstruido (apoyo; contrastar con hechos AST):', cappedTs);
      } else {
        const remainingChars = Math.max(
          0,
          Math.floor((maxPromptTokens - estimateTokens(basePromptPrefix)) * 3.5) - 64
        );
        const rawFits = estimateTokens(`${basePromptPrefix}\nCodigo:\n${input.code}`) <= maxPromptTokens;
        if (rawFits) {
          sections.push('Codigo:', input.code);
        } else if (remainingChars >= 200) {
          sections.push('Codigo origen (resumen de presupuesto):', input.code.slice(0, remainingChars));
        } else {
          sections.push('Codigo:', input.code.slice(0, Math.max(200, maxSupportChars)));
        }
      }
    } else {
      const rawBudgetChars = Math.max(
        200,
        Math.floor((maxPromptTokens - estimateTokens(basePromptPrefix)) * 3.5) - 64
      );
      sections.push(
        'Codigo:',
        input.code.length > rawBudgetChars ? input.code.slice(0, rawBudgetChars) : input.code
      );
    }

    sections.push('Documenta este modulo en espanol de forma ultra concisa.');
    const prompt = sections.join('\n\n');
    const estimatedPromptTokens = estimateTokens(
      `${FIXED_SYSTEM_PROMPTS.architect}\n${prompt}`
    );
    const dynamicPredict = clamp(this.defaultNumCtx - estimatedPromptTokens - 64, 700, 950);

    const payload: Record<string, unknown> = {
      model: this.models.architect,
      system: FIXED_SYSTEM_PROMPTS.architect,
      prompt,
      format: ARCHITECT_DOCS_SCHEMA,
      stream: true,
      keep_alive: profile.keepAlive,
      options: {
        num_gpu: 0,
        num_thread: this.numThread,
        num_ctx: this.defaultNumCtx,
        num_predict: dynamicPredict,
        temperature: 0,
      },
    };

    return this.executeStructuredGenerate<ArchitectDocsResult>({
      payload,
      stream: true,
      modelName: this.models.architect,
      taskType: 'docs_architect',
      numCtx: this.defaultNumCtx,
      numPredict: dynamicPredict,
      numGpu: 0,
      isRetry: false,
    });
  }

  /**
   * Reconstruccion pesada TypeScript/TSX en lotes nocturnos (`qwen2.5-coder:7b`, `num_gpu: 0`).
   * Calcula `num_predict = clamp(numCtx - estimatedPromptTokens - 64, 400, maxPredict)`.
   * Permite 1 reintento con contexto extendido solo si `done_reason === 'length'` en bloque indivisible.
   */
  async reconstructHeavyTypeScript(
    input: ChunkPromptInput
  ): Promise<NightlyReconstructionOutput> {
    const profile = MODEL_PROFILES.nightly;
    // v2.0.4: Aislamiento RAG en reconstruccion de codigo — NO inyectar raw_ast_code ni reconstructed_ts
    // de otros chunks para evitar contaminacion cruzada (ej. entry_42410::x mezclado dentro de mod_29465).
    const importHints = formatConditionalImportHints(input);
    const sections = [
      `Archivo: ${input.filePath} | Fragmento: ${input.chunkName} | Capa: ${input.layer}`,
      'Hechos AST verificados (preservar todos, incluidos exports reales):',
      formatVerifiedAstContext(input.astFacts),
      ...(importHints ? [importHints] : []),
      'Codigo JS compilado a reconstruir a TypeScript/TSX (no inventar funciones ni datos ficticios):',
      input.code,
    ];
    const prompt = sections.join('\n\n');

    const estimatedPromptTokens = estimateTokens(
      `${FIXED_SYSTEM_PROMPTS.nightly}\n${prompt}`
    );

    const runAttempt = async (
      numCtx: number,
      maxPredict: number,
      isRetry: boolean
    ): Promise<RawCodeLlmOutput> => {
      const dynamicPredict = clamp(numCtx - estimatedPromptTokens - 64, 400, maxPredict);
      // v2.0.3: Sin campo `format` (raw_code) para dedicar el 100% de eval_count a TypeScript.
      const payload: Record<string, unknown> = {
        model: this.models.nightly,
        system: FIXED_SYSTEM_PROMPTS.nightly,
        prompt,
        stream: true,
        keep_alive: profile.keepAlive,
        options: {
          num_gpu: 0,
          num_thread: this.numThread,
          num_ctx: numCtx,
          num_predict: dynamicPredict,
          temperature: 0,
        },
      };

      return this.executeRawCodeGenerate({
        payload,
        stream: true,
        modelName: this.models.nightly,
        taskType: 'reconstruct_nightly',
        numCtx,
        numPredict: dynamicPredict,
        numGpu: 0,
        isRetry,
      });
    };

    const attempts: LlmExecutionTelemetry[] = [];
    const baseMaxPredict = profile.numPredict ?? 900;
    let output = await runAttempt(this.defaultNumCtx, baseMaxPredict, false);
    attempts.push(output.telemetry);

    let retriedWithExtendedCtx = false;
    const isIndivisible = Boolean(input.isIndivisible ?? input.astFacts.astMetadata.isIndivisible);
    if (output.telemetry.doneReason === 'length' && isIndivisible) {
      retriedWithExtendedCtx = true;
      output = await runAttempt(
        this.nightlyExtendedCtx,
        this.nightlyExtendedPredict,
        true
      );
      attempts.push(output.telemetry);
    }

    return {
      rawText: output.rawText,
      reconstructedTs: output.reconstructedTs,
      parsed: {
        typescript: output.reconstructedTs,
        summary: '',
        preservedNotes: [],
      },
      parseError: null,
      telemetry: output.telemetry,
      ...(output.rawResponseHead !== undefined ? { rawResponseHead: output.rawResponseHead } : {}),
      ...(output.rawResponseTail !== undefined ? { rawResponseTail: output.rawResponseTail } : {}),
      attempts,
      retriedWithExtendedCtx,
    };
  }

  /**
   * Vision/OCR en espanol (`qwen3.5:2b-q4_K_M`, `num_gpu: 0`, `"think": false` en raiz).
   * En espera de capturas UI en `q.vision.ocr`.
   */
  async describeUiScreenshot(input: {
    imageBase64: string;
    routeHint?: string;
  }): Promise<StructuredLlmOutput<VisionOcrResult>> {
    const profile = MODEL_PROFILES.vision;
    const hintLine = input.routeHint
      ? `Ruta sugerida: ${input.routeHint}.`
      : 'Sin ruta sugerida.';
    const prompt = `${hintLine}\nDescribe unicamente los elementos, textos, botones y columnas claramente visibles en esta captura UI en espanol.`;

    const payload: Record<string, unknown> = {
      model: this.models.vision,
      system: FIXED_SYSTEM_PROMPTS.vision,
      prompt,
      images: [input.imageBase64],
      think: false, // Obligatorio en la raiz (nunca en options)
      format: 'json',
      stream: false,
      keep_alive: profile.keepAlive,
      options: {
        num_gpu: 0,
        num_thread: this.numThread,
        num_ctx: this.defaultNumCtx,
        num_predict: 250,
        temperature: 0,
      },
    };

    return this.executeStructuredGenerate<VisionOcrResult>({
      payload,
      stream: false,
      modelName: this.models.vision,
      taskType: 'vision_ocr',
      numCtx: this.defaultNumCtx,
      numPredict: 250,
      numGpu: 0,
      isRetry: false,
    });
  }

  private async executeRawCodeGenerate(params: {
    payload: Record<string, unknown>;
    stream: boolean;
    modelName: string;
    taskType: string;
    numCtx: number;
    numPredict: number | null;
    numGpu: number | null;
    isRetry: boolean;
  }): Promise<RawCodeLlmOutput> {
    const promptText = `${String(params.payload.system ?? '')}\n${String(params.payload.prompt ?? '')}`;
    const estimatedPromptTokens = estimateTokens(promptText);
    const reservedPredict = params.numPredict ?? 400;
    const safePromptLimit = Math.max(256, params.numCtx - reservedPredict);
    if (estimatedPromptTokens > safePromptLimit) {
      console.warn(
        `[Ollama] ADVERTENCIA: prompt estimado (~${estimatedPromptTokens} tokens) excede margen seguro (${safePromptLimit}) de num_ctx=${params.numCtx} para ${params.modelName}; Ollama puede truncar.`
      );
    }

    const start = Date.now();
    const raw = await this.transport({
      url: `${this.baseUrl}/api/generate`,
      payload: params.payload,
      stream: params.stream,
      timeoutMs: this.timeoutMs,
    });
    const elapsed = Date.now() - start;

    const rawText = raw.response ?? '';
    const reconstructedTs = stripCodeFences(rawText);
    const doneReason = raw.done_reason ?? null;
    const hasWarning = doneReason !== 'stop' || reconstructedTs.length === 0;
    const diagnostics = hasWarning ? buildRawDiagnostics(rawText) : undefined;

    const telemetry: LlmExecutionTelemetry = {
      modelName: params.modelName,
      endpoint: '/api/generate',
      taskType: params.taskType,
      isRetry: params.isRetry,
      doneReason,
      promptEvalCount: raw.prompt_eval_count ?? null,
      promptEvalCachedCount: raw.prompt_eval_cached_count ?? null,
      evalCount: raw.eval_count ?? null,
      durationMs: nsToMs(raw.total_duration, elapsed),
      numCtx: params.numCtx,
      numPredict: params.numPredict,
      numGpu: params.numGpu,
      status: hasWarning ? 'VALIDATION_WARNING' : 'OK',
      errorMessage: reconstructedTs.length === 0 ? 'Codigo TypeScript vacio devuelto por Ollama.' : null,
    };

    return {
      rawText,
      reconstructedTs,
      telemetry,
      ...(diagnostics
        ? {
            rawResponseHead: diagnostics.rawResponseHead,
            rawResponseTail: diagnostics.rawResponseTail,
          }
        : {}),
    };
  }

  private async executeStructuredGenerate<T>(params: {
    payload: Record<string, unknown>;
    stream: boolean;
    modelName: string;
    taskType: string;
    numCtx: number;
    numPredict: number | null;
    numGpu: number | null;
    isRetry: boolean;
    normalize?: (parsed: Partial<T>) => T;
  }): Promise<StructuredLlmOutput<T>> {
    const promptText = `${String(params.payload.system ?? '')}\n${String(params.payload.prompt ?? '')}`;
    const estimatedPromptTokens = estimateTokens(promptText);
    const reservedPredict = params.numPredict ?? 300;
    const safePromptLimit = Math.max(256, params.numCtx - reservedPredict);
    if (estimatedPromptTokens > safePromptLimit) {
      console.warn(
        `[Ollama] ADVERTENCIA: prompt estimado (~${estimatedPromptTokens} tokens) excede margen seguro (${safePromptLimit}) de num_ctx=${params.numCtx} para ${params.modelName}; Ollama puede truncar.`
      );
    }

    const start = Date.now();
    const raw = await this.transport({
      url: `${this.baseUrl}/api/generate`,
      payload: params.payload,
      stream: params.stream,
      timeoutMs: this.timeoutMs,
    });
    const elapsed = Date.now() - start;

    const rawText = raw.response ?? '';
    const jsonResult = tryParseJson<T>(rawText);
    const parsed =
      jsonResult.parsed !== null && params.normalize
        ? params.normalize(jsonResult.parsed as Partial<T>)
        : jsonResult.parsed;

    const doneReason = raw.done_reason ?? null;
    const hasWarning = jsonResult.parseError !== null || doneReason !== 'stop';
    const diagnostics = hasWarning ? buildRawDiagnostics(rawText) : undefined;

    const telemetry: LlmExecutionTelemetry = {
      modelName: params.modelName,
      endpoint: '/api/generate',
      taskType: params.taskType,
      isRetry: params.isRetry,
      doneReason,
      promptEvalCount: raw.prompt_eval_count ?? null,
      promptEvalCachedCount: raw.prompt_eval_cached_count ?? null,
      evalCount: raw.eval_count ?? null,
      durationMs: nsToMs(raw.total_duration, elapsed),
      numCtx: params.numCtx,
      numPredict: params.numPredict,
      numGpu: params.numGpu,
      status: hasWarning ? 'VALIDATION_WARNING' : 'OK',
      errorMessage: jsonResult.parseError,
    };

    return {
      rawText,
      parsed,
      parseError: jsonResult.parseError,
      telemetry,
      ...(diagnostics
        ? {
            rawResponseHead: diagnostics.rawResponseHead,
            rawResponseTail: diagnostics.rawResponseTail,
          }
        : {}),
    };
  }

  /**
   * Peticion HTTP JSON sin streaming usando `node:http` (timeout configurable, default 30 min).
   */
  postJsonRequest(
    endpointUrl: string,
    bodyPayload: string,
    timeoutMs: number = this.timeoutMs
  ): Promise<OllamaRawResponse> {
    return new Promise((resolve, reject) => {
      const url = new URL(endpointUrl);
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port || 11434,
          path: `${url.pathname}${url.search}`,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(bodyPayload),
          },
          timeout: timeoutMs,
        },
        (res) => {
          let data = '';
          res.setEncoding('utf-8');
          res.on('data', (chunk: string) => {
            data += chunk;
          });
          res.on('end', () => {
            if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
              reject(new Error(`Error HTTP ${res.statusCode ?? 'desconocido'} en Ollama: ${data}`));
              return;
            }
            try {
              const parsed = JSON.parse(data) as OllamaRawResponse;
              if (parsed.error) {
                reject(new Error(`Error de Ollama: ${parsed.error}`));
                return;
              }
              resolve(parsed);
            } catch (err) {
              reject(err);
            }
          });
          res.on('error', reject);
        }
      );

      req.on('timeout', () => {
        req.destroy(new Error(`Timeout de ${timeoutMs}ms excedido esperando a Ollama`));
      });
      req.on('error', reject);
      req.write(bodyPayload);
      req.end();
    });
  }

  /**
   * Peticion HTTP NDJSON en streaming usando `node:http` (captura telemetria final real).
   */
  postStreamRequest(
    endpointUrl: string,
    bodyPayload: string,
    timeoutMs: number = this.timeoutMs
  ): Promise<OllamaRawResponse> {
    return new Promise((resolve, reject) => {
      const url = new URL(endpointUrl);
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port || 11434,
          path: `${url.pathname}${url.search}`,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(bodyPayload),
          },
          timeout: timeoutMs,
        },
        (res) => {
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            let errData = '';
            res.on('data', (c: Buffer) => {
              errData += c.toString('utf-8');
            });
            res.on('end', () => {
              reject(
                new Error(`Error HTTP ${res.statusCode ?? 'desconocido'} en Ollama stream: ${errData}`)
              );
            });
            return;
          }

          let fullResponse = '';
          let buffer = '';
          let finalMeta: OllamaRawResponse = {};
          let streamError: string | null = null;

          res.setEncoding('utf-8');
          res.on('data', (chunk: string) => {
            buffer += chunk;
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';

            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              try {
                const parsed = JSON.parse(trimmed) as OllamaRawResponse;
                if (parsed.error) {
                  streamError = parsed.error;
                }
                if (typeof parsed.response === 'string') {
                  fullResponse += parsed.response;
                }
                if (parsed.done) {
                  finalMeta = parsed;
                }
              } catch {
                // Ignorar lineas fragmentadas hasta que llegue el salto de linea completo
              }
            }
          });

          res.on('end', () => {
            if (buffer.trim()) {
              try {
                const parsed = JSON.parse(buffer.trim()) as OllamaRawResponse;
                if (parsed.error) streamError = parsed.error;
                if (typeof parsed.response === 'string') fullResponse += parsed.response;
                if (parsed.done) finalMeta = parsed;
              } catch {
                // Residual no JSON ignorado
              }
            }

            if (streamError) {
              reject(new Error(`Error en stream de Ollama: ${streamError}`));
              return;
            }

            resolve({
              ...finalMeta,
              response: fullResponse,
            });
          });

          res.on('error', reject);
        }
      );

      req.on('timeout', () => {
        req.destroy(new Error(`Timeout de ${timeoutMs}ms excedido en stream de Ollama`));
      });
      req.on('error', reject);
      req.write(bodyPayload);
      req.end();
    });
  }
}
