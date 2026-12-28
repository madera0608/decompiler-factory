# SINCRONIZACIÓN GEMINI ↔ ANTIGRAVITY — `decompiler-factory` v2.0.0

## 1. Estado de Git
- **Rama actual:** `feat/v2-benchmarked-stack`
- **Respaldo de v1 verificado:**
  - Tag `v1.0.0` → EXISTS en commit `a82f7b9` (`chore: estructura inicial de decopiler-factory`)
  - Rama `backup/v1-legacy` y `origin/backup/v1-legacy` → EXISTS en commit `a82f7b9`
- **Sin `git push` ejecutado.** `.env`, `input/` y `output/` no existían localmente; `.gitignore` sigue excluyendo `node_modules/`, `.env`, `.env.*`, `input/`, `output/`, `.vscode/` y `*.log`.
- **Resumen de `git status --short`:**
  - Modificados (`M`): `package.json`, `package-lock.json`, `tsconfig.json`, `src/infrastructure/ast/AstParserService.ts`, `src/infrastructure/ollama/OllamaClient.ts`
  - Eliminados (`D`): `src/application/IngestPipelineUseCase.ts`, `src/application/ReconstructWorkerUseCase.ts`, `src/domain/CodeModule.ts`, `src/infrastructure/database/PostgresRepo.ts`, `src/infrastructure/queue/RabbitMQAdapter.ts`, `src/infrastructure/validation/CodeValidation.ts`, `src/presentation/ingest.ts`, `src/presentation/worker.ts`
  - Nuevos (`??`): `.env.example`, `README.md`, `sql/002_v2_schema.sql`, `docs/versions/v1.0.0.md`, `docs/versions/v1.1.0.md`, `docs/versions/v2.0.0.md`, `docs/sync/LATEST_HANDOFF.md`, `src/config/env.ts`, `src/config/models.ts`, `src/domain/types.ts`, `src/infrastructure/ast/AstMetadataExtractor.ts`, `src/infrastructure/database/PostgresRepoV2.ts`, `src/infrastructure/queue/RabbitMQTopology.ts`, `src/infrastructure/validation/CodeValidatorService.ts`, `src/workers/ingest.ts`, `src/workers/runWorker.ts`, `src/workers/assemble.ts`, `tests/ast-pipeline.test.ts`, `tests/code-validator.test.ts`, `tests/ollama-client.test.ts`
- **Mensaje de commit sugerido:**
  `feat(v2): migrate decompiler-factory to v2.0.0 Next.js/React pipeline with Ollama 0.40.26, pgvector 0.8.7, 7-queue RabbitMQ and immutable version docs`

## 2. Árbol Final del Proyecto
```text
.env.example
.gitignore
package.json                        (v2.0.0, sin ts-morph, scripts v2)
package-lock.json                   (regenerado sin ts-morph)
tsconfig.json                       (types: ["node"], include: src + tests)
README.md
sql/
  002_v2_schema.sql
docs/
  versions/
    v1.0.0.md                       (inmutable)
    v1.1.0.md                       (inmutable)
    v2.0.0.md                       (inmutable)
  sync/
    LATEST_HANDOFF.md               (mutable)
src/
  config/
    env.ts
    models.ts
  domain/
    types.ts
  infrastructure/
    ast/
      AstMetadataExtractor.ts
      AstParserService.ts
    database/
      PostgresRepoV2.ts
    ollama/
      OllamaClient.ts
    queue/
      RabbitMQTopology.ts
    validation/
      CodeValidatorService.ts
  workers/
    ingest.ts
    runWorker.ts
    assemble.ts
tests/
  ast-pipeline.test.ts
  code-validator.test.ts
  ollama-client.test.ts
```
- **Verificación de residuos legacy en `src/`, `tests/`, `sql/`:** 0 referencias ejecutables a `code_reconstruction_quadmin`, `code_reconstruction_queue`, `ts.transpileModule`, `from 'typescript'`, `ts-morph`, `backend_nestjs`, `nomic-embed-text`, `qwen2:7b` ni `/api/embeddings` (solo existen 4 menciones en comentarios/aserciones negativas que prohíben `/api/embeddings` y `ts.transpileModule`).

