# SINCRONIZACIÓN GEMINI ↔ ANTIGRAVITY — `decompiler-factory` v2.1.1

## 1. Estado de Git
- **Rama actual:** `feat/v2-benchmarked-stack` (sin `git push`).
- **Archivos protegidos e inmutables verificados intactos:** `sql/002_v2_schema.sql`, `package-lock.json`, `docs/versions/v1.0.0.md`, `docs/versions/v1.1.0.md`, `docs/versions/v2.0.0.md`, `docs/versions/v2.0.1.md`, `docs/versions/v2.0.2.md`, `docs/versions/v2.0.3.md`, `docs/versions/v2.0.4.md`, `docs/versions/v2.1.0.md`.
- **Resumen de `git status --short` (incluyendo este archivo actualizado):**
  - Modificados (`M`):
    - `README.md` (`v2.1.1`, uso `--scope=core`, enlace a `docs/versions/v2.1.1.md`)
    - `package.json` (`version: "2.1.1"`, sin cambios en dependencias)
    - `docs/sync/LATEST_HANDOFF.md`
    - `src/infrastructure/ast/ProjectScannerService.ts`
    - `src/workers/auto.ts`
    - `tests/project-scanner.test.ts`
  - Nuevos (`??`):
    - `docs/versions/v2.1.1.md`
- **Mensaje de commit sugerido:**
  `fix(v2.1.1): filter intra-route Square SDK modules, Next manifests/polyfills and frontend vendor bundles, rescue app pages, fix SequenceExpression unpack and add --scope=core`

## 2. Archivos Modificados / Creados
- **`src/infrastructure/ast/ProjectScannerService.ts`:**
  - Excluyó `*_client-reference-manifest.js` y `.next/server/pages/{_error,_app,_document,404,500}.js` como `framework_runtime`.
  - Añadió regla `readable-stream` (`validateAbortSignal`, `isReadableNodeStream`, `isWritableNodeStream`, `kIsDestroyed`, `kControllerErrorFunction`, `aggregateTwoErrors`, `hideStackFrames`, `ArrayPrototypeIncludes`, `errorOrDestroy`, `undestroy`, `AbortError`, `destroyer`), `react-hook-form`, `@tanstack`, y amplió `square` (`SquareClient`, `SquareEnvironment`, `SquareError`, `SquareVersion`, `BearerAuthProvider`, `core/fetcher`, `core/schemas`, `serialization`).
  - Implementó `detectEmbeddedSdkPackage` + filtro *vendor* intra-ruta en `classifyVendorModule` (omitidos contabilizados en `skippedVendorModules`), protegido por la regla de oro (`isEntryModule`, `callsBusinessModule`, `NextResponse`, `usp_*`, `pool.request()`, `.execute(`, `req.json()`/`await *.json()`, `getServerSession`).
  - En `frontend_react/chunks/`, omite bundles hash de terceros (`^[0-9a-f]{8}-` o `^\d+-` fuera de `/app/`) `> 100 KB` con firmas vendor o sin `/api/` ni `usp_*` como `vendor_dependency`.
  - Protegió `app/**/page.js|layout.js|loading.js|error.js|not-found.js|default.js|template.js` (`isNextAppPageOrLayout`) para que nunca se clasifiquen como `vendor_dependency: 'next'` (se recuperan si tienen negocio o se omiten como `framework_runtime`).
  - Añadió `collectAssignmentExpressionsFromStatements` para desempaquetar `exports.id=...,exports.ids=...,exports.modules={...}` y `a.id=...,a.modules={...}` dentro de `SequenceExpression` minificadas (corrige `shims_omitidos=1` y `sharedChunks[].moduleIds: []`).
  - Separó `apiRoutes` con `type: 'api_route' | 'page_server'`, derivando `route` exclusivamente desde la ruta de archivo (corrige `plaid/page.js` → `/doc/[nu_doc]/plaid` sin `httpMethods: ['POST']`).
  - Recalculó ETA realista (`1.5b` ~`45s`, `granite4` ~`65s`, `7b` ~`260s`, `embed` ~`0.2s`), separando `docsForFastChunks` y `docsForNightlyChunks`, e incorporando `coreEtaEstimate` (`--scope=core`) y `isCoreBusinessFile`.
  - Actualizó `ProjectIndexJson.version` a `'2.1.1'`, cabeceras `recovered/` a `v2.1.1` y tablas de `PROJECT_MAP.md`.
