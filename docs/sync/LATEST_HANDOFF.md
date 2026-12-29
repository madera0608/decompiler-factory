# SINCRONIZACIÓN GEMINI ↔ ANTIGRAVITY — `decompiler-factory` v2.1.0

## 1. Estado de Git
- **Rama actual:** `feat/v2-benchmarked-stack` (sin `git push`).
- **Archivos protegidos e inmutables verificados intactos:** `sql/002_v2_schema.sql`, `package-lock.json`, `src/infrastructure/ast/AstParserService.ts`, `src/infrastructure/ast/AstMetadataExtractor.ts`, `docs/versions/v1.0.0.md`, `docs/versions/v1.1.0.md`, `docs/versions/v2.0.0.md`, `docs/versions/v2.0.1.md`, `docs/versions/v2.0.2.md`, `docs/versions/v2.0.3.md`, `docs/versions/v2.0.4.md`.
- **Resumen de `git status --short` (incluyendo este archivo actualizado):**
  - Modificados (`M`):
    - `README.md` (`v2.1.0`, flujo principal en 1 línea con `npm run auto`, roadmap actualizado a `v2.2.0` y enlace a `docs/versions/v2.1.0.md`)
    - `package.json` (`version: "2.1.0"`, script `"auto": "node --env-file-if-exists=.env --import tsx src/workers/auto.ts"`, sin cambios en dependencias)
    - `docs/sync/LATEST_HANDOFF.md`
    - `src/config/models.ts`
    - `src/domain/types.ts`
    - `src/infrastructure/database/PostgresRepoV2.ts`
    - `src/infrastructure/ollama/OllamaClient.ts`
    - `src/infrastructure/queue/RabbitMQTopology.ts`
    - `src/workers/assemble.ts`
    - `src/workers/ingest.ts`
    - `src/workers/runWorker.ts`
    - `tests/ollama-client.test.ts`
    - `tests/v201-routing-and-cli.test.ts`
  - Nuevos (`??`):
    - `docs/versions/v2.1.0.md`
    - `src/infrastructure/ast/ProjectScannerService.ts`
    - `src/workers/auto.ts`
    - `tests/project-scanner.test.ts`
- **Mensaje de commit sugerido:**
  `feat(v2.1.0): add full-project autopilot (ProjectScannerService, auto CLI, vendor filter, short-SP fast routing and conditional import hints)`

