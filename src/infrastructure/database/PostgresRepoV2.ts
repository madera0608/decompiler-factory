// src/infrastructure/database/PostgresRepoV2.ts
// Opera EXCLUSIVAMENTE sobre *_v2 (`code_modules_v2`, `visual_artifacts_v2`, `llm_executions_v2`, `runtime_locks_v2`).
// Usa `pool.query(...)` con async/await secuencial y casteo `$n::vector` para evitar warnings de `client.query()`.

import { Pool } from 'pg';
import pgvector from 'pgvector/pg';
import type { AppEnvConfig } from '../../config/env.ts';
import type {
  ArchitectDocsResult,
  CodeModuleRecordV2,
  FastExtractionResult,
  LlmExecutionTelemetry,
  LockName,
  ModuleStatus,
  ParsedChunkV2,
  RagContextSnippet,
  RuntimeLockRecord,
  TriageResult,
  ValidationReportV2,
  VisualArtifactStatus,
  VisionOcrResult,
} from '../../domain/types.ts';

export interface UpsertModuleResult {
  id: string;
  unchanged: boolean;
  status: ModuleStatus;
}

export interface AssemblyPartRow {
  id: string;
  projectName: string;
  layer: 'backend_nextjs' | 'frontend_react' | 'shared';
  filePath: string;
  chunkName: string;
  parentChunkName: string | null;
  partIndex: number | null;
  partTotal: number | null;
  rawAstCode: string;
  reconstructedTs: string | null;
  documentationMd: string | null;
  status: ModuleStatus;
}

function mapModuleRow(row: Record<string, unknown>): CodeModuleRecordV2 {
  return {
    id: String(row.id),
    projectName: String(row.project_name),
    layer: row.layer as CodeModuleRecordV2['layer'],
    filePath: String(row.file_path),
    chunkName: String(row.chunk_name),
    parentChunkName: (row.parent_chunk_name as string | null) ?? null,
    partIndex: (row.part_index as number | null) ?? null,
    partTotal: (row.part_total as number | null) ?? null,
    contentSha256: String(row.content_sha256),
    rawAstCode: String(row.raw_ast_code),
    astImports: (row.ast_imports as string[]) ?? [],
    astExports: (row.ast_exports as string[]) ?? [],
    astRoutes: (row.ast_routes as string[]) ?? [],
    astHttpMethods: (row.ast_http_methods as string[]) ?? [],
    astReactMeta: row.ast_react_meta as CodeModuleRecordV2['astReactMeta'],
    astSqlArtifacts: row.ast_sql_artifacts as CodeModuleRecordV2['astSqlArtifacts'],
    astLiterals: row.ast_literals as CodeModuleRecordV2['astLiterals'],
    astMetadata: row.ast_metadata as CodeModuleRecordV2['astMetadata'],
    triageResult: (row.triage_result as TriageResult | null) ?? null,
    fastExtraction: (row.fast_extraction as FastExtractionResult | null) ?? null,
    documentationJson: (row.documentation_json as ArchitectDocsResult | null) ?? null,
    documentationMd: (row.documentation_md as string | null) ?? null,
    reconstructedTs: (row.reconstructed_ts as string | null) ?? null,
    validationReport: (row.validation_report as ValidationReportV2 | null) ?? null,
    status: row.status as ModuleStatus,
  };
}

export class PostgresRepoV2 {
  private readonly pool: Pool;

  constructor(pgConfig: AppEnvConfig['pg']) {
    this.pool = new Pool({
      host: pgConfig.host,
      port: pgConfig.port,
      user: pgConfig.user,
      password: pgConfig.password,
      database: pgConfig.database,
      max: pgConfig.max,
    });
  }

