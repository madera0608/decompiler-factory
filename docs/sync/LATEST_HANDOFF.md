# SINCRONIZACIÓN GEMINI ↔ ANTIGRAVITY — `decompiler-factory` v2.1.2

## 1. Estado de Git
- **Rama actual:** `feat/v2-benchmarked-stack` (sin `git push`).
- **Archivos protegidos e inmutables verificados intactos:** `sql/002_v2_schema.sql`, `package-lock.json`, `src/infrastructure/ollama/OllamaClient.ts`, `src/infrastructure/validation/CodeValidatorService.ts`, `src/infrastructure/queue/RabbitMQTopology.ts`, `src/infrastructure/database/PostgresRepoV2.ts`, `docs/versions/v1.0.0.md`–`v2.1.1.md`.
- **Resumen de `git status --short` (incluyendo este archivo actualizado):**
  - Modificados (`M`):
    - `README.md` (`v2.1.2`, uso `--only=...`, enlace a `docs/versions/v2.1.2.md`)
    - `package.json` (`version: "2.1.2"`, sin cambios en dependencias)
    - `docs/sync/LATEST_HANDOFF.md`
    - `src/infrastructure/ast/ProjectScannerService.ts`
    - `src/workers/auto.ts`
    - `tests/project-scanner.test.ts`
  - Nuevos (`??`):
    - `docs/versions/v2.1.2.md`
- **Commit y tag sugeridos (cierre de `v2.1.x`):**
  - Commit: `fix(v2.1.2): add BFS intra-route vendor pruning, zod/next/jose rules, full SP counting and --only flag`
  - Tag: `git tag -a v2.1.2-stable -m "Stable v2.1.2 Full-Project Autopilot"`

## 2. Archivos Modificados / Creados
- **`src/infrastructure/ast/ProjectScannerService.ts`:**
  - Exportó `pruneUnreachableVendorModules`: en rutas servidor (`route.js`) con SDK embebido (`>= 2` semillas `vendor_dependency` de `square`/`stripe`/`plaid`), ejecuta BFS desde `entryModuleId` sin atravesar nodos semilla vendor; poda módulos inalcanzables que carezcan de marcadores de negocio (`NextResponse`, `usp_*`, `.execute(`, `pool.request()`, `req.json()`/`await *.json()`, `getServerSession`, `callsBusinessModule` o `process.env.*` ajenos a `NODE_ENV`/`DEBUG`/`SQUARE_`/`STRIPE_`/`PLAID_`/`FERN_`), reflejándolos también en `moduleMap` para que `auto.ts` no los encole.
  - En `classifyVendorFile` para `shared/chunks/*.js` sin `NextResponse`/`usp_*`/`.execute(`/ `pool.request(`/`getServerSession`:
    - `>= 10` firmas `zod` (`ZOD_SIGNATURE_RE`) → `vendor_dependency` (`zod`), ignorando menciones sueltas `api/`.
    - `>= 5` refs `next/dist/` (`NEXT_DIST_RE`) → `framework_runtime` (`next`).
    - Archivos mixtos con `mssql` o `next-auth` (como `7025.js`) nunca se descartan enteros: solo se omiten submódulos `jose` puros (`>= 3` firmas `jose` ampliadas sin `mssql`/`next-auth`/SQL/`NextResponse`).
    - No se agregó regla agresiva para `crypto`, preservando `8511.js`.
  - Corrigió la rama `if (fileVendor.isVendor)` en `scanProject` para respetar `fileVendor.skipCategory` (así `9543.js` se registra como `framework_runtime`, no `vendor_dependency`).
  - Amplió `extractModuleQuickFacts` para contar **todos** los literales `.execute("<nombre>")` además de `usp_*`, excluyendo únicamente `sp_prepare`, `sp_execute` y `sp_unprepare` (`SQL_DRIVER_INTERNALS`).
  - Actualizó `ProjectIndexJson.version` a `'2.1.2'`, cabeceras `recovered/` a `v2.1.2` y etiqueta de SPs en `PROJECT_MAP.md`.