## 2. Archivos Creados / Modificados
- **`src/infrastructure/ast/ProjectScannerService.ts` (nuevo):** descubrimiento automático de proyectos Next.js standalone (`discoverNextProject` / `resolveProjectRoot`), índice global Webpack servidor + cliente (`buildGlobalModuleMap` / `resolveModuleTarget`), clasificador determinista `vendor_dependency` / `framework_runtime` / `trivial_stub` (`classifyVendorModule` / `classifyVendorFile`), desminificación determinista con Babel + Prettier (`deminifyCodeDeterministic`: `!0` → `true`, `!1` → `false`, `void 0` → `undefined`, `(0, fn)()` → `fn()`, separación de `SequenceExpression` en `ExpressionStatement` y `ReturnStatement`), generación de `output/<project>/recovered/<layer>/<ruta_espejo>`, `PROJECT_MAP.md` y `project_index.json`.
- **`src/workers/auto.ts` (nuevo):** orquestador único `npm run auto` con parseo de flags (`parseAutoArgs`), progreso por etapa y ETA, ingesta incremental reanudable (o limpieza con `--reset`), registro ligero de archivos vendor/runtime como `SKIPPED_RUNTIME` con `skipCategory`/`matchedVendorPackage` en `ast_metadata` JSONB, enriquecimiento de `resolvedModuleRefs`, invocación en proceso de `runWorkerStage` y `runAssemble`.
- **`src/domain/types.ts`:** añadió `SkipCategory` y campos opcionales `skipCategory`, `matchedVendorPackage` y `resolvedModuleRefs` en `AstMetadata` (sin cambiar SQL).
- **`src/infrastructure/database/PostgresRepoV2.ts`:** añadió `resetV2Tables()`, `getPendingModulesForAuto(...)` y `getProjectStatusCounts(...)` (exclusivamente sobre `*_v2`).
- **`src/infrastructure/queue/RabbitMQTopology.ts`:** añadió `purgeAllV2Queues()` (las 7 colas v2, invocado solo con `--reset`).
- **`src/workers/runWorker.ts`:** añadió `SHORT_SP_MAX_CHARS = 550` y `SHORT_SP_MAX_TOKENS = 160` en `evaluateAstOverride` (wrappers con `<= 550` chars, `<= 1` SP y sin `try/catch` van a `extract_fast` `1.5b`; módulos complejos como `mod_29465` siguen en `reconstruct_nightly` `7b`), exportó `runWorkerStage(...)` con soporte `skipDocs`, `exitWhenEmpty` y contador `progreso: done/total | % | ETA`.
- **`src/config/models.ts` + `src/infrastructure/ollama/OllamaClient.ts`:** movió las instrucciones de `import sql from "mssql"` e `import type { NextRequest } from "next/server"` fuera de `FIXED_SYSTEM_PROMPTS.{fastReconstruct,nightly}` hacia `formatConditionalImportHints(input)` (solo se inyectan cuando `usesMssql === true` o cuando hay `NextRequest` / `astHttpMethods.length > 0`); actualizó `MODEL_PROFILES.architect.notes` a `[700..950]`.
- **`src/workers/assemble.ts`:** exportó `runAssemble(...)` reutilizado por `auto.ts` y actualizó banner/logs a `v2.1.0`.
- **`src/workers/ingest.ts`:** actualizó banner/logs a `[Ingest v2.1.0]` y usa `resolveProjectRoot` en `main()` (conservando intacta `resolveTargetDir` pura para tests unitarios).
- **`package.json`:** subió a `"version": "2.1.0"` y añadió script `"auto"` usando `--env-file-if-exists=.env`.
- **Tests:** nuevo `tests/project-scanner.test.ts` (3 tests sobre fixture temporal Next.js standalone) + nuevo test de wrappers SP cortos/complejos en `tests/v201-routing-and-cli.test.ts` + nuevo test de prompts condicionales en `tests/ollama-client.test.ts`.
- **Documentación:** nuevo `docs/versions/v2.1.0.md` (inmutable), `README.md` y `docs/sync/LATEST_HANDOFF.md`.

## 3. Uso Exacto y Flags de `npm run auto`
`npm run auto -- <ruta_proyecto_epay> [flags]`
- `--project=<nombre>`: nombre de proyecto (default: `PROJECT_NAME` en `.env` o `epay`).
- `--dry-run`: descubre, clasifica `vendor`/`runtime`, imprime tabla y ETA (`--fast-only` vs `--include-nightly`). No escribe archivos ni toca PG/RabbitMQ/Ollama.
- `--deterministic-only`: genera `output/<project>/recovered/`, `PROJECT_MAP.md` y `project_index.json` sin LLM/PG/RabbitMQ (modo por defecto si no se indica `--fast-only` ni `--include-nightly`).
- `--fast-only`: fase determinista + ingest idempotente + `embed` + `triage` (AST-first) + `day` (`1.5b` + `granite4:tiny-h`) + `assemble`. Los chunks complejos quedan en `q.reconstruct.nightly` para un `--include-nightly` posterior.
- `--include-nightly`: igual que `--fast-only` + `nightly` (`qwen2.5-coder:7b`) + segunda pasada `day` (docs encadenados desde `nightly`) + `assemble`.
- `--skip-docs`: omite `granite4:tiny-h` cuando solo se prioriza reconstrucción de código `.ts`.
- `--max-llm-chunks=<N>`: limita cuántos chunks nuevos se encolan en `q.embed` en esta corrida (reanudable en la siguiente).
- `--reset`: vacía `llm_executions_v2`, `code_modules_v2`, `visual_artifacts_v2`, `runtime_locks_v2` y purga las 7 colas RabbitMQ de v2 antes de correr. Sin `--reset` es reanudable (omite `DOCS_DONE` / `COMPLETED` / `SKIPPED_RUNTIME` sin cambios).
- **`--help`, `-h`:** muestra la ayuda sin requerir `.env` ni servicios (invocar vía `node --env-file-if-exists=.env --import tsx src/workers/auto.ts --help`, ya que `npm run` intercepta `--help`/`-h` antes de pasarlo al script; `npm run auto` sin argumentos también imprime la ayuda).

