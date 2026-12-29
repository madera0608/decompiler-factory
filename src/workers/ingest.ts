// src/workers/ingest.ts
// Uso: npm run ingest -- <ruta_en_input> [--project=epay] [--layer=auto|backend_nextjs|frontend_react|shared] [--bundle] [--force] [--dry-run]

import fs from 'node:fs/promises';
import path from 'node:path';
import { loadEnv } from '../config/env.ts';
import { RABBITMQ_TOPOLOGY } from '../config/models.ts';
import type { AppLayer, EmbedTaskMessage, ParsedChunkV2 } from '../domain/types.ts';
import { AstMetadataExtractor } from '../infrastructure/ast/AstMetadataExtractor.ts';
import { AstParserService } from '../infrastructure/ast/AstParserService.ts';
import { resolveProjectRoot } from '../infrastructure/ast/ProjectScannerService.ts';
import { PostgresRepoV2 } from '../infrastructure/database/PostgresRepoV2.ts';
import { RabbitMQTopology } from '../infrastructure/queue/RabbitMQTopology.ts';

const KNOWN_RUNTIME_FILENAMES = [
  /^webpack-runtime\.[cm]?js$/i,
  /^webpack-[a-f0-9]+\.[cm]?js$/i,
  /^polyfills-[a-f0-9]+\.[cm]?js$/i,
  /^framework-[a-f0-9]+\.[cm]?js$/i,
  /^main-app-[a-f0-9]+\.[cm]?js$/i,
];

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

/**
 * Resuelve rutas sin duplicar `input/input/`.
 * Soporta ruta absoluta, ruta que inicia con `INPUT_DIR` (`input/foo`, `./input/foo`),
 * o ruta relativa dentro de `INPUT_DIR` (`foo`).
 */
export function resolveTargetDir(
  folderArg: string,
  inputDir: string,
  cwd: string = process.cwd()
): string {
  if (path.isAbsolute(folderArg)) {
    return path.normalize(folderArg);
  }

  const cleanInput = inputDir
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
  const cleanArg = folderArg
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');

  if (cleanInput && (cleanArg === cleanInput || cleanArg.startsWith(`${cleanInput}/`))) {
    return path.resolve(cwd, cleanArg);
  }

  return path.resolve(cwd, cleanInput || 'input', cleanArg);
}

