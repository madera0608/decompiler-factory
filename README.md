# decompiler-factory v2.1.2

Pipeline local de ingeniería inversa AST + RAG + Ollama `0.40.26` multi-modelo para la aplicación **epay** (Next.js `^15.5.12` + React `^19.1.0` compilado en modo standalone, **sin source maps `.map`**).

## Arquitectura v2.0.0

```text
input/ (.next/standalone, .next/server/app/, .next/static/chunks/)
  └─▶ src/workers/ingest.ts (webcrack + prettier + Babel AST + metadatos deterministas)
        ├─ SKIPPED_RUNTIME ──▶ code_modules_v2 (no consume GPU/CPU Ollama)
        └─ AST_EXTRACTED   ──▶ code_modules_v2 ──▶ q.embed (task.embed)
                                                     │
                                         [gpu-slot]  ▼
                                         runWorker --mode=embed (qwen3-embedding:0.6b, /api/embed, 1024 dims)
                                                     │
                                                     ▼
                                         q.triage (task.triage)
                                         [gpu-slot]  ▼
                                         runWorker --mode=triage (qwen3:0.6b, think:false raíz)
                                            ├──▶ q.extract.fast        ──┐
                                            ├──▶ q.docs.architect      ──┼─▶ [cpu-slot] runWorker --mode=day (serial)
                                            └──▶ q.reconstruct.nightly ──┴─▶ [cpu-slot] runWorker --mode=nightly

En espera (v2.0 lista, sin capturas aún):
q.vision.ocr (task.vision.ocr) ──▶ [cpu-slot] runWorker --mode=vision (qwen3.5:2b-q4_K_M, think:false raíz)

Cierre determinista:
code_modules_v2 (__part1, __part2...) ──▶ src/workers/assemble.ts ──▶ output/<proyecto>/assembled/
```

Capas unificadas (`layer`): `'backend_nextjs' | 'frontend_react' | 'shared'`.

## Hardware y Runtime Auditados (Ubuntu 24.04 LTS)

| Recurso | Especificación |
| --- | --- |
| CPU | Intel Core i7-6500U (2 núcleos / 4 hilos) |
| RAM | 12 GB |
| Almacenamiento | SSD 466 GB (~421 GB libres) |
| GPU | NVIDIA GeForce 940M (2 GB VRAM DDR3, Maxwell GM108, CC 5.0, sin Tensor Cores) |
| Driver / CUDA | `555.42.06` / CUDA 12.5 |
| Motor LLM | Ollama nativo `0.40.26` (`prompt_eval_cached_count`, `/api/embed`, `"think": false`) |
| Base de datos | Docker PostgreSQL 17 + `pgvector 0.8.7` (`vector(1024)` + HNSW) |
| Mensajería | Docker RabbitMQ 3-management (`prefetch: 1`, DLX + 7 colas) |
| Gestión / Monitoreo | Portainer, `nvidia-smi`, `nvtop`, Cockpit (`:9090`), Glances (`:61208`) |

## Escuadrón Oficial de Modelos

*(Tiempos medidos en fragmentos ~1,050–1,140 tokens con `num_thread: 4`, `num_ctx: 2048`, `temperature: 0`).*

| Modelo | Rol / Cola | Dispositivo | Candado | Endpoint | Métrica medida | Reglas clave |
| --- | --- | --- | --- | --- | --- | --- |
| `qwen3-embedding:0.6b` | Embeddings (`q.embed`) | GPU 940M | `gpu-slot` | `/api/embed` | `0.140 s` caliente / `2.887 s` frío | 1024 dims, `954/2048 MiB` VRAM, `keep_alive: "1m"` / `0` al liberar |
| `qwen3:0.6b` | Triage (`q.triage`) | GPU 940M | `gpu-slot` | `/api/generate` | `18.90 s` | ~523 MB, `"think": false` en **raíz**, `"format": "json"` |
| `qwen2.5-coder:1.5b` | Reconstrucción rápida (`q.extract.fast`) | CPU/RAM | `cpu-slot` | `/api/generate` | `45.24 s` | `num_gpu: 0`, `num_thread: 4`, `raw_code` (sin `format`), `temperature: 0` |
| `qwen3.5:2b-q4_K_M` | Visión/OCR ES (`q.vision.ocr`, en espera) | CPU/RAM | `cpu-slot` | `/api/generate` | `26.79 s` OCR (`47.22 s` texto) | `num_gpu: 0`, `"think": false` en **raíz**, `num_predict: 250` |
| `granite4:tiny-h` | Arquitecto/Docs (`q.docs.architect`) | CPU/RAM | `cpu-slot` | `/api/generate` | `78.75 s` | `num_gpu: 0`, schema **solo** en `format` (`maxItems`), `num_predict` dinámico `[700..950]` |
| `qwen2.5-coder:7b` | Reconstrucción nocturna (`q.reconstruct.nightly`) | CPU/RAM | `cpu-slot` | `/api/generate` | `179.75 s` | `num_gpu: 0`, `raw_code` (sin `format`), `num_predict` dinámico, 1 reintento `3072/1200` si indivisible |

