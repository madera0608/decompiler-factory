# SINCRONIZACIÓN GEMINI ↔ ANTIGRAVITY — `decompiler-factory` v2.0.4

## 1. Estado de Git
- **Rama actual:** `feat/v2-benchmarked-stack` (sin `git push`).
- **Archivos protegidos e inmutables verificados intactos:** `sql/002_v2_schema.sql`, `package-lock.json`, `src/infrastructure/ast/AstParserService.ts`, `src/infrastructure/ast/AstMetadataExtractor.ts`, `docs/versions/v1.0.0.md`, `docs/versions/v1.1.0.md`, `docs/versions/v2.0.0.md`, `docs/versions/v2.0.1.md`, `docs/versions/v2.0.2.md`, `docs/versions/v2.0.3.md`.
- **Resumen de `git status --short` (incluyendo este archivo actualizado):**
  - Modificados (`M`):
    - `README.md` (encabezado `v2.0.4`, enlace a `docs/versions/v2.0.4.md` y rango `num_predict` `[700..950]` para `granite4:tiny-h`)
    - `package.json` (`version: "2.0.4"`, sin cambios en dependencias)
    - `docs/sync/LATEST_HANDOFF.md`
    - `src/config/models.ts`
    - `src/domain/types.ts`
    - `src/infrastructure/database/PostgresRepoV2.ts`
    - `src/infrastructure/ollama/OllamaClient.ts`
    - `src/infrastructure/validation/CodeValidatorService.ts`
    - `src/workers/assemble.ts`
    - `src/workers/runWorker.ts`
    - `tests/ast-pipeline.test.ts`
    - `tests/code-validator.test.ts`
    - `tests/ollama-client.test.ts`
    - `tests/v201-routing-and-cli.test.ts`
  - Nuevos (`??`):
    - `docs/versions/v2.0.4.md`
- **Mensaje de commit sugerido:**
  `fix(v2.0.4): isolate RAG in code reconstruction, enforce Webpack export preservation, harden placeholder/stub validator and always emit .ts`

## 2. Archivos Modificados / Creados
- **`src/domain/types.ts`:** añadió campos opcionales `astExports?: string[]`, `usesMssql?: boolean`, `storedProcedures?: string[]` a `RagContextSnippet`.
- **`src/config/models.ts`:** eliminó `NIGHTLY_RECONSTRUCT_SCHEMA` (código muerto); generalizó `FIXED_SYSTEM_PROMPTS.{fastReconstruct,nightly,architect}` eliminando literales específicos `pq`, `zp` y `f.d_()`; añadió reglas anti-stub, anti-placeholder, preservación genérica `<rt>.d(exports, { alias: () => fn })`, imports `sql`/`NextRequest`, separación de expresiones con coma y regla en `architect` para no afirmar `"SQL injection"` si el resumen de vecinos confirma stored procedures parametrizados; actualizó `MODEL_PROFILES.nightly.notes`.
- **`src/infrastructure/database/PostgresRepoV2.ts`:** amplió `findSimilarModules` para devolver `astExports`, `usesMssql` y `storedProcedures` (sin tocar el esquema SQL).
- **`src/infrastructure/ollama/OllamaClient.ts`:**
  - Sustituyó el contexto RAG de código por `formatArchitectRagSummary` (1 línea determinista por vecino, sin código fuente de otros chunks).
  - Aisló por completo `reconstructFastTypeScript` (`1.5b`) y `reconstructHeavyTypeScript` (`7b`) de cualquier snippet RAG.
  - En `analyzeAndDocumentArchitect` (`granite4:tiny-h`), recortó `reconstructedTs` de apoyo a `<= 1600` chars y limitó el presupuesto del prompt a `Math.min(1150, Math.max(512, this.defaultNumCtx - 700 - 64))`, elevando el piso dinámico de `num_predict` a `700` (`[700..950]`).
