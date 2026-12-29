# SINCRONIZACIÓN GEMINI ↔ ANTIGRAVITY — `decompiler-factory` v2.0.1

## 1. Estado de Git
- **Rama actual:** `feat/v2-benchmarked-stack` (sin `git push`).
- **Archivos protegidos / inmutables verificados intactos:** `sql/002_v2_schema.sql`, `package-lock.json` (sin nuevas dependencias ni `ts-morph`), `docs/versions/v1.0.0.md`, `docs/versions/v1.1.0.md`, `docs/versions/v2.0.0.md`.
- **Resumen de `git status --short` (incluyendo este archivo actualizado):**
  - Modificados (`M`):
    - `README.md`
    - `package.json` (`version: "2.0.1"`, sin cambios en `dependencies`/`devDependencies`)
    - `docs/sync/LATEST_HANDOFF.md`
    - `src/config/models.ts`
    - `src/domain/types.ts`
    - `src/infrastructure/ast/AstMetadataExtractor.ts`
    - `src/infrastructure/ast/AstParserService.ts`
    - `src/infrastructure/ollama/OllamaClient.ts`
    - `src/infrastructure/queue/RabbitMQTopology.ts`
    - `src/infrastructure/validation/CodeValidatorService.ts`
    - `src/workers/ingest.ts`
    - `src/workers/runWorker.ts`
    - `tests/ast-pipeline.test.ts`
    - `tests/ollama-client.test.ts`
  - Nuevos (`??`):
    - `docs/versions/v2.0.1.md`
    - `tests/v201-routing-and-cli.test.ts`
- **Mensaje de commit sugerido:**
  `fix(v2.0.1): unpack Next.js Webpack server IIFEs, exclude Node builtins, enforce hybrid AST routing and add CLI dry-run/exit-when-empty`

## 2. Causa Exacta de `prompt_eval_count: 1026` en v2.0.0
- Se auditó línea por línea `src/infrastructure/ollama/OllamaClient.ts`: **no existía ningún `.slice()` ni recorte silencioso sobre `input.code`** en `triageChunk`, `extractFastDeobfuscation`, `analyzeAndDocumentArchitect` ni `reconstructHeavyTypeScript` (el único `.slice(0, 350)` estaba en `formatCompactRagContext`, que no se ejecutó en un piloto de 1 solo módulo).
- El valor **`1026` (= `1024 + 2` tokens de plantilla/control)** provino del **truncamiento interno de Ollama `0.40.26` / `llama.cpp`** en `/api/generate` cuando el fragmento monolítico `route::full_module` (16,460 chars ≈ `4,703` tokens) excedió **2.3×** el límite `num_ctx: 2048` — mientras `/api/embed` (con `truncate: true`) llenó el máximo `num_ctx - 1 = 2047`.
- En v2.0.1 se corrige la causa raíz (desempaquetado de `a.modules` en `AstParserService.ts` para que solo salgan fragmentos reales bajo `MAX_CHUNK_CHARS=2000`) y además se agrega en `OllamaClient.ts` una advertencia explícita en consola (`[Ollama] ADVERTENCIA: prompt estimado ... excede margen seguro ...`) si algún prompt futuro supera `num_ctx - reservedPredict`.

## 3. Archivos Modificados/Creados y Decisiones Técnicas / Desviaciones
- **`src/infrastructure/ast/AstParserService.ts`:**
  - Nuevo paso `tryExtractWebpackServerBundle` previo al fallback `full_module` (soporta IIFE `(() => { ... })()`, `!(() => { ... })()`, y módulos top-level `exports.modules = { ... }`).
  - Dos pasadas sobre `a.modules`: (1) descarta stubs vacíos (`skippedStubCount`) y shims `<exports>.exports = require("<literal>")` (`moduleRequireMap` → `skippedShimCount`); (2) resuelve `requireParam(<id>)` usados por cada módulo real (incluyendo referencias hacia adelante) generando `// Webpack refs: ...` acotado a `<= 600` chars.
  - Emite `${base}::entry_${moduleId}` (o `${base}::mod_${moduleId}`), o `${base}::runtime_only` (`SKIPPED_RUNTIME`) si solo había shims/stubs.
  - Añadió `programMode` en `extractNamedInnerFunctions` para que módulos Webpack multi-sentencia dividan Nivel 2 (sub-funciones internas de nivel superior dejando stub en el padre) y Nivel 3 (`__part1`, `__part2`...) preservando `webpackMeta` en todos los sub-chunks.
