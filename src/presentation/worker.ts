// src/presentation/worker.ts
import 'dotenv/config';
import path from 'node:path';
import { OllamaClient } from '../infrastructure/ollama/OllamaClient.ts';
import { PostgresRepo } from '../infrastructure/database/PostgresRepo.ts';
import { RabbitMQAdapter } from '../infrastructure/queue/RabbitMQAdapter.ts';
import { CodeValidatorService } from '../infrastructure/validation/CodeValidation.ts';
import { ReconstructWorkerUseCase } from '../application/ReconstructWorkerUseCase.ts';

async function main() {
  const outputDir = path.resolve(process.cwd(), 'output');

  const ollama = new OllamaClient();
  const repo = new PostgresRepo();
  const queue = new RabbitMQAdapter();
  const validator = new CodeValidatorService();

  const workerUseCase = new ReconstructWorkerUseCase(ollama, repo, validator, outputDir);

  await queue.connect();
  await queue.consumeSequential(async (payload) => {
    await workerUseCase.processJob(payload);
  });

  // Manejo limpio de cierre (Ctrl+C)
  process.on('SIGINT', async () => {
    console.log('\n[Worker] Deteniendo demonio de forma segura...');
    await queue.close();
    await repo.close();
    process.exit(0);
  });
}

main().catch((err) => {
  console.error('[Worker] Error fatal:', err);
  process.exit(1);
});
