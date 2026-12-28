// src/workers/ingest.ts
// Uso: npm run ingest -- <subcarpeta_en_input> [--project=epay] [--layer=auto|backend_nextjs|frontend_react|shared] [--bundle] [--force]

import fs from 'node:fs/promises';
import path from 'node:path';
import { loadEnv } from '../config/env.ts';
import { RABBITMQ_TOPOLOGY } from '../config/models.ts';
import type { AppLayer, EmbedTaskMessage } from '../domain/types.ts';
import { AstParserService } from '../infrastructure/ast/AstParserService.ts';
import { PostgresRepoV2 } from '../infrastructure/database/PostgresRepoV2.ts';
import { RabbitMQTopology } from '../infrastructure/queue/RabbitMQTopology.ts';

function parseFlagValue(args: string[], prefix: string): string | undefined {
  const match = args.find((a) => a.startsWith(prefix));
  return match ? match.slice(prefix.length) : undefined;
}

function parseLayerFlag(raw: string | undefined): AppLayer | 'auto' {
  if (!raw || raw === 'auto') return 'auto';
  if (raw === 'backend_nextjs' || raw === 'frontend_react' || raw === 'shared') {
    return raw;
  }
  throw new Error(
    `Valor invalido para --layer="${raw}". Usa: auto | backend_nextjs | frontend_react | shared`
  );
}

async function collectFiles(
  astService: AstParserService,
  dir: string,
  isBundle: boolean
): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '_unpacked' || entry.name === 'node_modules' || entry.name === '.git') {
        continue;
      }
      files.push(...(await collectFiles(astService, fullPath, isBundle)));
      continue;
    }

    const isJs =
      entry.name.endsWith('.js') || entry.name.endsWith('.mjs') || entry.name.endsWith('.cjs');
    const isTsOrJsx =
      entry.name.endsWith('.ts') || entry.name.endsWith('.tsx') || entry.name.endsWith('.jsx');

    if (isBundle && isJs) {
      const unpackDir = path.join(
        dir,
        '_unpacked',
        path.basename(entry.name, path.extname(entry.name))
      );
      console.log(`[Webcrack] Desempaquetando bundle: ${entry.name}`);
      const unpacked = await astService.unpackBundle(fullPath, unpackDir);
      files.push(...unpacked);
    } else if (isJs || isTsOrJsx) {
      files.push(fullPath);
    }
  }

  return files;
}

async function main(): Promise<void> {
  const env = loadEnv();
  const args = process.argv.slice(2);
  const folderArg = args.find((a) => !a.startsWith('--'));

  if (!folderArg) {
    console.error(
      'Uso: npm run ingest -- <subcarpeta_en_input> [--project=epay] [--layer=auto|backend_nextjs|frontend_react|shared] [--bundle] [--force]'
    );
    process.exit(1);
  }

  const projectName = parseFlagValue(args, '--project=') || env.projectName;
  const layer = parseLayerFlag(parseFlagValue(args, '--layer='));
  const isBundle = args.includes('--bundle');
  const force = args.includes('--force');

  const inputBase = path.resolve(process.cwd(), env.inputDir);
  const targetDir = path.resolve(inputBase, folderArg);

  const astService = new AstParserService({ maxChunkChars: env.pipeline.maxChunkChars });
  const repo = new PostgresRepoV2(env.pg);
  const queue = new RabbitMQTopology(env.rabbitmq);

  let totalChunks = 0;
  let skippedRuntime = 0;
  let unchangedChunks = 0;
  let enqueuedChunks = 0;
  let failedChunks = 0;

  try {
    await queue.connect();
    const files = await collectFiles(astService, targetDir, isBundle);
    console.log(
      `[Ingest v2] Proyecto="${projectName}" | Archivos=${files.length} | MAX_CHUNK_CHARS=${env.pipeline.maxChunkChars}`
    );

    for (const filePath of files) {
      const relativePath = path.relative(targetDir, filePath).replace(/\\/g, '/');
      console.log(`\n[AST] Analizando: ${relativePath}`);

      const chunks = await astService.formatAndChunkFile(filePath, relativePath, layer);
      console.log(`[AST] Fragmentos generados: ${chunks.length}`);

      for (const chunk of chunks) {
        totalChunks += 1;
        try {
          const upsert = await repo.upsertAstModule(projectName, chunk);

          if (chunk.status === 'SKIPPED_RUNTIME') {
            skippedRuntime += 1;
            console.log(`  -> [SKIPPED_RUNTIME] ${chunk.chunkName}`);
            continue;
          }

          if (upsert.unchanged && !force) {
            unchangedChunks += 1;
            console.log(`  -> [UNCHANGED] ${chunk.chunkName} (${upsert.status})`);
            continue;
          }

          const message: EmbedTaskMessage = {
            moduleId: upsert.id,
            projectName,
            attempt: 0,
            enqueuedAt: new Date().toISOString(),
          };
          await queue.publish(RABBITMQ_TOPOLOGY.queues.embed.routingKey, message);
          enqueuedChunks += 1;
          console.log(`  -> [QUEUED q.embed] ${chunk.chunkName} (${upsert.id})`);
        } catch (err) {
          failedChunks += 1;
          console.error(`  [ERROR] Fallo procesando ${chunk.chunkName}:`, err);
        }
      }
    }

    console.log(
      `\n[Ingest v2] Resumen: total=${totalChunks}, encolados=${enqueuedChunks}, skipped_runtime=${skippedRuntime}, sin_cambios=${unchangedChunks}, errores=${failedChunks}`
    );
  } finally {
    await queue.close();
    await repo.close();
  }
}

main().catch((err) => {
  console.error('[Ingest v2] Error fatal:', err);
  process.exit(1);
});
