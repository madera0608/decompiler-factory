// src/config/models.ts
// Fuente unica de verdad para el escuadron Ollama 0.40.26, topologia RabbitMQ y prompts fijos.

import type { LockName } from '../domain/types.ts';

export type ModelRole = 'embed' | 'triage' | 'fastExtract' | 'vision' | 'architect' | 'nightly';

export interface ModelProfile {
  role: ModelRole;
  modelName: string;
  endpoint: '/api/embed' | '/api/generate';
  executionDevice: 'gpu-940m' | 'cpu-ram';
  lockSlot: LockName;
  numGpu: 0 | null; // null = dejar que Ollama cargue en 940M; 0 = forzar CPU/RAM
  numThread: number | null;
  numCtx: number;
  numPredict: number | null;
  temperature: number | null;
  thinkAtRoot: false | null; // "think": false SIEMPRE en la raiz del body JSON
  format: 'json' | Record<string, unknown> | null;
  keepAlive: string | number;
  embeddingDimensions: number | null;
  benchmarkedSeconds: number;
  notes: string;
}

export const RABBITMQ_TOPOLOGY = {
  exchange: 'decompiler.exchange',
  exchangeType: 'direct' as const,
  dlx: 'decompiler.dlx',
  dlxType: 'direct' as const,
  maxRetries: 2,
  queues: {
    embed: { name: 'q.embed', routingKey: 'task.embed' },
    triage: { name: 'q.triage', routingKey: 'task.triage' },
    extractFast: { name: 'q.extract.fast', routingKey: 'task.extract.fast' },
    visionOcr: { name: 'q.vision.ocr', routingKey: 'task.vision.ocr' },
    docsArchitect: { name: 'q.docs.architect', routingKey: 'task.docs.architect' },
    reconstructNightly: { name: 'q.reconstruct.nightly', routingKey: 'task.reconstruct.nightly' },
    dlq: { name: 'q.dlq', routingKey: 'task.dead' },
  },
} as const;

export const ARCHITECT_DOCS_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'purpose',
    'businessRules',
    'inputs',
    'outputs',
    'dependencies',
    'safeEditPoints',
    'risks',
  ],
  properties: {
    purpose: { type: 'string' },
    businessRules: { type: 'array', maxItems: 8, items: { type: 'string' } },
    inputs: { type: 'array', maxItems: 6, items: { type: 'string' } },
    outputs: { type: 'array', maxItems: 6, items: { type: 'string' } },
    dependencies: { type: 'array', maxItems: 8, items: { type: 'string' } },
    safeEditPoints: { type: 'array', maxItems: 6, items: { type: 'string' } },
    risks: { type: 'array', maxItems: 6, items: { type: 'string' } },
  },
};

export const NIGHTLY_RECONSTRUCT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['typescript', 'summary', 'preservedNotes'],
  properties: {
    typescript: { type: 'string' },
    summary: { type: 'string' },
    preservedNotes: { type: 'array', items: { type: 'string' } },
  },
};

export const MODEL_PROFILES: Record<ModelRole, ModelProfile> = {
  embed: {
    role: 'embed',
    modelName: 'qwen3-embedding:0.6b',
    endpoint: '/api/embed',
    executionDevice: 'gpu-940m',
    lockSlot: 'gpu-slot',
    numGpu: null,
    numThread: null,
    numCtx: 2048,
    numPredict: null,
    temperature: null,
    thinkAtRoot: null,
    format: null,
    keepAlive: '1m',
    embeddingDimensions: 1024,
    benchmarkedSeconds: 0.14,
    notes: '954/2048 MiB VRAM; 0.140s caliente / 2.887s frio; usar keep_alive=0 al liberar para triage.',
  },
  triage: {
    role: 'triage',
    modelName: 'qwen3:0.6b',
    endpoint: '/api/generate',
    executionDevice: 'gpu-940m',
    lockSlot: 'gpu-slot',
    numGpu: null,
    numThread: null,
    numCtx: 2048,
    numPredict: 300,
    temperature: 0,
    thinkAtRoot: false,
    format: 'json',
    keepAlive: '1m',
    embeddingDimensions: null,
    benchmarkedSeconds: 18.9,
    notes: '~523 MB; apto 940M; think:false en raiz del JSON; nunca concurrente con embed.',
  },
  fastExtract: {
    role: 'fastExtract',
    modelName: 'qwen2.5-coder:1.5b',
    endpoint: '/api/generate',
    executionDevice: 'cpu-ram',
    lockSlot: 'cpu-slot',
    numGpu: 0,
    numThread: 4,
    numCtx: 2048,
    numPredict: 700,
    temperature: 0,
    thinkAtRoot: null,
    format: 'json',
    keepAlive: '2m',
    embeddingDimensions: null,
    benchmarkedSeconds: 45.24,
    notes: '~986 MB; CPU/RAM forzado num_gpu=0; desofuscacion rapida y extractos.',
  },
  vision: {
    role: 'vision',
    modelName: 'qwen3.5:2b-q4_K_M',
    endpoint: '/api/generate',
    executionDevice: 'cpu-ram',
    lockSlot: 'cpu-slot',
    numGpu: 0,
    numThread: 4,
    numCtx: 2048,
    numPredict: 250,
    temperature: 0,
    thinkAtRoot: false,
    format: 'json',
    keepAlive: '1m',
    embeddingDimensions: null,
    benchmarkedSeconds: 26.79,
    notes: '~1.9 GB; CPU/RAM num_gpu=0; extractor versatil (47.22s) y vision/OCR ES (26.79s); q.vision.ocr en espera.',
  },
  architect: {
    role: 'architect',
    modelName: 'granite4:tiny-h',
    endpoint: '/api/generate',
    executionDevice: 'cpu-ram',
    lockSlot: 'cpu-slot',
    numGpu: 0,
    numThread: 4,
    numCtx: 2048,
    numPredict: 950,
    temperature: 0,
    thinkAtRoot: null,
    format: ARCHITECT_DOCS_SCHEMA,
    keepAlive: '2m',
    embeddingDimensions: null,
    benchmarkedSeconds: 78.75,
    notes: '~4.2 GB; CPU/RAM num_gpu=0; schema SOLO en format (con maxItems); num_predict dinamico [500..950].',
  },
  nightly: {
    role: 'nightly',
    modelName: 'qwen2.5-coder:7b',
    endpoint: '/api/generate',
    executionDevice: 'cpu-ram',
    lockSlot: 'cpu-slot',
    numGpu: 0,
    numThread: 4,
    numCtx: 2048,
    numPredict: 900,
    temperature: 0,
    thinkAtRoot: null,
    format: NIGHTLY_RECONSTRUCT_SCHEMA,
    keepAlive: '2m',
    embeddingDimensions: null,
    benchmarkedSeconds: 179.75,
    notes: '~4.7 GB; CPU/RAM num_gpu=0; lotes nocturnos; nunca simultaneo con granite4:tiny-h.',
  },
};

