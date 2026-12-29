# SINCRONIZACIÓN GEMINI ↔ ANTIGRAVITY — `decompiler-factory` v2.0.3

## 1. Estado de Git
- **Rama actual:** `feat/v2-benchmarked-stack` (sin `git push`).
- **Archivos protegidos e inmutables verificados intactos:** `sql/002_v2_schema.sql`, `package-lock.json`, `src/infrastructure/ast/AstParserService.ts`, `src/infrastructure/ast/AstMetadataExtractor.ts`, `docs/versions/v1.0.0.md`, `docs/versions/v1.1.0.md`, `docs/versions/v2.0.0.md`, `docs/versions/v2.0.1.md`, `docs/versions/v2.0.2.md`.
- **Resumen de `git status --short` (incluyendo este archivo actualizado):**
  - Modificados (`M`):
    - `README.md`
    - `package.json` (`version: "2.0.3"`, sin cambios en dependencias)
    - `docs/sync/LATEST_HANDOFF.md`
    - `src/config/models.ts`
    - `src/infrastructure/database/PostgresRepoV2.ts`
    - `src/infrastructure/ollama/OllamaClient.ts`
    - `src/infrastructure/validation/CodeValidatorService.ts`
    - `src/workers/assemble.ts`
    - `src/workers/runWorker.ts`
    - `tests/code-validator.test.ts`
    - `tests/ollama-client.test.ts`
    - `tests/v201-routing-and-cli.test.ts`
  - Nuevos (`??`):
    - `docs/versions/v2.0.3.md`
- **Mensaje de commit sugerido:**
  `fix(v2.0.3): switch qwen2.5-coder reconstruction to raw_code, reject trivial TS stubs, run AST-first triage and chain nightly to granite4`

## 2. Decisión Exacta sobre `extract_fast` (`qwen2.5-coder:1.5b`)
- **Opción elegida (recomendada):** reemplazar en `runWorker.ts --mode=day` la llamada JSON de resumen (`extractFastDeobfuscation`) por **`reconstructFastTypeScript`** en modo **`raw_code`** (`formatMode: 'raw_code'`, sin campo `format`, `num_gpu: 0`, `num_thread: 4`, `temperature: 0`, `num_predict` dinámico con tope `700`).
- **Por qué:** ahorra una llamada LLM adicional, evita que `1.5b` duplique el resumen que `granite4:tiny-h` ya redacta con mejor calidad, y garantiza que **todos** los chunks de negocio (`extract_fast` como `route::entry_42410::x` y `nightly` como `route::mod_29465`) generen `reconstructed_ts` persistido en `code_modules_v2`.
- `extractFastDeobfuscation` se conserva en `OllamaClient` por compatibilidad hacia atrás, pero ya no se invoca en el flujo del worker `day`.

## 3. Archivos Modificados / Creados y Decisiones Técnicas
- **`src/config/models.ts`:** añadió `formatMode: 'json' | 'schema' | 'raw_code' | null` a `ModelProfile`; configuró `fastExtract` y `nightly` en `formatMode: 'raw_code'`, `format: null`; añadió `FIXED_SYSTEM_PROMPTS.fastReconstruct`; reforzó `FIXED_SYSTEM_PROMPTS.nightly` (`e().BigInt/e().VarChar` → `sql.BigInt/sql.VarChar`, `f.d_()` → `getDbPool()`, preservar exports Webpack reales `pq`/`zp`) y `FIXED_SYSTEM_PROMPTS.architect` (prohibición de placeholders/claves como `"description"` y de afirmar `"SQL injection"` sin cuerpo visible, manteniendo el schema exclusivamente en `format`).
- **`src/infrastructure/ollama/OllamaClient.ts`:**
  - Exportó `stripCodeFences` (limpia bloques ```` ```ts ... ``` ```` cerrados o truncados y preámbulos `<= 4` líneas antes de la primera línea real de código) y `buildRawDiagnostics`.
  - Cambió `reconstructHeavyTypeScript` (`qwen2.5-coder:7b`) a `raw_code` sin campo `format` (`executeRawCodeGenerate`), devolviendo `reconstructedTs` limpio (`parsed.summary: ''`, `parsed.preservedNotes: []`) y conservando reintento único `3072/1200` solo ante `done_reason === 'length'` en bloque indivisible.
  - Añadió `reconstructFastTypeScript` (`qwen2.5-coder:1.5b`) en `raw_code`.
  - Actualizó `analyzeAndDocumentArchitect` (`granite4:tiny-h`) para aceptar `reconstructedTs` opcional como apoyo/contraste respetando el presupuesto de `num_ctx: 2048`.
- **`src/infrastructure/validation/CodeValidatorService.ts`:**
  - Blindó `checkTypeScriptSyntax` con `@babel/traverse` para rechazar programas vacíos, programas compuestos solo por `ExpressionStatement` triviales de identificador/literal (ej. `"typescript"`), o sin nodos sustantivos (`FunctionDeclaration`, `VariableDeclaration`, `ClassDeclaration`, `Export*`, `ImportDeclaration`, `ArrowFunctionExpression`, `FunctionExpression`, `CallExpression`, `ReturnStatement`).
  - Añadió `checkMinimumRelativeLength` en `validateReconstruction`: rechaza (`isValid: false`) si origen `> 200` chars y `reconstructedTs < max(40, floor(rawLen * 0.15))`.
