// src/application/IngestPipelineUseCase.ts
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AppLayer } from '../domain/CodeModule.ts';
import { AstParserService } from '../infrastructure/ast/AstParserService.ts';
import { OllamaClient } from '../infrastructure/ollama/OllamaClient.ts';
import { PostgresRepo } from '../infrastructure/database/PostgresRepo.ts';
import { RabbitMQAdapter } from '../infrastructure/queue/RabbitMQAdapter.ts';

export class IngestPipelineUseCase {
  constructor(
    private readonly astService: AstParserService,
    private readonly ollama: OllamaClient,
    private readonly repo: PostgresRepo,
    private readonly queue: RabbitMQAdapter
  ) {}

  async execute(inputDir: string, layer: AppLayer, isMinifiedBundle: boolean): Promise<void> {
    await this.queue.connect();
    const targetFiles = await this.collectTargetFiles(inputDir, isMinifiedBundle);

    console.log(`[Ingest] Encontrados ${targetFiles.length} archivos para procesar en capa: ${layer}`);

    for (const filePath of targetFiles) {
      const relativePath = path.relative(inputDir, filePath);
      console.log(`\n[AST] Analizando archivo: ${relativePath}`);

      const chunks = await this.astService.formatAndChunkFile(filePath);
      console.log(`[AST] Extraídos ${chunks.length} fragmentos atómicos.`);

      for (const chunk of chunks) {
        try {
          console.log(`  -> [1.5B JSON] Extrayendo dependencias de ${chunk.chunkName}...`);
          const dependencies = await this.ollama.extractDependenciesJson(chunk.code);

          console.log(`  -> [Embed] Vectorizando ${chunk.chunkName}...`);
          const textToEmbed = `Archivo: ${relativePath}\nMódulo: ${chunk.chunkName}\nDependencias: ${JSON.stringify(dependencies)}\nCódigo:\n${chunk.code}`;
          const embedding = await this.ollama.generateEmbedding(textToEmbed);

          const moduleId = await this.repo.saveIndexedModule({
            layer,
            filePath: relativePath,
            chunkName: chunk.chunkName,
            rawAstCode: chunk.code,
            dependencies,
            embedding,
            status: 'INDEXED',
          });

          await this.queue.publishJob({ moduleId });
          await this.repo.updateStatus(moduleId, 'QUEUED');
          console.log(`  -> [Queue] Encolado con ID: ${moduleId}`);
        } catch (err) {
          console.error(`  [ERROR] Falló el fragmento ${chunk.chunkName}:`, err);
        }
      }
    }
  }

  private async collectTargetFiles(inputDir: string, isMinifiedBundle: boolean): Promise<string[]> {
    const entries = await fs.readdir(inputDir, { withFileTypes: true });
    const files: string[] = [];

    for (const entry of entries) {
      const fullPath = path.join(inputDir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '_unpacked') continue;
        files.push(...(await this.collectTargetFiles(fullPath, isMinifiedBundle)));
      } else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) {
        if (isMinifiedBundle) {
          const unpackDir = path.join(inputDir, '_unpacked', path.basename(entry.name, '.js'));
          console.log(`[Webcrack] Desempaquetando bundle: ${entry.name}...`);
          const unpacked = await this.astService.unpackBundle(fullPath, unpackDir);
          files.push(...unpacked);
        } else {
          files.push(fullPath);
        }
      }
    }
    return files;
  }
}