  /**
   * Upsert idempotente por (project_name, file_path, chunk_name) respetando `content_sha256`.
   */
  async upsertAstModule(
    projectName: string,
    chunk: ParsedChunkV2
  ): Promise<UpsertModuleResult> {
    const existingRes = await this.pool.query(
      `SELECT id, content_sha256, status
       FROM code_modules_v2
       WHERE project_name = $1 AND file_path = $2 AND chunk_name = $3`,
      [projectName, chunk.filePath, chunk.chunkName]
    );

    const existing = existingRes.rows[0] as
      | { id: string; content_sha256: string; status: ModuleStatus }
      | undefined;

    if (existing && existing.content_sha256 === chunk.contentSha256) {
      await this.pool.query(
        'UPDATE code_modules_v2 SET updated_at = NOW() WHERE id = $1',
        [existing.id]
      );
      return {
        id: existing.id,
        unchanged: true,
        status: existing.status,
      };
    }

    const res = await this.pool.query(
      `INSERT INTO code_modules_v2 (
        project_name, layer, file_path, chunk_name,
        parent_chunk_name, part_index, part_total,
        content_sha256, raw_ast_code,
        ast_imports, ast_exports, ast_routes, ast_http_methods,
        ast_react_meta, ast_sql_artifacts, ast_literals, ast_metadata,
        status
      )
      VALUES (
        $1, $2, $3, $4,
        $5, $6, $7,
        $8, $9,
        $10::jsonb, $11::jsonb, $12::jsonb, $13::jsonb,
        $14::jsonb, $15::jsonb, $16::jsonb, $17::jsonb,
        $18
      )
      ON CONFLICT (project_name, file_path, chunk_name)
      DO UPDATE SET
        layer = EXCLUDED.layer,
        parent_chunk_name = EXCLUDED.parent_chunk_name,
        part_index = EXCLUDED.part_index,
        part_total = EXCLUDED.part_total,
        content_sha256 = EXCLUDED.content_sha256,
        raw_ast_code = EXCLUDED.raw_ast_code,
        ast_imports = EXCLUDED.ast_imports,
        ast_exports = EXCLUDED.ast_exports,
        ast_routes = EXCLUDED.ast_routes,
        ast_http_methods = EXCLUDED.ast_http_methods,
        ast_react_meta = EXCLUDED.ast_react_meta,
        ast_sql_artifacts = EXCLUDED.ast_sql_artifacts,
        ast_literals = EXCLUDED.ast_literals,
        ast_metadata = EXCLUDED.ast_metadata,
        embedding = NULL,
        triage_result = NULL,
        fast_extraction = NULL,
        documentation_json = NULL,
        documentation_md = NULL,
        reconstructed_ts = NULL,
        validation_report = NULL,
        status = EXCLUDED.status,
        updated_at = NOW()
      RETURNING id, status`,
      [
        projectName,
        chunk.layer,
        chunk.filePath,
        chunk.chunkName,
        chunk.parentChunkName,
        chunk.partIndex,
        chunk.partTotal,
        chunk.contentSha256,
        chunk.rawAstCode,
        JSON.stringify(chunk.astImports),
        JSON.stringify(chunk.astExports),
        JSON.stringify(chunk.astRoutes),
        JSON.stringify(chunk.astHttpMethods),
        JSON.stringify(chunk.astReactMeta),
        JSON.stringify(chunk.astSqlArtifacts),
        JSON.stringify(chunk.astLiterals),
        JSON.stringify(chunk.astMetadata),
        chunk.status,
      ]
    );

    const row = res.rows[0] as { id: string; status: ModuleStatus };
    return {
      id: row.id,
      unchanged: false,
      status: row.status,
    };
  }

  async getModuleById(id: string): Promise<CodeModuleRecordV2 | null> {
    const res = await this.pool.query('SELECT * FROM code_modules_v2 WHERE id = $1', [id]);
    const row = res.rows[0] as Record<string, unknown> | undefined;
    return row ? mapModuleRow(row) : null;
  }

  async updateEmbeddingAndIndexed(id: string, embedding: number[]): Promise<void> {
    const sqlVector = pgvector.toSql(embedding);
    await this.pool.query(
      `UPDATE code_modules_v2
       SET embedding = $1::vector,
           status = 'INDEXED',
           updated_at = NOW()
       WHERE id = $2`,
      [sqlVector, id]
    );
  }