Modelos retirados: `nomic-embed-text`, `qwen2:7b`, `qwen2:1.5b`, `qwen2:0.5b`, `qwen2.5-coder:3b`, `llama3.2:1b`, `moondream:latest`, `ornith-1.5:9b`, `granite4.2:3b`, `qwen3.5:4b`.

## Topología RabbitMQ (`decompiler.exchange` / `decompiler.dlx`)

| Cola | Routing Key | Worker / Modo | Candado | DLX |
| --- | --- | --- | --- | --- |
| `q.embed` | `task.embed` | `--mode=embed` | `gpu-slot` | `decompiler.dlx` → `task.dead` |
| `q.triage` | `task.triage` | `--mode=triage` | `gpu-slot` | `decompiler.dlx` → `task.dead` |
| `q.extract.fast` | `task.extract.fast` | `--mode=day` (serial) | `cpu-slot` | `decompiler.dlx` → `task.dead` |
| `q.docs.architect` | `task.docs.architect` | `--mode=day` (serial) | `cpu-slot` | `decompiler.dlx` → `task.dead` |
| `q.vision.ocr` | `task.vision.ocr` | `--mode=vision` (en espera) | `cpu-slot` | `decompiler.dlx` → `task.dead` |
| `q.reconstruct.nightly` | `task.reconstruct.nightly` | `--mode=nightly` | `cpu-slot` | `decompiler.dlx` → `task.dead` |
| `q.dlq` | `task.dead` | Inspección manual | — | — |

Todas las colas son durables, consumen con `prefetch(1)` y aplican hasta `QUEUE_MAX_RETRIES=2` reintentos con header `x-retry-count` antes de enviar a `q.dlq`.

## Inicio Rápido (`v2.1.2` Autopilot — 1 comando)

```bash
# 1) Recuperación determinista inmediata (sin LLM, PG ni RabbitMQ): genera recovered/, PROJECT_MAP.md y project_index.json
npm run auto -- /ruta/a/epay-standalone --project=epay --deterministic-only

# 2) Vista previa con clasificación vendor/runtime/BFS y ETAs (core vs all) sin escribir archivos
npm run auto -- /ruta/a/epay-standalone --project=epay --dry-run

# 3) Pipeline rápido focalizado en módulos prioritarios (--only) o en todo el core (--scope=core)
npm run auto -- /ruta/a/epay-standalone --project=epay --fast-only --scope=core --only=390.js,ach/consent,clover/charge

# 4) Pipeline completo con reconstrucción pesada 7b para módulos complejos (+ segunda pasada docs)
npm run auto -- /ruta/a/epay-standalone --project=epay --include-nightly --scope=core
```

*(Flags extra: `--scope=all|core`, `--only=<p1,p2,...>`, `--skip-docs`, `--max-llm-chunks=<N>`, `--reset`, `--help`.)*

## Despliegue Paso a Paso en Ubuntu 24.04 LTS

1. **Actualizar código y dependencias (Node.js v24):**
   ```bash
   git pull && npm install
   ```
2. **Aplicar esquema SQL manualmente (no toca `code_modules` legacy):**
   ```bash
   psql -h 127.0.0.1 -U postgres -d decompiler_db -f sql/002_v2_schema.sql
   ```
3. **Configurar `.env` a partir de `.env.example`:**
   ```bash
   cp .env.example .env
   # Editar PG_PASSWORD y valores de entorno según el host
   ```