## 3. Decisiones Técnicas y Desviaciones
1. **Dependencias en `package.json`:** se eliminó `ts-morph` (`^28.0.0`); NO se añadió ninguna dependencia nueva. `version` pasó a `2.0.0`. Scripts actualizados: `ingest`, `worker`, `assemble`, `test`, `typecheck`.
2. **`tsconfig.json`:** se habilitó `"types": ["node"]` (antes `[]`) y se incluyó `"tests/**/*"` en `include` para que `npx tsc --noEmit` valide también las pruebas bajo `strict`, `noUncheckedIndexedAccess` y `exactOptionalPropertyTypes`.
3. **`PostgresRepoV2.ts` sin `pool.on('connect')`:** en lugar de registrar tipos con `pgvector.registerTypes(client)` en el evento `connect` (que dispara queries concurrentes y provoca `Calling client.query() when the client is already executing a query`), se serializa el vector con `pgvector.toSql(embedding)` y casteo explícito `$n::vector` usando `pool.query(...)` secuencial.
4. **Cobertura de `types.ts`:** reemplaza a `src/domain/CodeModule.ts` unificando `AppLayer` a `'backend_nextjs' | 'frontend_react' | 'shared'` y definiendo los estados v2, hechos AST deterministas, telemetría LLM y contratos de colas.
5. **Inyección de transporte en `OllamaClient`:** se añadió `transport?: OllamaTransport` opcional para probar los payloads reales en unit tests sin levantar servidores HTTP; en producción usa exclusivamente `node:http` (`postJsonRequest` / `postStreamRequest`, timeout 30 min por defecto).
6. **Esquemas JSON estrictos:** tanto `granite4:tiny-h` (`ARCHITECT_DOCS_SCHEMA`) como `qwen2.5-coder:7b` (`NIGHTLY_RECONSTRUCT_SCHEMA`) reciben el schema únicamente en `format` y nunca dentro de `system` ni `prompt`.
7. **Exclusión serial en `runWorker.ts --mode=day`:** además de `prefetch(1)` por cola y `cpu-slot` en PostgreSQL, se usa un mutex serial en proceso (`createSerialMutex`) para garantizar que `q.extract.fast` (`1.5b`) y `q.docs.architect` (`granite4:tiny-h`) jamás se ejecuten concurrentemente.
8. **Umbrales AST y chunking:** `MAX_CHUNK_CHARS=2000` por defecto (`effectiveMax = Math.max(400, maxChunkChars - headerContext.length - 64)`), sub-funciones internas de Nivel 2 extraídas cuando miden `>= 120` chars (dejando stub en el padre), `headerContext` acotado a `<= 200` chars/línea y `<= 600` chars en total, y estimación determinista `Math.ceil(length / 3.5)`.
9. **Detector de bucles JSON en `CodeValidatorService`:** marca repetición consecutiva `>= 3` para strings (`>= 4` chars) u objetos no vacíos (`>= 4` para primitivas cortas/números), y en arrays con `>= 5` elementos no triviales marca repetición `>= 3` o ratio único `< 0.5`.
10. **Fidelidad histórica v1:** en el commit real `a82f7b9`, `RabbitMQAdapter.ts` declaraba `code_reconstruction_queue` (en notas previas también llamada `code_reconstruction_quadmin`). Ambas variantes quedaron documentadas en `docs/versions/v1.0.0.md` y eliminadas del código v2.
11. **Nota del entorno local Windows:** esta máquina corre Node `v23.10.0` (sin Visual Studio Build Tools), donde `isolated-vm@6.2.0` (dependencia nativa de `webcrack@2.16.0`) intenta compilarse desde fuente. Para validar `typecheck` y `test` localmente se usó `npm install --ignore-scripts --no-audit --no-fund`. En el servidor Ubuntu con Node v24 debe ejecutarse `npm install` estándar.

## 4. Contrato Exacto de BD, Colas y `.env.example`

