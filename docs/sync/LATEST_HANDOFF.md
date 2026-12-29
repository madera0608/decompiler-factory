# SINCRONIZACIÓN GEMINI ↔ ANTIGRAVITY — `decompiler-factory` v2.0.2

## 1. Estado de Git
- **Rama actual:** `feat/v2-benchmarked-stack` (sin `git push`).
- **Archivos protegidos e inmutables intactos:** `sql/002_v2_schema.sql`, `src/infrastructure/ollama/OllamaClient.ts`, `src/infrastructure/queue/RabbitMQTopology.ts`, `src/infrastructure/database/PostgresRepoV2.ts`, `package-lock.json`, `docs/versions/v1.0.0.md`, `docs/versions/v1.1.0.md`, `docs/versions/v2.0.0.md`, `docs/versions/v2.0.1.md`.
- **Resumen de `git status --short` (incluyendo este archivo actualizado):**
  - Modificados (`M`):
    - `README.md`
    - `package.json` (`version: "2.0.2"`, sin cambios en dependencias)
    - `docs/sync/LATEST_HANDOFF.md`
    - `src/domain/types.ts`
    - `src/infrastructure/ast/AstMetadataExtractor.ts`
    - `src/infrastructure/ast/AstParserService.ts`
    - `src/workers/ingest.ts`
    - `tests/ast-pipeline.test.ts`
  - Nuevos (`??`):
    - `docs/versions/v2.0.2.md`
- **Mensaje de commit sugerido:**
  `fix(v2.0.2): collapse Next.js runtime subfunctions, propagate Webpack HTTP methods to handlers and scope headerContext per chunk`

## 2. Archivos Modificados / Creados y Decisiones Técnicas / Desviaciones
- **`src/domain/types.ts`:** se añadió el campo opcional `propagatedHttpMethods?: string[]` en `ParsedChunkV2`.
- **`src/infrastructure/ast/AstMetadataExtractor.ts`:**
  - Separó `UNAMBIGUOUS_RUNTIME_MARKERS` (1 coincidencia basta, siempre sin señales de negocio: `AppRouteRouteModule`, `NodeNextRequest`, `NodeNextResponse`, `withPropagatedContext`, `webpack-runtime`, `@opentelemetry`, `RouteKind.APP_ROUTE`, `x-nextjs-cache`, `BaseServerSpan`, `multiZoneDraftMode`, `getRequestMeta`) de `RUNTIME_BOILERPLATE_MARKERS` (`>= 2` coincidencias, añadiendo `handleResponse`, `minimalMode`, `previousCacheEntry`, `next.rsc`, `getRootSpanAttributes`).
  - Amplió `BUSINESS_LOGIC_PATTERNS` para proteger handlers reales: `/\bawait\s+[a-zA-Z0-9_$.]+\.json\s*\(/`, `/\breq(?:uest)?\.json\s*\(/`, `/\.headers\.get\s*\(/` y `/\bNextResponse\b/` (con límite de palabra para no confundir con `NodeNextResponse`).
  - Exportó `hasRuntimeBoilerplateMarkers` e `isNextRuntimeBoilerplate` (`detectRuntimeBoilerplate` delega en esta última).
  - Añadió `propagatedHttpMethods?: string[]` a `ExtractMetadataOptions`, fusionando y deduplicando contra `ast_http_methods` tanto en `extractFromAst` como en `extractHeuristicFallback`.