4. **Verificar tipos y pruebas unitarias locales:**
   ```bash
   npm run typecheck
   npm test
   ```
5. **Ejecución recomendada (`npm run auto`) o manual por etapas:**
   ```bash
   # Paso recomendado (1 solo comando, reanudable sin --reset):
   npm run auto -- /home/admin-ia/standAlone --project=epay --fast-only

   # Alternativa manual por etapas (si necesitas depurar un archivo o cola puntual):
   npm run ingest -- prueba-api --dry-run
   npm run ingest -- epay/.next/server/app --project=epay --layer=backend_nextjs
   ```
   *(Flags de `ingest`: `--project=<nombre>`, `--layer=auto|backend_nextjs|frontend_react|shared`, `--bundle`, `--force`, `--dry-run`).*
6. **Ejecutar workers respetando candados `gpu-slot` / `cpu-slot`:**
   ```bash
   # GPU 940M (uno a la vez; --exit-when-empty libera candado y descarga el modelo al vaciar la cola)
   npm run worker -- --mode=embed --exit-when-empty
   npm run worker -- --mode=triage --exit-when-empty

   # CPU/RAM (uno a la vez; nunca day + nightly simultáneos)
   npm run worker -- --mode=day --exit-when-empty
   npm run worker -- --mode=nightly --exit-when-empty
   npm run worker -- --mode=vision   # en espera de capturas UI
   ```
7. **Ensamblar candidatos reconstruidos:**
   ```bash
   npm run assemble -- --project=epay
   ```

## Roadmap

- **`v2.2.0` (siguiente hito):** Panel web ligero de observabilidad (consumiendo `project_index.json`, estado de colas, métricas `llm_executions_v2`, tasa de `prompt_eval_cached_count`, alertas de validación y `runtime_locks_v2`) y disparo seguro de modos respetando candados `gpu-slot` / `cpu-slot`.

## Documentación Versionada y Sincronización

- [docs/versions/v1.0.0.md](docs/versions/v1.0.0.md) — Histórico inmutable v1.0.0
- [docs/versions/v1.1.0.md](docs/versions/v1.1.0.md) — Histórico inmutable v1.1.0 (estabilización previa a v2)
- [docs/versions/v2.0.0.md](docs/versions/v2.0.0.md) — Histórico inmutable v2.0.0 (migración base)
- [docs/versions/v2.0.1.md](docs/versions/v2.0.1.md) — Histórico inmutable v2.0.1 (desempaquetador Webpack server, enrutamiento híbrido AST y operación CLI)
- [docs/versions/v2.0.2.md](docs/versions/v2.0.2.md) — Histórico inmutable v2.0.2 (filtro runtime Nivel 2, propagación HTTP al handler y `headerContext` por chunk)
- [docs/versions/v2.0.3.md](docs/versions/v2.0.3.md) — Histórico inmutable v2.0.3 (reconstrucción TS directa `raw_code`, validador AST sustantivo, triage AST-first y encadenado `nightly` → `granite4:tiny-h`)
- [docs/versions/v2.0.4.md](docs/versions/v2.0.4.md) — Histórico inmutable v2.0.4 (aislamiento RAG anti-alucinación, preservación de exports Webpack e higiene de prompts/validador)
- [docs/versions/v2.1.0.md](docs/versions/v2.1.0.md) — Histórico inmutable v2.1.0 (Full-Project Autopilot: escáner global, clasificador vendor, `recovered/`, `PROJECT_MAP.md` y `npm run auto`)
- [docs/versions/v2.1.1.md](docs/versions/v2.1.1.md) — Histórico inmutable v2.1.1 (filtro vendor intra-ruta para `square/charge`, exclusión de manifiestos/polyfills, rescate de `(pages)/`, `SequenceExpression` en Webpack, `--scope=all|core` y ETA real)
- [docs/versions/v2.1.2.md](docs/versions/v2.1.2.md) — Histórico inmutable v2.1.2 (estabilización final `v2.1.x`: poda BFS vendor intra-ruta, filtros `zod`/`next`/`jose`, conteo real de SPs y flag `--only`)
- [docs/sync/LATEST_HANDOFF.md](docs/sync/LATEST_HANDOFF.md) — Reporte mutable de sincronización Gemini ↔ Antigravity
