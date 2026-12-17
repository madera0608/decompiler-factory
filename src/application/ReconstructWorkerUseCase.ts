// src/application/ReconstructWorkerUseCase.ts
import fs from 'node:fs/promises';
import path from 'node:path';
import { OllamaClient } from '../infrastructure/ollama/OllamaClient.ts';
import { PostgresRepo } from '../infrastructure/database/PostgresRepo.ts';
import type { ReconstructJobPayload } from '../infrastructure/queue/RabbitMQAdapter.ts';
import { CodeValidatorService } from '../infrastructure/validation/CodeValidation.ts';

export class ReconstructWorkerUseCase {
  constructor(
    private readonly ollama: OllamaClient,
    private readonly repo: PostgresRepo,
    private readonly validator: CodeValidatorService,
    private readonly outputBaseDir: string,
  ) {}

  async processJob(payload: ReconstructJobPayload): Promise<void> {
    const module = await this.repo.getModuleById(payload.moduleId);
    if (!module) {
      console.warn(`[Worker] Módulo ${payload.moduleId} no encontrado en BD.`);
      return;
    }

    console.log(`\n======================================================`);
    console.log(`[Worker] Iniciando reconstrucción: ${module.chunkName}`);
    console.log(`[Worker] Capa: ${module.layer} | Ruta origen: ${module.filePath}`);
    const startTime = Date.now();

    try {
      // 1. Recuperar contexto semántico (RAG) desde pgvector
      const related = await this.repo.findSimilarModules(module.id!, 2);
      const ragContext =
        related.length > 0
          ? related
              .map(
                (r, idx) =>
                  `--- Módulo Relacionado #${idx + 1} (${r.chunkName} en ${r.filePath}) ---\n${r.summaryCode}`
              )
              .join('\n\n')
          : 'Sin módulos relacionados previos.';

      // 2. Ejecutar qwen2:7b (1.87 tok/s) con protección de memoria
      console.log(`[Worker] Invocando qwen2:7b (esto tomará varios minutos en CPU)...`);

      // const { typescript, markdown } = await this.ollama.reconstructAndDocument(
      //   module.rawAstCode,
      //   ragContext,
      //   module.layer
      // );

      console.log(`[Worker] Paso 1/2: Reconstruyendo TypeScript con qwen2:7b...`);
      const typescript = await this.ollama.reconstructCode(
        module.rawAstCode,
        ragContext,
        module.layer
      );

      const report = this.validator.validate(
        module.rawAstCode,
        typescript,
        module.layer === 'frontend_react'
      );

      console.log(`[Worker] Paso 2/2: Generando documentación técnica en Markdown...`);
      let finalMarkdown = await this.ollama.generateDocumentation(
        typescript,
        ragContext,
        module.layer
      );

      // 3. Persistir en PostgreSQL
    //  const report = this.validator.validate(
    //     module.rawAstCode,
    //     typescript,
    //     module.layer === 'frontend_react'
    //   );

       const finalStatus = report.isValid ? 'COMPLETED' : 'NEEDS_REVIEW';
      // let finalMarkdown = markdown;

      if (!report.isValid) {
        console.warn(`[Validator] ⚠️ Alertas detectadas en ${module.chunkName}:`, report);
        finalMarkdown += `\n\n---\n## ⚠️ Alertas de Validación Automática\n`;
        if (report.syntaxErrors.length > 0) {
          finalMarkdown += `### Errores de Sintaxis TS\n- ${report.syntaxErrors.join('\n- ')}\n`;
        }
        if (report.missingArtifacts.length > 0) {
          finalMarkdown += `### Artefactos Omitidos\n- ${report.missingArtifacts.join('\n- ')}\n`;
        }
      } else {
        console.log(`[Validator] ✅ Sintaxis TS e integridad verificadas al 100%.`);
      }

      await this.repo.saveReconstructionResult(
        module.id!,
        typescript,
        finalMarkdown,
        finalStatus,
        report
      );

      // 4. Exportar archivos físicos a /output
      await this.writeOutputFiles(module.layer, module.filePath, module.chunkName, typescript, finalMarkdown);

      const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
      console.log(`[Worker] COMPLETADO en ${elapsedSec}s -> ${module.chunkName}`);
    } catch (error) {
      console.error(`[Worker] ERROR procesando ${module.chunkName}:`, error);
      await this.repo.updateStatus(module.id!, 'FAILED');
      throw error;
    }
  }

  private async writeOutputFiles(
    layer: string,
    originalRelPath: string,
    chunkName: string,
    tsCode: string,
    mdDoc: string
  ): Promise<void> {
    const safeChunk = chunkName.replace(/[^a-zA-Z0-9_-]/g, '_');
    const targetDir = path.join(this.outputBaseDir, layer, path.dirname(originalRelPath));
    await fs.mkdir(targetDir, { recursive: true });

    const ext = layer === 'frontend_react' ? '.tsx' : '.ts';
    const tsFilePath = path.join(targetDir, `${safeChunk}${ext}`);
    const mdFilePath = path.join(targetDir, `${safeChunk}.md`);

    await fs.writeFile(tsFilePath, tsCode, 'utf-8');
    await fs.writeFile(mdFilePath, mdDoc, 'utf-8');
  }
}
