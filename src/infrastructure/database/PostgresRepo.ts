// src/infrastructure/database/PostgresRepo.ts
import { Pool } from 'pg';
import pgvector from 'pgvector/pg';
import type { CodeModule, DependencyGraph, ModuleStatus } from '../../domain/CodeModule.ts';

export class PostgresRepo {
  private pool: Pool;

  constructor() {
    this.pool = new Pool({
      host: process.env.PG_HOST || '127.0.0.1',
      port: Number(process.env.PG_PORT || 5432),
      user: process.env.PG_USER || 'postgres',
      password: process.env.PG_PASSWORD,
      database: process.env.PG_DATABASE || 'decompiler_db',
      max: 5, // Pool ligero para no consumir recursos innecesarios
    });

    this.pool.on('connect', async (client) => {
      await pgvector.registerTypes(client);
    });
  }

  async saveIndexedModule(module: CodeModule): Promise<string> {
    const query = `
      INSERT INTO code_modules (
        layer, file_path, chunk_name, raw_ast_code, dependencies, embedding, status
      )
      VALUES ($1, $2, $3, $4, $5, $6, 'INDEXED')
      RETURNING id;
    `;

    const values = [
      module.layer,
      module.filePath,
      module.chunkName,
      module.rawAstCode,
      JSON.stringify(module.dependencies || {}),
      module.embedding ? pgvector.toSql(module.embedding) : null,
    ];

    const res = await this.pool.query(query, values);
    return res.rows[0].id as string;
  }

  async getModuleById(id: string): Promise<CodeModule | null> {
    const res = await this.pool.query('SELECT * FROM code_modules WHERE id = $1', [id]);
    if (res.rows.length === 0) return null;

    const row = res.rows[0];
    return {
      id: row.id,
      layer: row.layer,
      filePath: row.file_path,
      chunkName: row.chunk_name,
      rawAstCode: row.raw_ast_code,
      dependencies: row.dependencies as DependencyGraph,
      reconstructedTs: row.reconstructed_ts,
      documentationMd: row.documentation_md,
      status: row.status as ModuleStatus,
    };
  }

  /**
   * Búsqueda RAG: Recupera los K fragmentos más cercanos semánticamente al módulo actual
   * excluyendo el propio módulo.
   */
  async findSimilarModules(moduleId: string, limit = 3): Promise<Array<{ chunkName: string; filePath: string; summaryCode: string }>> {
    const query = `
      SELECT 
        target.chunk_name,
        target.file_path,
        COALESCE(target.reconstructed_ts, LEFT(target.raw_ast_code, 1200)) AS summary_code
      FROM code_modules target
      JOIN code_modules source ON source.id = $1
      WHERE target.id != $1
        AND target.embedding IS NOT NULL
        AND source.embedding IS NOT NULL
      ORDER BY target.embedding <=> source.embedding ASC
      LIMIT $2;
    `;

    const res = await this.pool.query(query, [moduleId, limit]);
    return res.rows.map((r) => ({
      chunkName: r.chunk_name,
      filePath: r.file_path,
      summaryCode: r.summary_code,
    }));
  }

  async updateStatus(id: string, status: ModuleStatus): Promise<void> {
    await this.pool.query(
      'UPDATE code_modules SET status = $1, updated_at = NOW() WHERE id = $2',
      [status, id]
    );
  }

async saveReconstructionResult(
  id: string,
  typescript: string,
  markdown: string,
  status: ModuleStatus,
  validationReport: object
): Promise<void> {
  const query = `
    UPDATE code_modules
    SET reconstructed_ts = $1,
        documentation_md = $2,
        status = $3,
        validation_report = $4,
        updated_at = NOW()
    WHERE id = $5;
  `;
  await this.pool.query(query, [
    typescript,
    markdown,
    status,
    JSON.stringify(validationReport),
    id,
  ]);
}
  async close(): Promise<void> {
    await this.pool.end();
  }
}
