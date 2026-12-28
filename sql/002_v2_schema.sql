-- decompiler-factory v2.0.0
-- Esquema DDL oficial para PostgreSQL 17 + pgvector 0.8.7
-- IMPORTANTE: NO modifica ni elimina la tabla legacy `code_modules`.
-- Ejecutar manualmente en el servidor Ubuntu tras revision.

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS vector;

-- 1. Modulos de codigo AST + metadatos deterministas + embeddings vector(1024)
CREATE TABLE IF NOT EXISTS code_modules_v2 (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_name        TEXT NOT NULL,
  layer               TEXT NOT NULL CHECK (layer IN ('backend_nextjs', 'frontend_react', 'shared')),
  file_path           TEXT NOT NULL,
  chunk_name          TEXT NOT NULL,
  parent_chunk_name   TEXT,
  part_index          INTEGER CHECK (part_index IS NULL OR part_index >= 1),
  part_total          INTEGER CHECK (part_total IS NULL OR part_total >= 1),
  content_sha256      TEXT NOT NULL,
  raw_ast_code        TEXT NOT NULL,

  -- Extraccion determinista Babel previa a Ollama
  ast_imports         JSONB NOT NULL DEFAULT '[]'::jsonb,
  ast_exports         JSONB NOT NULL DEFAULT '[]'::jsonb,
  ast_routes          JSONB NOT NULL DEFAULT '[]'::jsonb,
  ast_http_methods    JSONB NOT NULL DEFAULT '[]'::jsonb,
  ast_react_meta      JSONB NOT NULL DEFAULT '{}'::jsonb,
  ast_sql_artifacts   JSONB NOT NULL DEFAULT '{}'::jsonb,
  ast_literals        JSONB NOT NULL DEFAULT '{}'::jsonb,
  ast_metadata        JSONB NOT NULL DEFAULT '{}'::jsonb,

  -- Vector semantico qwen3-embedding:0.6b (/api/embed, 1024 dims)
  embedding           vector(1024),

  -- Resultados progresivos por cola
  triage_result       JSONB,
  fast_extraction     JSONB,
  documentation_json  JSONB,
  documentation_md    TEXT,
  reconstructed_ts    TEXT,
  validation_report   JSONB,

  status              TEXT NOT NULL CHECK (
    status IN (
      'AST_EXTRACTED',
      'SKIPPED_RUNTIME',
      'INDEXED',
      'TRIAGED',
      'EXTRACT_FAST_DONE',
      'DOCS_DONE',
      'COMPLETED',
      'NEEDS_REVIEW',
      'FAILED'
    )
  ),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT uq_code_modules_v2_identity UNIQUE (project_name, file_path, chunk_name)
);

CREATE INDEX IF NOT EXISTS idx_code_modules_v2_status
  ON code_modules_v2 (project_name, status);

CREATE INDEX IF NOT EXISTS idx_code_modules_v2_assembly
  ON code_modules_v2 (project_name, file_path, parent_chunk_name, part_index);

CREATE INDEX IF NOT EXISTS idx_code_modules_v2_sha256
  ON code_modules_v2 (project_name, content_sha256);

-- Indice HNSW para busqueda RAG por similitud coseno (pgvector 0.8.7)
CREATE INDEX IF NOT EXISTS idx_code_modules_v2_embedding_hnsw
  ON code_modules_v2 USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

-- 2. Artefactos visuales / capturas UI en espera de q.vision.ocr (qwen3.5:2b-q4_K_M)
CREATE TABLE IF NOT EXISTS visual_artifacts_v2 (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_name        TEXT NOT NULL,
  image_path          TEXT NOT NULL,
  image_sha256        TEXT NOT NULL,
  route_hint          TEXT,
  ocr_result          JSONB,
  description_md      TEXT,
  linked_module_id    UUID REFERENCES code_modules_v2(id) ON DELETE SET NULL,
  status              TEXT NOT NULL DEFAULT 'PENDING' CHECK (
    status IN ('PENDING', 'COMPLETED', 'NEEDS_REVIEW', 'FAILED')
  ),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT uq_visual_artifacts_v2_path UNIQUE (project_name, image_path)
);

CREATE INDEX IF NOT EXISTS idx_visual_artifacts_v2_status
  ON visual_artifacts_v2 (project_name, status);

-- 3. Telemetria obligatoria de cada ejecucion Ollama 0.40.26
CREATE TABLE IF NOT EXISTS llm_executions_v2 (
  id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_name              TEXT NOT NULL,
  module_id                 UUID REFERENCES code_modules_v2(id) ON DELETE SET NULL,
  visual_artifact_id        UUID REFERENCES visual_artifacts_v2(id) ON DELETE SET NULL,
  queue_name                TEXT NOT NULL,
  model_name                TEXT NOT NULL,
  endpoint                  TEXT NOT NULL,
  task_type                 TEXT NOT NULL,
  is_retry                  BOOLEAN NOT NULL DEFAULT FALSE,
  done_reason               TEXT,
  prompt_eval_count         INTEGER,
  prompt_eval_cached_count  INTEGER,
  eval_count                INTEGER,
  duration_ms               INTEGER NOT NULL,
  num_ctx                   INTEGER,
  num_predict               INTEGER,
  num_gpu                   INTEGER,
  status                    TEXT NOT NULL CHECK (status IN ('OK', 'VALIDATION_WARNING', 'ERROR')),
  error_message             TEXT,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_llm_executions_v2_model_time
  ON llm_executions_v2 (model_name, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_llm_executions_v2_module
  ON llm_executions_v2 (module_id);

-- 4. Candados de exclusion mutua GPU (940M 2GB) y CPU/RAM (i7-6500U / 12GB)
CREATE TABLE IF NOT EXISTS runtime_locks_v2 (
  lock_name           TEXT PRIMARY KEY CHECK (lock_name IN ('gpu-slot', 'cpu-slot')),
  owner_id            TEXT NOT NULL,
  worker_mode         TEXT NOT NULL,
  acquired_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at          TIMESTAMPTZ NOT NULL,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