- **`src/infrastructure/database/PostgresRepoV2.ts`:** añadió `saveFastReconstruction` y actualizó `saveNightlyReconstruction(id, reconstructedTs, validationReport, status)` para no escribir ni concatenar prosa de `7b` en `documentation_md` (sin tocar el esquema SQL).
- **`src/workers/runWorker.ts`:**
  - Extrajo `evaluateAstOverride(module)` y `processTriageMessage(...)`: en `triage` AST-first, cuando aplica `ast_override` o `SKIPPED_RUNTIME`, **no** se invoca `qwen3:0.6b` (`[Worker:triage] <chunk> -> <route> (ast_override sin LLM)`).
  - En `day`, `q.extract.fast` usa `reconstructFastTypeScript`, persiste `reconstructed_ts` y `validation_report` (con `rawResponseHead`/`rawResponseTail` si `!isValid`) y escala a `q.docs.architect` según `shouldSendToArchitectDocs(mod)`.
  - En `docs_architect`, solo pasa `reconstructedTs` a `granite4:tiny-h` cuando pasa `checkTypeScriptSyntax`, y combina errores previos de reconstrucción con errores LLM de docs mediante `mergeValidationReports`.
  - Extrajo `processNightlyMessage(...)`: solo persiste `reconstructed_ts` + `validation_report` y encadena a `q.docs.architect` cuando `shouldSendToArchitectDocs(mod)` es `true` y aún no existe `documentation_md` (tanto si `valid=true` como si `valid=false`).
- **`src/workers/assemble.ts`:** valida `part.reconstructedTs` con `stripCodeFences` + `CodeValidatorService.checkTypeScriptSyntax` (rechazando `"typescript"` y stubs triviales); si falla, cae a `raw_ast_code` con comentario explícito y `sourceKind: 'raw_ast'`. Preserva y escribe el `.md` real de `granite4:tiny-h` junto al archivo ensamblado. Header actualizado a `v2.0.3`.
- **Nota menor:** `formatReconstructionReport` en `runWorker.ts` y `NIGHTLY_RECONSTRUCT_SCHEMA` en `models.ts` quedaron sin referencias activas (se dejaron sin alterar más archivos innecesariamente; pueden limpiarse en un refactor menor futuro).

## 4. Resultados Exactos de Verificación
- **`npm run typecheck` (`tsc --noEmit`):** **PASS** (exit code `0`, 0 errores).
- **`npm test` (`node --import tsx --test tests/*.test.ts`):** **PASS** (exit code `0`, `44` tests, `5` suites, `44` pass, `0` fail, `11503.6456 ms`).
  - `AstParserService + AstMetadataExtractor`: 11/11 PASS.
  - `CodeValidatorService`: 10/10 PASS (incluye rechazo de `"typescript"`, rechazo `< 15%`, aceptación de `usp_ach_consent_log_create`/`usp_ach_debit_info_tmp_create`, y fallback de `assembleRowsDeterministically` preservando `.md`).
  - `OllamaClient payloads (Ollama 0.40.26)`: 14/14 PASS (incluye `reconstructHeavyTypeScript` y `reconstructFastTypeScript` en `raw_code` sin `format`, `stripCodeFences`, reglas reforzadas de `granite4:tiny-h` e inyección de `reconstructedTs` de apoyo).
  - `ingest resolveTargetDir`: 1/1 PASS.
  - `runWorker enrutamiento hibrido determinista v2.0.1`: 8/8 PASS (incluye triage AST-first con 0 llamadas LLM y encadenado `processNightlyMessage` → `q.docs.architect` sin escribir prosa en `documentation_md`).

## 5. Checklist Post `git pull` en Ubuntu
1. `git checkout feat/v2-benchmarked-stack && git pull`
2. `npm run typecheck && npm test`
3. Limpiar únicamente los resultados LLM previos de los 2 chunks de prueba (`route::entry_42410::x` y `route::mod_29465`) o re-ingestar con `--force`:
   `npm run ingest -- prueba-api --project=epay --layer=backend_nextjs --force`
4. Ejecutar la cadena secuencial con `--exit-when-empty`:
   - `npm run worker -- --mode=embed --exit-when-empty`
   - `npm run worker -- --mode=triage --exit-when-empty` *(verificar log `ast_override sin LLM`, 0 llamadas a `qwen3:0.6b` en esos 2 chunks)*
   - `npm run worker -- --mode=day --exit-when-empty` *(genera `reconstructed_ts` para `::x` con `1.5b raw_code` + `.md` con `granite4:tiny-h`)*
   - `npm run worker -- --mode=nightly --exit-when-empty` *(genera `reconstructed_ts` para `mod_29465` con `7b raw_code` y encadena a `q.docs.architect`)*
   - `npm run worker -- --mode=day --exit-when-empty` *(segunda pasada corta para documentar `mod_29465` con `granite4:tiny-h` usando su nuevo `reconstructed_ts`)*
5. `npm run assemble -- --project=epay`
6. Confirmar en `code_modules_v2` y `output/epay/assembled/`:
   - `route::mod_29465` tiene TypeScript real (`pq`, `zp`, `usp_ach_consent_log_create`, `usp_ach_debit_info_tmp_create`, sin `"typescript"` literal) y `.md` real de `granite4:tiny-h`.
   - `route::entry_42410::x` tiene `reconstructed_ts` real y `.md` sin `"description"` literal ni falsas afirmaciones de SQL injection.