  async saveTriageResult(
    id: string,
    triageResult: TriageResult,
    validationReport: ValidationReportV2
  ): Promise<void> {
    await this.pool.query(
      `UPDATE code_modules_v2
       SET triage_result = $1::jsonb,
           validation_report = $2::jsonb,
           status = 'TRIAGED',
           updated_at = NOW()
       WHERE id = $3`,
      [JSON.stringify(triageResult), JSON.stringify(validationReport), id]
    );
  }

  async saveFastExtraction(
    id: string,
    extraction: FastExtractionResult,
    validationReport: ValidationReportV2,
    status: ModuleStatus
  ): Promise<void> {
    await this.pool.query(
      `UPDATE code_modules_v2
       SET fast_extraction = $1::jsonb,
           validation_report = $2::jsonb,
           status = $3,
           updated_at = NOW()
       WHERE id = $4`,
      [JSON.stringify(extraction), JSON.stringify(validationReport), status, id]
    );
  }

  async saveArchitectDocs(
    id: string,
    docsJson: ArchitectDocsResult | null,
    docsMd: string,
    validationReport: ValidationReportV2,
    status: ModuleStatus
  ): Promise<void> {
    await this.pool.query(
      `UPDATE code_modules_v2
       SET documentation_json = $1::jsonb,
           documentation_md = $2,
           validation_report = $3::jsonb,
           status = $4,
           updated_at = NOW()
       WHERE id = $5`,
      [docsJson ? JSON.stringify(docsJson) : null, docsMd, JSON.stringify(validationReport), status, id]
    );
  }

  async saveFastReconstruction(
    id: string,
    reconstructedTs: string,
    validationReport: ValidationReportV2,
    status: ModuleStatus
  ): Promise<void> {
    await this.pool.query(
      `UPDATE code_modules_v2
       SET reconstructed_ts = $1,
           validation_report = $2::jsonb,
           status = $3,
           updated_at = NOW()
       WHERE id = $4`,
      [reconstructedTs, JSON.stringify(validationReport), status, id]
    );
  }

  async saveNightlyReconstruction(
    id: string,
    reconstructedTs: string,
    validationReport: ValidationReportV2,
    status: ModuleStatus
  ): Promise<void> {
    await this.pool.query(
      `UPDATE code_modules_v2
       SET reconstructed_ts = $1,
           validation_report = $2::jsonb,
           status = $3,
           updated_at = NOW()
       WHERE id = $4`,
      [reconstructedTs, JSON.stringify(validationReport), status, id]
    );
  }

  async updateStatus(id: string, status: ModuleStatus): Promise<void> {
    await this.pool.query(
      'UPDATE code_modules_v2 SET status = $1, updated_at = NOW() WHERE id = $2',
      [status, id]
    );
  }

  /**
   * Busqueda RAG coseno vector(1024), acotada a 1-2 extractos cortos para respetar num_ctx: 2048.
   */
  async findSimilarModules(
    moduleId: string,
    projectName: string,
    limit = 2
  ): Promise<RagContextSnippet[]> {
    const safeLimit = Math.max(1, Math.min(2, Math.floor(limit)));
    const res = await this.pool.query(
      `SELECT
        target.id,
        target.chunk_name,
        target.file_path,
        target.layer,
        target.ast_exports,
        COALESCE((target.ast_sql_artifacts->>'usesMssql')::boolean, false) AS uses_mssql,
        COALESCE(target.ast_sql_artifacts->'storedProcedures', '[]'::jsonb) AS stored_procedures,
        COALESCE(LEFT(target.reconstructed_ts, 350), LEFT(target.raw_ast_code, 350)) AS excerpt,
        (target.embedding <=> source.embedding) AS distance
       FROM code_modules_v2 target
       JOIN code_modules_v2 source ON source.id = $1
       WHERE target.id != $1
         AND target.project_name = $2
         AND target.embedding IS NOT NULL
         AND source.embedding IS NOT NULL
       ORDER BY target.embedding <=> source.embedding ASC
       LIMIT $3`,
      [moduleId, projectName, safeLimit]
    );

    return res.rows.map((r) => ({
      id: String(r.id),
      chunkName: String(r.chunk_name),
      filePath: String(r.file_path),
      layer: r.layer as RagContextSnippet['layer'],
      excerpt: String(r.excerpt ?? ''),
      distance: Number(r.distance ?? 1),
      astExports: (r.ast_exports as string[]) ?? [],
      usesMssql: Boolean(r.uses_mssql),
      storedProcedures: (r.stored_procedures as string[]) ?? [],
    }));
  }