- **`src/infrastructure/ast/AstMetadataExtractor.ts`:**
  - Usa `builtinModules` de `node:module` (normalizado con y sin `node:`) para excluir módulos nativos de `ast_literals.npmPackages` y moverlos a `ast_metadata.nodeBuiltins`.
  - Detecta métodos HTTP Next.js también en `<rt>.d(<exports>, { POST: () => ... })` y `module.exports = { ... }` / `a.exports = { ... }`.
  - Soporta `extraRequires` (resueltos desde `moduleRequireMap`) y `forceRuntimeBoilerplate` para bundles solo-shims.
- **`src/config/models.ts` y `src/infrastructure/ollama/OllamaClient.ts`:**
  - `ARCHITECT_DOCS_SCHEMA` compactado con `maxItems` (`businessRules: 8`, `inputs: 6`, `outputs: 6`, `dependencies: 8`, `safeEditPoints: 6`, `risks: 6`), mantenido estrictamente solo en `format`.
  - `analyzeAndDocumentArchitect` calcula `num_predict` dinámicamente con `clamp(numCtx - estPromptTokens - 64, 500, 950)` (desviación explícita respecto al `800` fijo de v2.0.0 para aprovechar holgura sin truncar).
  - `unloadModel('embed')` y `unloadModel('triage')` usan `POST /api/generate` con `{ model, keep_alive: 0 }` sin `prompt`.
  - `triageChunk` refuerza el uso obligatorio de hechos AST y exige `reason` breve no vacío en español.
  - Adjunta `rawResponseHead` (300 chars) y `rawResponseTail` (500 chars) cuando falla `JSON.parse` o `done_reason !== 'stop'`.
- **`src/infrastructure/validation/CodeValidatorService.ts`:** acepta y persiste `rawResponseHead` / `rawResponseTail` en `ValidationReportV2`.
- **`src/infrastructure/queue/RabbitMQTopology.ts`:** añade `getQueueStats(queueName)` vía `channel.checkQueue`.
- **`src/workers/ingest.ts`:** exporta `resolveTargetDir` (con guarda `isDirectRun`), agrega `--dry-run` (sin conectar PG/RabbitMQ) y filtra archivos puros de runtime (`webpack-runtime.js`, `polyfills-*.js`, `framework-*.js`, `main-app-*.js`) sin ignorar `.next/server/chunks/*.js`.
- **`src/workers/runWorker.ts`:** exporta `resolveDeterministicRoute` y `shouldSendToArchitectDocs` (con guarda `isDirectRun`), imprime `[Queue] Restantes en <cola>: ready=<n>` tras cada mensaje y agrega `--exit-when-empty` (ventana de gracia 3 s con `inFlightCount === 0`, verificando colas del modo incluyendo re-encolados internos `extract_fast` → `docs_architect`, descarga de modelo, liberación de candado y exit `0`).
- **Corrección menor TS:** en `AstParserService.ts` se declaró `interface ModulesObjectShape` para evitar un estrechamiento a `never` de TypeScript 7.

## 4. Cambios en `ast_metadata`, `triage_result`, `validation_report` y Flags CLI
*(Sin cambios en `sql/002_v2_schema.sql`; todo reside en las columnas JSONB existentes).*
- **`ast_metadata` JSONB (nuevos campos opcionales):**
  - `nodeBuiltins?: string[]`
  - `webpackChunkId?: number | string | null`
  - `webpackModuleId?: number | string | null`
  - `entryModuleId?: number | string | null`
  - `externalChunkIds?: number[]`
  - `skippedShimCount?: number`
  - `skippedStubCount?: number`