- **`src/infrastructure/validation/CodeValidatorService.ts`:**
  - Añadió preservación de `ast_exports` reales (excluyendo `handler`, `routeModule`, `patchFetch`, `serverHooks`, `workAsyncStorage`, `workUnitAsyncStorage`, `default`) en `checkPreservedArtifacts` (4.º parámetro opcional `isReact = false`) → `missingArtifacts` e `isValid: false`.
  - Añadió `detectHallucinatedPlaceholdersAndStubs` para detectar cadenas ficticias (`some_account_id`, `some bank`, `1234567890123456`, `123456789`, `example.com`, `your_api_key`, `dummy_`, `placeholder`) ausentes en `raw_ast_code` y funciones extra declaradas (`tsFns.size > rawFns.size`, excluyendo `__df_partial__`, `getDbPool`, `getSqlPool`) → `llmErrors` y `warnings` (`isValid: false`).
  - Añadió `checkRequiredImports` (`sql.*` sin `import sql from "mssql"`, tipo `NextRequest` sin import desde `"next/server"`) → `warnings` (no bloqueantes).
- **`src/workers/runWorker.ts`:** eliminó `formatReconstructionReport` (código muerto); añadió `buildFallbackTsContent`; garantizó escritura de `.ts` tanto en `runDayMode` (`q.extract.fast`) como en `processNightlyMessage` (reconstruido válido si pasa Babel o fallback comentado a `raw_ast_code`); dejó de invocar `findSimilarModules` en `processNightlyMessage` (propiedad opcional en `deps.repo`).
- **`src/workers/assemble.ts`:** actualizó encabezado/logs a `v2.0.4`, imprime por archivo `[Assemble v2.0.4] <relOutFile> (<unitName>) -> sourceKind=<kind> valid=<bool>` y guarda `outputFile` junto a `sourceKind` en `assembly_manifest.json`.
- **Tests:** `tests/ast-pipeline.test.ts` (+aserciones `pq`/`zp`), `tests/code-validator.test.ts` (+4 tests v2.0.4 y ajuste `astExports: ['pq', 'zp']` / `astHttpMethods: []` en el fixture v2.0.3 de `pq`/`zp`), `tests/ollama-client.test.ts` (+3 tests v2.0.4), `tests/v201-routing-and-cli.test.ts` (mock de `findSimilarModules` lanza error si `processNightlyMessage` intenta consultarlo).
- **Documentación:** nuevo `docs/versions/v2.0.4.md` (inmutable), `README.md` y `docs/sync/LATEST_HANDOFF.md`.

## 3. Decisiones Técnicas y Desviaciones
- **Por qué faltó `output/epay/backend_nextjs/ach/consent/route__entry_42410__x.ts` en v2.0.3:** en `runWorker.ts`, `runDayMode` (`q.extract.fast`) solo llamaba a `writeCandidateFiles` cuando `checkTypeScriptSyntax(reconstructedTs)` devolvía `[]`; al fallar Babel sobre `async function v.pq`, omitió el `.ts` mientras `q.docs.architect` escribía únicamente el `.md` (`code = null`). Además, `assemble.ts` escribe bajo `output/<proyecto>/assembled/`, no en `output/<proyecto>/backend_nextjs/`. Desde v2.0.4 tanto `runWorker.ts` como `assemble.ts` emiten siempre `.ts` (reconstruido válido o fallback comentado a `raw_ast_code`).
- **Aislamiento RAG estricto en reconstrucción:** se optó por **no** inyectar ni siquiera resúmenes de 1 línea de vecinos en `reconstructFastTypeScript` (`1.5b`) y `reconstructHeavyTypeScript` (`7b`) para eliminar cualquier contaminación cruzada; `processNightlyMessage` ni siquiera consulta `findSimilarModules`.
- **Imports requeridos (`sql` / `NextRequest`) no bloqueantes:** se reportan en `validation_report.warnings` sin invalidar `isValid`, para evitar descartar reconstrucciones correctas cuando únicamente falta el `import` de cabecera.
- **`AstMetadataExtractor.ts` sin cambios:** ya capturaba los alias exportados Webpack (`pq`, `zp`) desde `<rt>.d(exports, { pq: () => g, zp: () => h })`; no se tocó código y se cubrió con aserciones en `tests/ast-pipeline.test.ts`.
- **Ajuste detectado durante verificación de tests:** el test existente `v2.0.3: acepta reconstruccion real con usp_ach_consent_log_create y usp_ach_debit_info_tmp_create` reutilizaba `sqlAstFacts()` con `astExports: ['POST']` por defecto, lo que disparó correctamente el nuevo check de v2.0.4 (`Export real omitido: POST`). Se corrigió el fixture a `facts.astExports = ['pq', 'zp']` y `facts.astHttpMethods = []`.
- **Nota menor de comentario:** en `src/config/models.ts`, `MODEL_PROFILES.architect.notes` aún muestra `[500..950]`, mientras que la lógica real en `OllamaClient.ts` y la tabla de `README.md` ya reflejan `[700..950]`.