- **`src/workers/auto.ts`:**
  - Añadió `--only=<patron1,patron2,...>` (parseado/validado en `parseAutoArgs`, matching substring case-insensitive sobre `filePath` o `chunkName`).
  - En `--deterministic-only` y `--dry-run`, conserva el mapa completo e informa cuántos archivos y chunks coinciden con `--only=...`.
  - En `runIncrementalIngest`, omite los chunks fuera de `--only` (contador `fuera_only`).
  - Actualizó banner, `--help` y logs a `v2.1.2`.
- **`tests/project-scanner.test.ts`:**
  - Amplió el fixture de `390.js` con `.execute("addConvergeDoc")`, `.execute("api_invoice_void")` y `sp_prepare`/`sp_execute`/`sp_unprepare` (validando exclusión de internos del driver).
  - Añadió test BFS intra-ruta (`square/charge/route.js`: `entry` + `helper` conservados; `sdk_root`, `sdk_schema`, `mod_48`, `mod_147` podados como `vendor_dependency: 'square'`).
  - Añadió test `zod` (`3128.js`, `4395.js` con `api/` sueltos), `next/dist` (`9543.js`), `jose` mixto (`7025.js` conserva `mssql`/`next-auth`) y `8511.js` ambiguo (`crypto` conservado).
  - Añadió test de `--only=390.js, ach/consent` y validación de valor vacío.
- **Documentación:** nuevo `docs/versions/v2.1.2.md` (inmutable), `package.json` (`2.1.2`), `README.md` y `docs/sync/LATEST_HANDOFF.md`.

## 3. Decisiones Técnicas y Desviaciones
- **Protección de módulos `process.env.*` durante poda BFS:** `hasCustomBusinessEnvVar` protege cualquier módulo no alcanzable que lea variables de entorno distintas a `NODE_ENV`, `DEBUG`, `SQUARE_*`, `STRIPE_*`, `PLAID_*`, `FERN_*`.
- **Conteo real de `55+` SPs sin romper contrato JSON:** `summary.uniqueStoredProcedures` y `storedProcedures` conservan sus nombres de campo e incluyen ahora tanto `usp_*` como cualquier `.execute("<nombre>")` distinto de `sp_prepare`/`sp_execute`/`sp_unprepare`.
- **Compatibilidad de `5873.js`:** al contener `NextResponse`, `SHARED_BUSINESS_PROTECT_RE` impide descartar el archivo entero; el filtrado por submódulo sigue omitiendo `next/dist`/`pino`/`@opentelemetry` y conservando cualquier módulo con `NextResponse`.

## 4. Resultados Exactos de Verificación
- **`npm run typecheck` (`tsc --noEmit`):** **PASS** (exit code `0`, 0 errores).
- **`npm test` (`node --import tsx --test tests/*.test.ts`):** **PASS** (exit code `0`, `58` tests, `6` suites, `58` pass, `0` fail, `3409.325 ms`).
  - `AstParserService + AstMetadataExtractor`: 11/11 PASS.
  - `CodeValidatorService`: 14/14 PASS.
  - `OllamaClient payloads (Ollama 0.40.26)`: 18/18 PASS.
  - `ProjectScannerService v2.1.1` (suite incluye v2.1.1 + 2 nuevos tests v2.1.2): 5/5 PASS.
  - `ingest resolveTargetDir (sin input/input/)`: 1/1 PASS.
  - `runWorker enrutamiento hibrido determinista v2.0.1`: 9/9 PASS.

## 5. Comandos Mínimos para Ejecutar y Congelar en Ubuntu
1. `git checkout feat/v2-benchmarked-stack && git pull && npm run typecheck && npm test`
2. Validar `epay` completo en determinista (revisar desplome de `square/charge/route.js`, `3128.js`/`4395.js` omitidos como `zod`, `9543.js` como `framework_runtime`, `7025.js` mixto, `8511.js` preservado y `>= 55` SPs únicos):
   `npm run auto -- /home/admin-ia/home/admin-ia/stanalone/ --project=epay --deterministic-only`
3. Congelar versión estable y lanzar prueba focalizada opcional con IA:
   `git tag -a v2.1.2-stable -m "Stable v2.1.2 Full-Project Autopilot"`
   `npm run auto -- /home/admin-ia/home/admin-ia/stanalone/ --project=epay --fast-only --scope=core --only=390.js,ach/consent,clover/charge`
