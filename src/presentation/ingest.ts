// src/presentation/ingest.ts
import 'dotenv/config';
import path from 'node:path';
import type { AppLayer } from '../domain/CodeModule.ts';
import { AstParserService } from '../infrastructure/ast/AstParserService.ts';
import { OllamaClient } from '../infrastructure/ollama/OllamaClient.ts';
import { PostgresRepo } from '../infrastructure/database/PostgresRepo.ts';
import { RabbitMQAdapter } from '../infrastructure/queue/RabbitMQAdapter.ts';
import { IngestPipelineUseCase } from '../application/IngestPipelineUseCase.ts';

async function main() {
  // Uso: node src/presentation/ingest.ts <frontend|backend> <ruta_en_input> [--bundle]
  const layerArg = process.argv[2];
  const folderArg = process.argv[3];
  const isBundle = process.argv.includes('--bundle');

  if (!layerArg || !folderArg || !['frontend', 'backend'].includes(layerArg)) {
    console.error('Uso: node src/presentation/ingest.ts <frontend|backend> <subcarpeta_en_input> [--bundle]');
    process.exit(1);
  }

  const layer: AppLayer = layerArg === 'frontend' ? 'frontend_react' : 'backend_nestjs';
  const inputPath = path.resolve(process.cwd(), 'input', folderArg);

  const astService = new AstParserService();
  const ollama = new OllamaClient();
  const repo = new PostgresRepo();
  const queue = new RabbitMQAdapter();

  const useCase = new IngestPipelineUseCase(astService, ollama, repo, queue);

  try {
    await useCase.execute(inputPath, layer, isBundle);
    console.log('\n[Ingest] Proceso de indexación y encolado finalizado con éxito.');
  } finally {
    await queue.close();
    await repo.close();
  }
}

main().catch((err) => {
  console.error('[Ingest] Error fatal:', err);
  process.exit(1);
})