### Tablas PostgreSQL (`sql/002_v2_schema.sql`, `pgvector 0.8.7`)
No toca `code_modules` legacy.
- `code_modules_v2`: `id UUID PK`, `project_name`, `layer IN ('backend_nextjs','frontend_react','shared')`, `file_path`, `chunk_name`, `parent_chunk_name`, `part_index`, `part_total`, `content_sha256`, `raw_ast_code`, `ast_imports JSONB`, `ast_exports JSONB`, `ast_routes JSONB`, `ast_http_methods JSONB`, `ast_react_meta JSONB`, `ast_sql_artifacts JSONB`, `ast_literals JSONB`, `ast_metadata JSONB`, `embedding vector(1024)` (índice HNSW `vector_cosine_ops`, `m=16, ef_construction=64`), `triage_result JSONB`, `fast_extraction JSONB`, `documentation_json JSONB`, `documentation_md TEXT`, `reconstructed_ts TEXT`, `validation_report JSONB`, `status IN ('AST_EXTRACTED','SKIPPED_RUNTIME','INDEXED','TRIAGED','EXTRACT_FAST_DONE','DOCS_DONE','COMPLETED','NEEDS_REVIEW','FAILED')`, `created_at`, `updated_at`, `UNIQUE (project_name, file_path, chunk_name)`.
- `visual_artifacts_v2`: `id UUID PK`, `project_name`, `image_path`, `image_sha256`, `route_hint`, `ocr_result JSONB`, `description_md TEXT`, `linked_module_id UUID FK`, `status IN ('PENDING','COMPLETED','NEEDS_REVIEW','FAILED')`, `created_at`, `updated_at`, `UNIQUE (project_name, image_path)`.
- `llm_executions_v2`: `id UUID PK`, `project_name`, `module_id UUID FK`, `visual_artifact_id UUID FK`, `queue_name`, `model_name`, `endpoint`, `task_type`, `is_retry`, `done_reason`, `prompt_eval_count`, `prompt_eval_cached_count`, `eval_count`, `duration_ms`, `num_ctx`, `num_predict`, `num_gpu`, `status IN ('OK','VALIDATION_WARNING','ERROR')`, `error_message`, `created_at`.
- `runtime_locks_v2`: `lock_name TEXT PK IN ('gpu-slot','cpu-slot')`, `owner_id`, `worker_mode`, `acquired_at`, `expires_at`, `updated_at`.

### Topología RabbitMQ
- Exchange principal: `decompiler.exchange` (`direct`, durable)
- DLX: `decompiler.dlx` (`direct`, durable)
- Política: todas durables, `prefetch(1)`, DLX `decompiler.dlx` + `task.dead`, reintentos `x-retry-count` (máx. `2` antes de `q.dlq`).
- Colas y routing keys:
  1. `q.embed` → `task.embed`
  2. `q.triage` → `task.triage`
  3. `q.extract.fast` → `task.extract.fast`
  4. `q.vision.ocr` → `task.vision.ocr` (declarada en espera)
  5. `q.docs.architect` → `task.docs.architect`
  6. `q.reconstruct.nightly` → `task.reconstruct.nightly`
  7. `q.dlq` → `task.dead`

### Estructura JSON de mensajes entre colas
- `q.embed` (`EmbedTaskMessage`): `{ "moduleId": "uuid", "projectName": "epay", "attempt": 0, "enqueuedAt": "ISO-8601" }`
- `q.triage` (`TriageTaskMessage`): `{ "moduleId": "uuid", "projectName": "epay", "attempt": 0, "enqueuedAt": "ISO-8601" }`
- `q.extract.fast` (`ExtractFastTaskMessage`): `{ "moduleId": "uuid", "projectName": "epay", "triageReason": "string", "attempt": 0, "enqueuedAt": "ISO-8601" }`
- `q.docs.architect` (`DocsArchitectTaskMessage`): `{ "moduleId": "uuid", "projectName": "epay", "triageReason": "string", "attempt": 0, "enqueuedAt": "ISO-8601" }`
- `q.reconstruct.nightly` (`ReconstructNightlyTaskMessage`): `{ "moduleId": "uuid", "projectName": "epay", "triageReason": "string", "attempt": 0, "enqueuedAt": "ISO-8601" }`
- `q.vision.ocr` (`VisionOcrTaskMessage`): `{ "artifactId": "uuid", "projectName": "epay", "imagePath": "string", "routeHint": "string?", "attempt": 0, "enqueuedAt": "ISO-8601" }`
- `q.dlq` (`DlqMessage`): `{ "originalQueue": "string", "originalRoutingKey": "string", "errorReason": "string", "retryCount": 2, "failedAt": "ISO-8601", "payload": {} }`