function isPureRuntimeFilename(fileName: string): boolean {
  return KNOWN_RUNTIME_FILENAMES.some((pattern) => pattern.test(fileName));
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
      // NO ignoramos `.next/server/chunks/` porque pueden contener modulos de negocio.
      if (entry.name === '_unpacked' || entry.name === 'node_modules' || entry.name === '.git') {
        continue;
      }
      files.push(...(await collectFiles(astService, fullPath, isBundle)));
      continue;
    }

    if (isPureRuntimeFilename(entry.name)) {
      console.log(`[Skip] Archivo de runtime conocido ignorado: ${entry.name}`);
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

function printDryRunTable(chunks: ParsedChunkV2[]): void {
  const rows = chunks.map((c) => ({
    chunk_name: c.chunkName,
    chars: c.rawAstCode.length,
    est_tokens: c.astMetadata.tokenEstimate,
    status: c.status,
    http_methods: c.astHttpMethods.join(',') || '-',
    sp_count: c.astSqlArtifacts.storedProcedures.length,
    external_chunks: c.astMetadata.externalChunkIds?.join(',') || '-',
    shims_skipped: c.astMetadata.skippedShimCount ?? 0,
    stubs_skipped: c.astMetadata.skippedStubCount ?? 0,
  }));

  console.table(rows);
}

function applyPropagatedHttpMethods(
  chunk: ParsedChunkV2,
  metadataExtractor: AstMetadataExtractor
): ParsedChunkV2 {
  if (!chunk.propagatedHttpMethods || chunk.propagatedHttpMethods.length === 0) {
    return chunk;
  }
  const missing = chunk.propagatedHttpMethods.some((m) => !chunk.astHttpMethods.includes(m));
  if (!missing) {
    return chunk;
  }
  const facts = metadataExtractor.extract(chunk.rawAstCode, {
    filePath: chunk.filePath,
    layer: chunk.layer,
    headerContext: chunk.astMetadata.headerContext,
    isIndivisible: chunk.astMetadata.isIndivisible,
    propagatedHttpMethods: chunk.propagatedHttpMethods,
  });
  return {
    ...chunk,
    astHttpMethods: facts.astHttpMethods,
  };
}

async function main(): Promise<void> {
  const env = loadEnv();
  const args = process.argv.slice(2);
  const folderArg = args.find((a) => !a.startsWith('--'));

  if (!folderArg) {
    console.error(
      'Uso: npm run ingest -- <ruta_en_input> [--project=epay] [--layer=auto|backend_nextjs|frontend_react|shared] [--bundle] [--force] [--dry-run]'
    );
    process.exit(1);
  }

  const projectName = parseFlagValue(args, '--project=') || env.projectName;
  const layer = parseLayerFlag(parseFlagValue(args, '--layer='));
  const isBundle = args.includes('--bundle');
  const force = args.includes('--force');
  const dryRun = args.includes('--dry-run');

  const targetDir = await resolveProjectRoot(folderArg, env.inputDir);
  const metadataExtractor = new AstMetadataExtractor();
  const astService = new AstParserService({
    maxChunkChars: env.pipeline.maxChunkChars,
    metadataExtractor,
  });

  const files = await collectFiles(astService, targetDir, isBundle);
  console.log(
    `[Ingest v2.1.0] Proyecto="${projectName}" | Dir="${targetDir}" | Archivos=${files.length} | MAX_CHUNK_CHARS=${env.pipeline.maxChunkChars} | dryRun=${dryRun}`
  );

  if (dryRun) {
    const allChunks: ParsedChunkV2[] = [];
    for (const filePath of files) {
      const relativePath = path.relative(targetDir, filePath).replace(/\\/g, '/');
      const chunks = (await astService.formatAndChunkFile(filePath, relativePath, layer)).map(
        (chunk) => applyPropagatedHttpMethods(chunk, metadataExtractor)
      );
      allChunks.push(...chunks);
    }
    printDryRunTable(allChunks);
    const skipped = allChunks.filter((c) => c.status === 'SKIPPED_RUNTIME').length;
    console.log(
      `[DryRun] Total chunks=${allChunks.length} | extractables=${allChunks.length - skipped} | skipped_runtime=${skipped} (sin conexion a PG/RabbitMQ)`
    );
    return;
  }

  const repo = new PostgresRepoV2(env.pg);
  const queue = new RabbitMQTopology(env.rabbitmq);

  let totalChunks = 0;
  let skippedRuntime = 0;
  let unchangedChunks = 0;
  let enqueuedChunks = 0;
  let failedChunks = 0;

  try {
    await queue.connect();

    for (const filePath of files) {
      const relativePath = path.relative(targetDir, filePath).replace(/\\/g, '/');
      console.log(`\n[AST] Analizando: ${relativePath}`);

      const chunks = (await astService.formatAndChunkFile(filePath, relativePath, layer)).map(
        (chunk) => applyPropagatedHttpMethods(chunk, metadataExtractor)
      );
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
      `\n[Ingest v2.1.0] Resumen: total=${totalChunks}, encolados=${enqueuedChunks}, skipped_runtime=${skippedRuntime}, sin_cambios=${unchangedChunks}, errores=${failedChunks}`
    );
  } finally {
    await queue.close();
    await repo.close();
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]).endsWith(path.join('src', 'workers', 'ingest.ts'));

if (isDirectRun) {
  main().catch((err) => {
    console.error('[Ingest v2.1.0] Error fatal:', err);
    process.exit(1);
  });
}