  /**
   * Registro obligatorio en `llm_executions_v2` tras cada llamada a Ollama.
   */
  async recordLlmExecution(params: {
    projectName: string;
    moduleId?: string | null;
    visualArtifactId?: string | null;
    queueName: string;
    telemetry: LlmExecutionTelemetry;
  }): Promise<void> {
    const t = params.telemetry;
    await this.pool.query(
      `INSERT INTO llm_executions_v2 (
        project_name, module_id, visual_artifact_id, queue_name,
        model_name, endpoint, task_type, is_retry,
        done_reason, prompt_eval_count, prompt_eval_cached_count, eval_count,
        duration_ms, num_ctx, num_predict, num_gpu,
        status, error_message
      )
      VALUES (
        $1, $2, $3, $4,
        $5, $6, $7, $8,
        $9, $10, $11, $12,
        $13, $14, $15, $16,
        $17, $18
      )`,
      [
        params.projectName,
        params.moduleId ?? null,
        params.visualArtifactId ?? null,
        params.queueName,
        t.modelName,
        t.endpoint,
        t.taskType,
        t.isRetry,
        t.doneReason,
        t.promptEvalCount,
        t.promptEvalCachedCount,
        t.evalCount,
        t.durationMs,
        t.numCtx,
        t.numPredict,
        t.numGpu,
        t.status,
        t.errorMessage,
      ]
    );
  }

  async saveVisualArtifactResult(params: {
    artifactId: string;
    ocrResult: VisionOcrResult | null;
    descriptionMd: string;
    status: VisualArtifactStatus;
  }): Promise<void> {
    await this.pool.query(
      `UPDATE visual_artifacts_v2
       SET ocr_result = $1::jsonb,
           description_md = $2,
           status = $3,
           updated_at = NOW()
       WHERE id = $4`,
      [
        params.ocrResult ? JSON.stringify(params.ocrResult) : null,
        params.descriptionMd,
        params.status,
        params.artifactId,
      ]
    );
  }

  async getModulesForAssembly(projectName: string): Promise<AssemblyPartRow[]> {
    const res = await this.pool.query(
      `SELECT
        id, project_name, layer, file_path, chunk_name,
        parent_chunk_name, part_index, part_total,
        raw_ast_code, reconstructed_ts, documentation_md, status
       FROM code_modules_v2
       WHERE project_name = $1
         AND status != 'SKIPPED_RUNTIME'
       ORDER BY file_path ASC, COALESCE(parent_chunk_name, chunk_name) ASC, COALESCE(part_index, 0) ASC`,
      [projectName]
    );

    return res.rows.map((r) => ({
      id: String(r.id),
      projectName: String(r.project_name),
      layer: r.layer as AssemblyPartRow['layer'],
      filePath: String(r.file_path),
      chunkName: String(r.chunk_name),
      parentChunkName: (r.parent_chunk_name as string | null) ?? null,
      partIndex: (r.part_index as number | null) ?? null,
      partTotal: (r.part_total as number | null) ?? null,
      rawAstCode: String(r.raw_ast_code),
      reconstructedTs: (r.reconstructed_ts as string | null) ?? null,
      documentationMd: (r.documentation_md as string | null) ?? null,
      status: r.status as ModuleStatus,
    }));
  }