- **`src/infrastructure/ast/AstParserService.ts`:**
  - **A. Colapso runtime Nivel 2:** en `chunkHierarchically`, antes de descomponer un padre, si `isNextRuntimeBoilerplate(fullCode, filePath) && !isBusinessCode(fullCode)`, omite la descomposición Nivel 2 y emite un único chunk `${chunkName}` con `forceRuntimeBoilerplate: true` (`SKIPPED_RUNTIME`). Si el padre mezcla runtime con una sub-función de negocio, mantiene Nivel 2 y propaga `inheritedRuntimeContext` para marcar `forceRuntimeBoilerplate: true` solo en hijos (y padre stubbed) sin señales de negocio.
  - **B. Propagación HTTP Webpack:** en `tryExtractWebpackServerBundle`, para cada módulo real extrae `httpMethodBindings` de llamadas `<rt>.d(<obj>, { GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS: () => <localIdent> })` (también `return <ident>` e identificador directo) y aplica `propagatedHttpMethods` al chunk/sub-chunks cuyo símbolo local coincida (ej. `route::entry_42410::x` o `::x__partN`).
  - **C. `headerContext` y `extraRequires` por chunk:** `buildCandidate` ejecuta `buildWebpackModuleHeaderContext` sobre el código de **cada chunk específico** (tope `<= 600` chars). Si un chunk (como `::x`) no invoca ningún shim del mapa, `headerContext` queda `""`.
  - *Desviación menor:* al reservar espacio para `splitByStatements`, se descuenta `Math.min(200, modHeaderPreview.headerContext.length)` del presupuesto del módulo para evitar que los chunks que sí usan refs superen `MAX_CHUNK_CHARS=2000` sin penalizar innecesariamente el tamaño de chunks sin refs.
- **`src/workers/ingest.ts`:** añadió `applyPropagatedHttpMethods(chunk, metadataExtractor)` para garantizar que si un `ParsedChunkV2` trae `propagatedHttpMethods` ausentes en `astHttpMethods`, se pasen explícitamente a `AstMetadataExtractor.extract(...)` tanto en `--dry-run` como en ingesta real. Actualizó etiqueta de log a `[Ingest v2.0.2]`.
- **`tests/ast-pipeline.test.ts`:** agregó 2 tests completos v2.0.2 (fixture `ach/consent/route.js` con `D/d/g/k`, `x` con `POST` y `headerContext` vacío, `mod_29465` con 2 SPs + refs `22161`/`41222`; y caso salvaguarda con padre runtime mixto que conserva `businessChild` como `AST_EXTRACTED` y marca `runtimeOnlyChild` como `SKIPPED_RUNTIME`).

## 3. Resultados Exactos de Verificación
- **`npm run typecheck` (`tsc --noEmit`):** **PASS** (exit code `0`, 0 errores).
- **`npm test` (`node --import tsx --test tests/*.test.ts`):** **PASS** (exit code `0`, `34` tests, `5` suites, `34` pass, `0` fail, `3021.0903 ms`).
  - `AstParserService + AstMetadataExtractor`: 11/11 PASS.
  - `CodeValidatorService`: 6/6 PASS.
  - `OllamaClient payloads (Ollama 0.40.26)`: 10/10 PASS.
  - `ingest resolveTargetDir`: 1/1 PASS.
  - `runWorker enrutamiento hibrido determinista v2.0.1`: 6/6 PASS.

## 4. Checklist Post `git pull` en Ubuntu
1. `git checkout feat/v2-benchmarked-stack && git pull`
2. `npm run typecheck && npm test`
3. Validar desempaquetado limpio antes de tocar PostgreSQL:
   `npm run ingest -- prueba-api --dry-run`
   *(Esperado: sin filas `::D::d`, `::D::g`, `::D::g::k` en `AST_EXTRACTED`; `::D` colapsado en `SKIPPED_RUNTIME`; `route::entry_42410::x` en `AST_EXTRACTED` con `http_methods=POST` y `headerContext=""`; `route::mod_29465` en `AST_EXTRACTED` con `sp_count=2`).*
4. Re-ingestar con `--force` (solo si ya existían filas v2.0.1 en `code_modules_v2` que quieras reemplazar/limpiar) o tras limpiar los chunks de prueba de `ach/consent/route.js`:
   `npm run ingest -- prueba-api --project=epay --layer=backend_nextjs --force`
5. Correr la cadena secuencial con `--exit-when-empty`:
   - `npm run worker -- --mode=embed --exit-when-empty`
   - `npm run worker -- --mode=triage --exit-when-empty`
   - `npm run worker -- --mode=day --exit-when-empty`
   - `npm run worker -- --mode=nightly --exit-when-empty`
6. Confirmar en `code_modules_v2` que solo `::x` y `mod_29465` entraron al pipeline LLM y revisar `ast_http_methods`, `ast_metadata.headerContext` y `triage_result.routingSource`.