## 4. Decisiones Técnicas y Desviaciones
- **Sin cambios en `sql/002_v2_schema.sql`:** `skipCategory`, `matchedVendorPackage` y `resolvedModuleRefs` se almacenan dentro de `ast_metadata` JSONB.
- **Compatibilidad sin `.env`:** `package.json` usa `node --env-file-if-exists=.env --import tsx src/workers/auto.ts` (soportado en Node v23.10.0 local y Node v24 en Ubuntu) para que `--help`, `--dry-run` y `--deterministic-only` funcionen incluso si `.env` no existe.
- **`--fast-only` no fuerza chunks grandes a `1.5b`:** los módulos complejos que superan el umbral de `evaluateAstOverride` permanecen encolados en `q.reconstruct.nightly` y `auto.ts` informa cuántos quedaron pendientes para una ejecución posterior con `--include-nightly`.
- **`--max-llm-chunks=<N>` encolamiento incremental:** el tope se aplica al momento de publicar en `q.embed` en la fase de ingestión (evita gasto en `embed`/`triage` sobre chunks diferidos y deja los restantes listos para la siguiente corrida reanudable).
- **Resolución de re-export vendor (`22161 -> c(51987) -> mssql`):** `resolveModuleTarget` resuelve tanto shims `require("pkg")` como cadenas de re-export que apuntan a un módulo/archivo clasificado como vendor (p. ej. `2161.js` con `tedious`/`tarn`/`sp_prepare`/`sp_execute` → `mssql`).
- **Corrección durante verificación:** `tsc --noEmit` detectó un único error menor de estrechamiento de tipos en `ProjectScannerService.ts` (`extractReexportTargetId`, `c.arguments[0].type` opcional), corregido con guarda `typeof c.arguments[0].type === 'string'`.
- **Roadmap:** el panel web de observabilidad queda actualizado a **`v2.2.0`** (consumiendo `project_index.json` y `llm_executions_v2`).

## 5. Resultados Exactos de Verificación
- **`npm run typecheck` (`tsc --noEmit`):** **PASS** (exit code `0`, 0 errores).
- **`npm test` (`node --import tsx --test tests/*.test.ts`):** **PASS** (exit code `0`, `56` tests, `6` suites, `56` pass, `0` fail, `3058.7413 ms`).
  - `AstParserService + AstMetadataExtractor`: 11/11 PASS.
  - `CodeValidatorService`: 14/14 PASS.
  - `OllamaClient payloads (Ollama 0.40.26)`: 18/18 PASS (incluye hints condicionales `sql` / `NextRequest`).
  - `ProjectScannerService v2.1.0`: 3/3 PASS (`2161.js`/`6956.js` omitidos como `vendor_dependency`, `390.js`/`route.js`/`page-abc.js` recuperados, refs `22161 -> mssql` y `41222 -> shared/chunks/390.js`, desminificación `!0`/`!1`/`void 0`/`SequenceExpression`, `PROJECT_MAP.md` + `project_index.json`, `parseAutoArgs`).
  - `ingest resolveTargetDir (sin input/input/)`: 1/1 PASS.
  - `runWorker enrutamiento hibrido determinista v2.0.1`: 9/9 PASS (incluye SP corto `<=550` chars → `extract_fast` y `mod_29465` complejo → `reconstruct_nightly`).

## 6. Comandos Mínimos en Ubuntu
1. `git checkout feat/v2-benchmarked-stack && git pull && npm run typecheck && npm test`
2. Recuperación determinista inmediata + vista previa de ETA (sin LLM ni tocar BD):
   `npm run auto -- /home/admin-ia/standAlone --project=epay --deterministic-only`
   *(revisar `output/epay/PROJECT_MAP.md` y `output/epay/recovered/` antes de lanzar IA)*
3. Pipeline automático rápido (o completo con `--include-nightly`; añadir `--reset` solo si deseas empezar desde cero):
   `npm run auto -- /home/admin-ia/standAlone --project=epay --fast-only`