### Variables en `.env.example` (solo nombres)
`PROJECT_NAME`, `INPUT_DIR`, `OUTPUT_DIR`, `PG_HOST`, `PG_PORT`, `PG_USER`, `PG_PASSWORD`, `PG_DATABASE`, `PG_POOL_MAX`, `RABBITMQ_URL`, `RABBITMQ_HEARTBEAT_SEC`, `QUEUE_MAX_RETRIES`, `OLLAMA_BASE_URL`, `OLLAMA_NUM_THREAD`, `OLLAMA_TIMEOUT_MS`, `MODEL_EMBED`, `MODEL_TRIAGE`, `MODEL_FAST_EXTRACT`, `MODEL_VISION`, `MODEL_ARCHITECT`, `MODEL_NIGHTLY`, `MAX_CHUNK_CHARS`, `EMBED_BATCH_SIZE`, `EMBED_KEEP_ALIVE`, `DEFAULT_NUM_CTX`, `NIGHTLY_EXTENDED_CTX`, `NIGHTLY_EXTENDED_PREDICT`, `LOCK_TTL_SECONDS`.

## 5. Matriz Real de Llamadas a Ollama `0.40.26` (`src/config/models.ts` + `OllamaClient.ts`)

| Modelo | Endpoint | `stream` | `think` (ubicación) | `format` | `num_gpu` | `num_thread` | `num_ctx` | `num_predict` | `temperature` | `keep_alive` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `qwen3-embedding:0.6b` | `/api/embed` | `false` | n/a | n/a | default (GPU 940M) | default | `2048` | n/a | n/a | `"1m"` (`0` al liberar) |
| `qwen3:0.6b` | `/api/generate` | `false` | `false` (**raíz**) | `"json"` | default (GPU 940M) | default | `2048` | `300` | `0` | `"1m"` (`0` al apagar) |
| `qwen2.5-coder:1.5b` | `/api/generate` | `true` | n/a | `"json"` | `0` (CPU/RAM) | `4` | `2048` | `700` | `0` | `"2m"` |
| `qwen3.5:2b-q4_K_M` | `/api/generate` | `false` | `false` (**raíz**) | `"json"` | `0` (CPU/RAM) | `4` | `2048` | `250` | `0` | `"1m"` |
| `granite4:tiny-h` | `/api/generate` | `true` | n/a | `ARCHITECT_DOCS_SCHEMA` (**solo en `format`**) | `0` (CPU/RAM) | `4` | `2048` | `800` | `0` | `"2m"` |
| `qwen2.5-coder:7b` | `/api/generate` | `true` | n/a | `NIGHTLY_RECONSTRUCT_SCHEMA` (**solo en `format`**) | `0` (CPU/RAM) | `4` | `2048` (retry `3072` si indivisible) | `clamp(numCtx - estTokens - 64, 400, 900)` (retry max `1200`) | `0` | `"2m"` |

## 6. Resultados Reales de Verificación
- **`npm run typecheck` (`tsc --noEmit`):** **PASS** (exit code `0`, 0 errores).
  - *Nota:* en la primera corrida se corrigió el tipo de `amqplib` en `RabbitMQTopology.ts` (`GetMessage` / `Message` vs `ConsumeMessage`).
- **`npm test` (`node --import tsx --test tests/*.test.ts`):** **PASS** (exit code `0`, `19` pruebas, `3` suites, `19` pass, `0` fail, `2336.86 ms`).
  - `AstParserService + AstMetadataExtractor`: 6/6 PASS (`route.js` con `mssql`/`usp_*`/`NextResponse`/`500`, `'use client'` con hooks/JSX, `SKIPPED_RUNTIME` + protección negocio, normalización Webpack `(0, f.d_)()` y `SequenceExpression`, chunking jerárquico Nivel 2 stub + Nivel 3 `__partN` + `assembleRowsDeterministically`, tope `headerContext`).
  - `CodeValidatorService`: 6/6 PASS (`done_reason !== 'stop'`, bucles consecutivos y por densidad, cero falsos positivos en datos legítimos, artefactos SQL/HTTP/paquetes omitidos, sintaxis TS/TSX Babel rota/válida, rastros `(0,` y `a: any`).
  - `OllamaClient payloads (Ollama 0.40.26)`: 7/7 PASS (`/api/embed`, `"think": false` raíz en `qwen3:0.6b` y `qwen3.5:2b-q4_K_M`, `granite4:tiny-h` schema solo en `format`, `qwen2.5-coder:1.5b` `num_gpu: 0`, `qwen2.5-coder:7b` retry único en bloque indivisible y no-retry en divisible).
