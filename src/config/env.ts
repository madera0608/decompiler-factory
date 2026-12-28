// src/config/env.ts

export interface AppEnvConfig {
  projectName: string;
  inputDir: string;
  outputDir: string;
  pg: {
    host: string;
    port: number;
    user: string;
    password: string;
    database: string;
    max: number;
  };
  rabbitmq: {
    url: string;
    heartbeatSec: number;
    maxRetries: number;
  };
  ollama: {
    baseUrl: string;
    numThread: number;
    timeoutMs: number;
    models: {
      embed: string;
      triage: string;
      fastExtract: string;
      vision: string;
      architect: string;
      nightly: string;
    };
  };
  pipeline: {
    maxChunkChars: number;
    embedBatchSize: number;
    embedKeepAlive: string;
    defaultNumCtx: number;
    nightlyExtendedCtx: number;
    nightlyExtendedPredict: number;
    lockTtlSeconds: number;
  };
}

function readInt(raw: string | undefined, fallback: number, name: string, min: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min) {
    throw new Error(`Variable de entorno invalida ${name}="${raw}" (debe ser entero >= ${min}).`);
  }
  return parsed;
}

function readUrl(raw: string | undefined, fallback: string, name: string): string {
  const value = raw?.trim() || fallback;
  try {
    const parsed = new URL(value);
    if (!parsed.protocol) {
      throw new Error('sin protocolo');
    }
    return value.replace(/\/+$/, '');
  } catch {
    throw new Error(`Variable de entorno invalida ${name}="${value}" (URL invalida).`);
  }
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env): AppEnvConfig {
  return {
    projectName: source.PROJECT_NAME?.trim() || 'epay',
    inputDir: source.INPUT_DIR?.trim() || 'input',
    outputDir: source.OUTPUT_DIR?.trim() || 'output',
    pg: {
      host: source.PG_HOST?.trim() || '127.0.0.1',
      port: readInt(source.PG_PORT, 5432, 'PG_PORT', 1),
      user: source.PG_USER?.trim() || 'postgres',
      password: source.PG_PASSWORD ?? '',
      database: source.PG_DATABASE?.trim() || 'decompiler_db',
      max: readInt(source.PG_POOL_MAX, 5, 'PG_POOL_MAX', 1),
    },
    rabbitmq: {
      url: readUrl(source.RABBITMQ_URL, 'amqp://guest:guest@127.0.0.1:5672', 'RABBITMQ_URL'),
      heartbeatSec: readInt(source.RABBITMQ_HEARTBEAT_SEC, 60, 'RABBITMQ_HEARTBEAT_SEC', 10),
      maxRetries: readInt(source.QUEUE_MAX_RETRIES, 2, 'QUEUE_MAX_RETRIES', 0),
    },
    ollama: {
      baseUrl: readUrl(source.OLLAMA_BASE_URL, 'http://127.0.0.1:11434', 'OLLAMA_BASE_URL'),
      numThread: readInt(source.OLLAMA_NUM_THREAD, 4, 'OLLAMA_NUM_THREAD', 1),
      timeoutMs: readInt(source.OLLAMA_TIMEOUT_MS, 30 * 60 * 1000, 'OLLAMA_TIMEOUT_MS', 1000),
      models: {
        embed: source.MODEL_EMBED?.trim() || 'qwen3-embedding:0.6b',
        triage: source.MODEL_TRIAGE?.trim() || 'qwen3:0.6b',
        fastExtract: source.MODEL_FAST_EXTRACT?.trim() || 'qwen2.5-coder:1.5b',
        vision: source.MODEL_VISION?.trim() || 'qwen3.5:2b-q4_K_M',
        architect: source.MODEL_ARCHITECT?.trim() || 'granite4:tiny-h',
        nightly: source.MODEL_NIGHTLY?.trim() || 'qwen2.5-coder:7b',
      },
    },
    pipeline: {
      maxChunkChars: readInt(source.MAX_CHUNK_CHARS, 2000, 'MAX_CHUNK_CHARS', 400),
      embedBatchSize: readInt(source.EMBED_BATCH_SIZE, 16, 'EMBED_BATCH_SIZE', 1),
      embedKeepAlive: source.EMBED_KEEP_ALIVE?.trim() || '1m',
      defaultNumCtx: readInt(source.DEFAULT_NUM_CTX, 2048, 'DEFAULT_NUM_CTX', 512),
      nightlyExtendedCtx: readInt(source.NIGHTLY_EXTENDED_CTX, 3072, 'NIGHTLY_EXTENDED_CTX', 2048),
      nightlyExtendedPredict: readInt(
        source.NIGHTLY_EXTENDED_PREDICT,
        1200,
        'NIGHTLY_EXTENDED_PREDICT',
        400
      ),
      lockTtlSeconds: readInt(source.LOCK_TTL_SECONDS, 1800, 'LOCK_TTL_SECONDS', 30),
    },
  };
}