- **`src/workers/auto.ts`:**
  - Añadió `--scope=all|core` (validado en `parseAutoArgs`, default `'all'`), logs de `vendor_intra_ruta`, `api_route`/`page_server`, ETA para `--scope=all` y `--scope=core`, contador `fuera_scope` en ingestión incremental.
  - En `enrichChunkForAuto`, también descarta como `SKIPPED_RUNTIME` (`vendor_dependency`) los módulos intra-ruta marcados en `scan.moduleMap` o `classifyVendorModule` para evitar que pasen a `code_modules_v2`/Ollama.
- **`tests/project-scanner.test.ts`:** ampliado con cobertura para manifiestos, `pages/_error.js`, `6956.js` (`readable-stream`), `6957.js` (`swr`), `aaea2bcf-vendor123.js`, `square/charge/route.js` (5 módulos SDK omitidos intra-ruta, `POST chargeHandler` preservado), `pagar/[invoiceId]/page.js`, `plaid/page.js` (`/doc/[nu_doc]/plaid`), `sharedChunks[390.js].moduleIds: ['41222']`, `shims_omitidos > 1`, coherencia de ETA y `--scope=all|core`.
- **Documentación:** nuevo `docs/versions/v2.1.1.md` (inmutable), `package.json` (`2.1.1`), `README.md` y `docs/sync/LATEST_HANDOFF.md`.

## 3. Decisiones Técnicas y Desviaciones
- **Causa raíz real de `shims_omitidos=1`, `sharedChunks.moduleIds: []` y `plaid/page.js` como `/api/ach/consent`:** `extractRawWebpackModules` solo inspeccionaba `AssignmentExpression` de primer nivel dentro del bloque, ignorando `exports.id=...,exports.ids=...,exports.modules={...}` cuando Next.js/SWC los minifica como `SequenceExpression`. Al fallar el desempaquetado, `390.js`/`1692.js`/`5873.js`/`6956.js` y `plaid/page.js` caían en la rama `else` (sin `moduleIds` ni conteo de shims, y tomando literales `/api/...` de `facts.astRoutes`). Corregido de raíz en `collectAssignmentExpressionsFromStatements` + derivación estricta de `route` desde el path.
- **Protección de módulos `shared` en `--scope=core`:** `isCoreBusinessFile` incluye todo `api_route` y todo `shared` con `storedProcedures.length > 0 || moduleIds.length > 0 || exports.length > 0` (los chunks vendor/polyfill ya quedan filtrados antes).
- **Cero desperdicio en PostgreSQL/Ollama para SDK intra-ruta:** además del filtro en `recovered/`, `auto.ts` cruza cada chunk con `scan.moduleMap` en `enrichChunkForAuto` para omitir los mismos módulos *vendor* intra-ruta antes de encolarlos a `q.embed`.
- **Heurística de módulos DTO/serializer en rutas con SDK embebido:** además de firmas explícitas (`SquareClient`, `SquareError`, `serialization`, `core/schemas`, `core/fetcher`, `BearerAuthProvider`, `ApiError`), clasifica clases/objetos grandes (`>= 600` chars) de serialización/errores dentro de una ruta donde ya se detectó SDK fuerte (`square`/`stripe`/`plaid`), siempre protegidos por la regla de oro.
- **Fixtures del test `6956.js` vs `swr`:** `6956.js` prueba ahora `readable-stream` (como en `epay` real) y se añadió `6957.js` para seguir cubriendo `swr`.

## 4. Resultados Exactos de Verificación
- **`npm run typecheck` (`tsc --noEmit`):** **PASS** (exit code `0`, 0 errores).
- **`npm test` (`node --import tsx --test tests/*.test.ts`):** **PASS** (exit code `0`, `56` tests, `6` suites, `56` pass, `0` fail, `3289.2664 ms`).
  - `AstParserService + AstMetadataExtractor`: 11/11 PASS.
  - `CodeValidatorService`: 14/14 PASS.
  - `OllamaClient payloads (Ollama 0.40.26)`: 18/18 PASS.
  - `ProjectScannerService v2.1.1`: 3/3 PASS.
  - `ingest resolveTargetDir (sin input/input/)`: 1/1 PASS.
  - `runWorker enrutamiento hibrido determinista v2.0.1`: 9/9 PASS.

## 5. 2 Comandos Mínimos para Re-ejecutar en Ubuntu
1. `git checkout feat/v2-benchmarked-stack && git pull && npm run typecheck && npm test`
2. `npm run auto -- /home/admin-ia/home/admin-ia/stanalone/ --project=epay --deterministic-only`
   *(revisar el nuevo `output/epay/PROJECT_MAP.md` verificando el desplome de `square/charge/route.js`, `skippedVendorModules`, `shims_omitidos`, `sharedChunks[390.js].moduleIds`, rescate de `(pages)/` y las nuevas ETAs de `--scope=core` vs `--scope=all` antes de lanzar `--fast-only --scope=core`)*