## 4. Resultados Exactos de Verificación
- **`npm run typecheck` (`tsc --noEmit`):** **PASS** (exit code `0`, 0 errores).
- **`npm test` (`node --import tsx --test tests/*.test.ts`):** **PASS** (exit code `0`, `51` tests, `5` suites, `51` pass, `0` fail, `2639.0863 ms`).
  - `AstParserService + AstMetadataExtractor`: 11/11 PASS (incluye `pq` y `zp` en `ast_exports`).
  - `CodeValidatorService`: 14/14 PASS (incluye rechazo de exports perdidos `pq`/`zp`, placeholders inventados, función extra inventada y warning de `sql.*` sin `import sql from "mssql"`).
  - `OllamaClient payloads (Ollama 0.40.26)`: 17/17 PASS (incluye ausencia de `pq`/`zp`/`f.d_()` en `FIXED_SYSTEM_PROMPTS`, aislamiento RAG en `1.5b`/`7b` y recorte + resumen compacto de vecinos con `num_predict >= 700` en `granite4:tiny-h`).
  - `ingest resolveTargetDir (sin input/input/)`: 1/1 PASS.
  - `runWorker enrutamiento hibrido determinista v2.0.1`: 8/8 PASS (incluye verificación de que `processNightlyMessage` no invoca `findSimilarModules`).

## 5. Checklist Post `git pull` en Ubuntu
1. `git checkout feat/v2-benchmarked-stack && git pull`
2. `npm run typecheck && npm test`
3. Re-ingestar los chunks de prueba con `--force`:
   `npm run ingest -- prueba-api --project=epay --layer=backend_nextjs --force`
4. Ejecutar la cadena secuencial con `--exit-when-empty`:
   - `npm run worker -- --mode=embed --exit-when-empty`
   - `npm run worker -- --mode=triage --exit-when-empty`
   - `npm run worker -- --mode=day --exit-when-empty`
   - `npm run worker -- --mode=nightly --exit-when-empty`
   - `npm run worker -- --mode=day --exit-when-empty`
5. `npm run assemble -- --project=epay`
6. Verificar en `code_modules_v2`, `output/epay/backend_nextjs/` y `output/epay/assembled/`:
   - `route::mod_29465` conserva exports `pq` y `zp`, no mezcla `async function x` ni datos ficticios (`some_account_id`, `Some Bank`, `123456789`), e incluye `import sql from "mssql"` (o al menos no genera warning de import ausente).
   - `route__entry_42410__x.ts` existe tanto en `output/epay/backend_nextjs/...` como en `output/epay/assembled/...`, con `sourceKind` registrado en consola y en `assembly_manifest.json`.
   - `granite4:tiny-h` mantiene `prompt_eval_count <= ~1,150` y `num_predict >= 700`, y aprovecha el resumen determinista de vecinos (`usp_ach_consent_log_create`, `usp_ach_debit_info_tmp_create`) para no reportar falsos positivos de `"SQL injection"`.