  /**
   * Candado atomico con TTL sobre `runtime_locks_v2` (`gpu-slot`, `cpu-slot`).
   */
  async acquireLock(
    lockName: LockName,
    ownerId: string,
    workerMode: string,
    ttlSeconds: number
  ): Promise<RuntimeLockRecord | null> {
    const res = await this.pool.query(
      `INSERT INTO runtime_locks_v2 (lock_name, owner_id, worker_mode, acquired_at, expires_at, updated_at)
       VALUES ($1, $2, $3, NOW(), NOW() + ($4::text || ' seconds')::interval, NOW())
       ON CONFLICT (lock_name) DO UPDATE
         SET owner_id = EXCLUDED.owner_id,
             worker_mode = EXCLUDED.worker_mode,
             acquired_at = NOW(),
             expires_at = EXCLUDED.expires_at,
             updated_at = NOW()
       WHERE runtime_locks_v2.expires_at < NOW()
          OR runtime_locks_v2.owner_id = EXCLUDED.owner_id
       RETURNING lock_name, owner_id, worker_mode, acquired_at, expires_at`,
      [lockName, ownerId, workerMode, String(ttlSeconds)]
    );

    const row = res.rows[0] as
      | {
          lock_name: LockName;
          owner_id: string;
          worker_mode: string;
          acquired_at: Date;
          expires_at: Date;
        }
      | undefined;

    if (!row) return null;

    return {
      lockName: row.lock_name,
      ownerId: row.owner_id,
      workerMode: row.worker_mode,
      acquiredAt: new Date(row.acquired_at).toISOString(),
      expiresAt: new Date(row.expires_at).toISOString(),
    };
  }

  async renewLock(lockName: LockName, ownerId: string, ttlSeconds: number): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE runtime_locks_v2
       SET expires_at = NOW() + ($3::text || ' seconds')::interval,
           updated_at = NOW()
       WHERE lock_name = $1
         AND owner_id = $2`,
      [lockName, ownerId, String(ttlSeconds)]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async releaseLock(lockName: LockName, ownerId: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM runtime_locks_v2
       WHERE lock_name = $1
         AND owner_id = $2`,
      [lockName, ownerId]
    );
  }

  /**
   * Vacia exclusivamente las tablas *_v2 (nunca toca tablas legacy de v1).
   * Invocado unicamente cuando el usuario pasa `--reset` en `npm run auto`.
   */
  async resetV2Tables(): Promise<void> {
    await this.pool.query(
      'TRUNCATE TABLE llm_executions_v2, code_modules_v2, visual_artifacts_v2, runtime_locks_v2;'
    );
  }

  /**
   * Consulta ligera de modulos pendientes para reanudacion incremental en `auto.ts`.
   */
  async getPendingModulesForAuto(
    projectName: string,
    statuses: ModuleStatus[] = [
      'AST_EXTRACTED',
      'INDEXED',
      'TRIAGED',
      'EXTRACT_FAST_DONE',
      'NEEDS_REVIEW',
      'FAILED',
    ]
  ): Promise<
    Array<{
      id: string;
      chunkName: string;
      filePath: string;
      status: ModuleStatus;
      triageRoute: string | null;
      hasDocumentationMd: boolean;
    }>
  > {
    const res = await this.pool.query(
      `SELECT
        id,
        chunk_name,
        file_path,
        status,
        triage_result->>'route' AS triage_route,
        (documentation_md IS NOT NULL AND LENGTH(TRIM(documentation_md)) > 0) AS has_documentation_md
       FROM code_modules_v2
       WHERE project_name = $1
         AND status = ANY($2::text[])
       ORDER BY file_path ASC, chunk_name ASC`,
      [projectName, statuses]
    );

    return res.rows.map((r) => ({
      id: String(r.id),
      chunkName: String(r.chunk_name),
      filePath: String(r.file_path),
      status: r.status as ModuleStatus,
      triageRoute: (r.triage_route as string | null) ?? null,
      hasDocumentationMd: Boolean(r.has_documentation_md),
    }));
  }

  async getProjectStatusCounts(projectName: string): Promise<Record<string, number>> {
    const res = await this.pool.query(
      `SELECT status, COUNT(*)::int AS cnt
       FROM code_modules_v2
       WHERE project_name = $1
       GROUP BY status
       ORDER BY status ASC`,
      [projectName]
    );
    const counts: Record<string, number> = {};
    for (const row of res.rows) {
      counts[String(row.status)] = Number(row.cnt ?? 0);
    }
    return counts;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