- **`triage_result` JSONB (nuevo campo opcional):**
  - `routingSource?: 'ast_override' | 'llm_triage'`
- **`validation_report` JSONB (nuevos campos opcionales en fallo JSON o `done_reason !== 'stop'`):**
  - `rawResponseHead?: string` (primeros 300 chars)
  - `rawResponseTail?: string` (últimos 500 chars)
- **Flags CLI nuevos:**
  - `ingest.ts`: `--dry-run` (además de normalizar `prueba-api`, `input/prueba-api`, `./input/prueba-api` y rutas absolutas).
  - `runWorker.ts`: `--exit-when-empty` en todos los modos (`embed | triage | day | vision | nightly`).

## 5. Resultados Reales de Verificación
- **`npm run typecheck` (`tsc --noEmit`):** **PASS** (exit code `0`, 0 errores).
- **`npm test` (`node --import tsx --test tests/*.test.ts`):** **PASS** (exit code `0`, `32` tests, `5` suites, `32` pass, `0` fail, `3095.11 ms`).
  - `AstParserService + AstMetadataExtractor`: 9/9 PASS (incluye fixture realista IIFE Webpack `ach/consent/route.js` con shims/stubs/builtins Node/`POST`, bundle solo-shims `SKIPPED_RUNTIME` y chunking jerárquico conservando `webpackMeta`).
  - `CodeValidatorService`: 6/6 PASS.
  - `OllamaClient payloads (Ollama 0.40.26)`: 10/10 PASS (incluye `rawResponseHead`/`rawResponseTail`, `unloadModel('embed')` sin `prompt`, `maxItems` + `num_predict` dinámico en `granite4:tiny-h` y exigencia de `reason` en `triageChunk`).
  - `ingest resolveTargetDir`: 1/1 PASS.
  - `runWorker enrutamiento hibrido determinista v2.0.1`: 6/6 PASS.

## 6. Checklist Post `git pull` en Ubuntu
1. `git checkout feat/v2-benchmarked-stack && git pull`
2. `npm run typecheck && npm test`
3. **Paso obligatorio antes de tocar PostgreSQL:** verificar desempaquetado real con `--dry-run`:
   `npm run ingest -- prueba-api --dry-run`
   *(Confirmar en la tabla que aparecen `route::entry_42410` o sus sub-chunks `__partN`/`::fn`, `chars <= 2000`, `http_methods=POST`, `sp_count >= 2`, `shims_skipped > 0`, `external_chunks` poblado y que NO sale `route::full_module` de 16,460 chars).*
4. Ingesta real (solo tras validar el `--dry-run`):
   `npm run ingest -- prueba-api --project=epay --layer=backend_nextjs`
5. Ejecutar la cadena secuencial con `--exit-when-empty` (respetando candados `gpu-slot` / `cpu-slot`):
   - `npm run worker -- --mode=embed --exit-when-empty`
   - `npm run worker -- --mode=triage --exit-when-empty`
   - `npm run worker -- --mode=day --exit-when-empty` *(si hubo tareas en `q.extract.fast` / `q.docs.architect`)*
   - `npm run worker -- --mode=nightly --exit-when-empty` *(nunca simultáneo con `day`)*
6. Revisar en PostgreSQL `code_modules_v2` (`ast_metadata`, `ast_http_methods`, `ast_literals`, `triage_result.routingSource`, `validation_report.rawResponseHead/Tail`) y `llm_executions_v2` (`prompt_eval_count`, `prompt_eval_cached_count`, `done_reason`, `eval_count`).
7. `npm run assemble -- --project=epay`

*Nota abierta para Gemini tras el piloto v2.0.1:* confirmar si `entry_42410` real en `epay` referencia además módulos en los `externalChunkIds` (`5873, 1223, 2161, 6956, 1692, 390`) bajo `.next/server/chunks/` y si conviene indexar esos chunks como segundo lote `prueba-chunks`.