// Prefijos inmutables (`system`) para maximizar `prompt_eval_cached_count` en Ollama 0.40.26
export const FIXED_SYSTEM_PROMPTS = {
  triage: [
    'Eres un clasificador tecnico para ingenieria inversa de una app Next.js 15 / React 19 (epay).',
    'Usa OBLIGATORIAMENTE los metadatos deterministas del AST (rutas, metodos HTTP, SQL, stored procedures usp_*, paquetes) como hechos verificados.',
    'Responde en JSON con claves: route ("extract_fast"|"docs_architect"|"reconstruct_nightly"), complexity ("low"|"medium"|"high"), domain, reason (string breve en espanol, nunca vacio), needsReconstruction (boolean).',
    'Reglas: usa reconstruct_nightly y needsReconstruction=true si hay SQL/mssql/usp_, metodos HTTP, pagos (stripe/plaid/square), auth/jose/next-auth/zod o codigo minificado denso; extract_fast para helpers cortos; docs_architect para flujos medianos sin reconstruccion urgente.',
  ].join('\n'),

  fastExtract: [
    'Eres un analizador rapido de JavaScript compilado Next.js / React (epay).',
    'Respeta estrictamente los metadatos deterministas del AST verificados.',
    'Responde en JSON con claves: summary (string corto en espanol), renamedSymbols (array de {from, to}), keyBehaviors (array de strings cortos), needsArchitectDocs (boolean).',
    'No omitas SQL, stored procedures, pasarelas ni codigos HTTP.',
  ].join('\n'),

  // REGLA CRITICA granite4:tiny-h: NO incluir el JSON Schema ni descripciones de campos en el prompt.
  architect: [
    'Eres arquitecto de software senior documentando codigo compilado de Next.js 15 / React 19 (epay).',
    'Responde en espanol ultra conciso (frases cortas, maximo 1 linea por punto), basandote solo en el codigo y los hechos AST verificados.',
    'No inventes integraciones, no repitas elementos y evita parrafos largos.',
  ].join('\n'),

  nightly: [
    'Eres ingeniero forense experto en reconstruccion TypeScript/TSX para Next.js 15 / React 19 (epay).',
    'No omitas ninguna validacion, SQL, stored procedure (usp_*), llamada a stripe/plaid/square/mssql/zod/next-auth/jose, NextResponse, codigo HTTP ni bloque try/catch.',
    'Renombra solo variables minificadas (a, b, e) evitando tipos `any` innecesarios y rastros `(0, fn)`.',
    'Responde en espanol en los campos descriptivos.',
  ].join('\n'),

  vision: [
    'Eres un inspector visual OCR de interfaces web en espanol.',
    'Regla estricta: lista UNICAMENTE textos, titulos, botones, campos y columnas claramente visibles en la imagen.',
    'NO inventes logica oculta, endpoints ni datos que no aparezcan literalmente.',
    'Responde en JSON con claves: visibleTitle, visibleTexts (array), interactiveElements (array), dataColumns (array), routeOrSectionHint.',
  ].join('\n'),
} as const;