- **Pendiente de probar contra servicios reales en Ubuntu 24.04 LTS:**
  - `npm install` completo con compilación/binario de `isolated-vm` (`webcrack`) en Node.js v24.
  - Desempaquetado real con `webcrack` sobre chunks `.next/static/chunks/` de `epay`.
  - Ejecución manual de `sql/002_v2_schema.sql` sobre PostgreSQL 17 + `pgvector 0.8.7` y consulta HNSW real.
  - Topología RabbitMQ real (`decompiler.exchange`, `decompiler.dlx`, `x-retry-count` → `q.dlq`).
  - Inferencia real con Ollama `0.40.26`, verificación de `prompt_eval_cached_count > 0`, consumo VRAM 940M en `embed`/`triage`, exclusión mutua `runtime_locks_v2` multi-proceso y flujo `q.vision.ocr` cuando existan capturas UI.

## 7. Checklist de Despliegue en Servidor y Preguntas Abiertas para Gemini

### Checklist post `git pull` en Ubuntu
1. `git checkout feat/v2-benchmarked-stack && git pull`
2. `npm install` (Node.js v24)
3. `psql -h 127.0.0.1 -U postgres -d decompiler_db -f sql/002_v2_schema.sql`
4. `cp .env.example .env` y completar `PG_PASSWORD` (y demás credenciales locales).
5. `npm run typecheck && npm test`
6. Confirmar los 6 modelos descargados en Ollama `0.40.26` (`ollama list`).
7. Prueba piloto acotada con 2–3 archivos reales de `epay`:
   - `npm run ingest -- <ruta_piloto> --project=epay --layer=backend_nextjs`
   - `npm run worker -- --mode=embed` (verificar `nvidia-smi` ~954 MiB, luego salida limpia y liberación VRAM)
   - `npm run worker -- --mode=triage`
   - `npm run worker -- --mode=day` (validar que `granite4:tiny-h` responde JSON válido sin bucles y revisar `llm_executions_v2.prompt_eval_cached_count`)
   - `npm run worker -- --mode=nightly` (en horario nocturno, nunca simultáneo con `day`)
   - `npm run assemble -- --project=epay`

### Preguntas abiertas y riesgos para Gemini
1. **Esquema `NIGHTLY_RECONSTRUCT_SCHEMA` en `qwen2.5-coder:7b`:** al usar JSON Schema en `format`, validar en el piloto real si `qwen2.5-coder:7b` escapa correctamente TypeScript/TSX multilínea largo dentro del campo JSON `"typescript"` o si conviene regresar a salida directa de texto plano para ese modelo en `v2.0.1` cuando haya archivos complejos.
2. **Enrutamiento `q.extract.fast` → `q.docs.architect`:** actualmente `runWorker --mode=day` re-encola a `q.docs.architect` si `fast_extraction.needsArchitectDocs === true`; confirmar si conviene acotar ese re-encolado (ej. solo si `astSqlArtifacts` o `astLiterals.npmPackages` tiene peso) para evitar trabajo extra de `granite4:tiny-h`.
3. **Telemetría de `embedBatch` en lotes > 1:** cuando `EMBED_BATCH_SIZE > 1`, `llm_executions_v2.module_id` se guarda `NULL` (un registro por llamada HTTP real a `/api/embed`); confirmar si prefieres ese enfoque exacto o añadir una tabla/columna de `batch_size` en `v2.1` para el panel web.
4. **Cobertura de `unloadModel('embed')`:** `OllamaClient.unloadModel('embed')` envía `{ model, input: [], keep_alive: 0 }` a `/api/embed`; verificar en Ollama `0.40.26` real que descarga el modelo inmediatamente (o usar `/api/generate` vacío como respaldo si `input: []` no dispara unload).
5. **Revisión de `npm run ingest` en `epay` real:** verificar si conviene ignorar archivos `.next/server/chunks/*.js` puramente de polyfills o definir un `--dry-run` antes de poblar `q.embed`.
