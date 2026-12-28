// src/workers/assemble.ts
// Ensambla deterministamente __part1, __part2... por parent_chunk_name + part_index,
// valida sintaxis con @babel/parser y escribe candidatos en output/<project>/assembled/.

import fs from 'node:fs/promises';
import path from 'node:path';
import { loadEnv } from '../config/env.ts';
import type { AppLayer } from '../domain/types.ts';
import { PostgresRepoV2, type AssemblyPartRow } from '../infrastructure/database/PostgresRepoV2.ts';
import { CodeValidatorService } from '../infrastructure/validation/CodeValidatorService.ts';

function parseFlagValue(args: string[], prefix: string): string | undefined {
  const match = args.find((a) => a.startsWith(prefix));
  return match ? match.slice(prefix.length) : undefined;
}

function stripGeneratedHeaders(code: string): string {
  return code
    .replace(/^\/\/ Referencias de modulos:\n(?:[^\n]*\n)+\n?/, '')
    .replace(/^\/\/ Parte \d+ de \d+ de [^\n]+\n/, '')
    .trim();
}

export interface AssembledUnit {
  layer: AppLayer;
  filePath: string;
  unitName: string;
  partsReceived: number;
  partsExpected: number | null;
  isComplete: boolean;
  sourceKind: 'reconstructed' | 'mixed' | 'raw_ast';
  syntaxErrors: string[];
  code: string;
}

export function assembleRowsDeterministically(
  rows: AssemblyPartRow[],
  validator: CodeValidatorService
): AssembledUnit[] {
  const groups = new Map<string, AssemblyPartRow[]>();

  for (const row of rows) {
    const unitName = row.parentChunkName ?? row.chunkName;
    const key = `${row.layer}::${row.filePath}::${unitName}`;
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }

  const units: AssembledUnit[] = [];

  for (const [, parts] of groups) {
    const sorted = [...parts].sort((a, b) => (a.partIndex ?? 0) - (b.partIndex ?? 0));
    const sample = sorted[0];
    if (!sample) continue;

    const unitName = sample.parentChunkName ?? sample.chunkName;
    const partsExpected = sample.partTotal;
    const isComplete = partsExpected === null ? true : sorted.length >= partsExpected;

    let reconstructedCount = 0;
    const bodyPieces: string[] = [];

    for (const part of sorted) {
      const candidate =
        part.reconstructedTs && part.reconstructedTs.trim().length > 0
          ? ((reconstructedCount += 1), part.reconstructedTs)
          : part.rawAstCode;
      bodyPieces.push(stripGeneratedHeaders(candidate));
    }

    const sourceKind: AssembledUnit['sourceKind'] =
      reconstructedCount === sorted.length
        ? 'reconstructed'
        : reconstructedCount > 0
          ? 'mixed'
          : 'raw_ast';

    const code = bodyPieces.join('\n\n');
    const syntaxErrors = validator.checkTypeScriptSyntax(
      code,
      sample.layer === 'frontend_react'
    );

    units.push({
      layer: sample.layer,
      filePath: sample.filePath,
      unitName,
      partsReceived: sorted.length,
      partsExpected,
      isComplete,
      sourceKind,
      syntaxErrors,
      code,
    });
  }

  return units;
}

async function main(): Promise<void> {
  const env = loadEnv();
  const args = process.argv.slice(2);
  const projectName = parseFlagValue(args, '--project=') || env.projectName;
  const outRoot = parseFlagValue(args, '--output=') || env.outputDir;

  const repo = new PostgresRepoV2(env.pg);
  const validator = new CodeValidatorService();

  try {
    const rows = await repo.getModulesForAssembly(projectName);
    const units = assembleRowsDeterministically(rows, validator);
    const baseOut = path.resolve(process.cwd(), outRoot, projectName, 'assembled');
    await fs.mkdir(baseOut, { recursive: true });

    let validCount = 0;
    let invalidCount = 0;
    let incompleteCount = 0;

    for (const unit of units) {
      if (!unit.isComplete) incompleteCount += 1;
      if (unit.syntaxErrors.length === 0) validCount += 1;
      else invalidCount += 1;

      const safeUnit = unit.unitName.replace(/[^a-zA-Z0-9_-]/g, '_');
      const targetDir = path.join(baseOut, unit.layer, path.dirname(unit.filePath));
      await fs.mkdir(targetDir, { recursive: true });
      const ext = unit.layer === 'frontend_react' ? '.tsx' : '.ts';
      const header = [
        `// Ensamblado determinista v2.0.0 | proyecto=${projectName} | origen=${unit.filePath}`,
        `// Unidad=${unit.unitName} | partes=${unit.partsReceived}/${unit.partsExpected ?? unit.partsReceived} | fuente=${unit.sourceKind}`,
        unit.syntaxErrors.length > 0
          ? `// ADVERTENCIA sintaxis Babel: ${unit.syntaxErrors.join(' | ')}`
          : '// Validacion sintactica Babel: OK',
        '',
      ].join('\n');

      await fs.writeFile(path.join(targetDir, `${safeUnit}${ext}`), `${header}${unit.code}\n`, 'utf-8');
    }

    const manifest = {
      projectName,
      generatedAt: new Date().toISOString(),
      totalUnits: units.length,
      validUnits: validCount,
      invalidUnits: invalidCount,
      incompleteUnits: incompleteCount,
      units: units.map(({ code: _code, ...meta }) => meta),
    };
    await fs.writeFile(
      path.join(baseOut, 'assembly_manifest.json'),
      JSON.stringify(manifest, null, 2),
      'utf-8'
    );

    console.log(
      `[Assemble v2] Unidades=${units.length} | validas=${validCount} | con_errores=${invalidCount} | incompletas=${incompleteCount} -> ${baseOut}`
    );
  } finally {
    await repo.close();
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]).endsWith(path.join('src', 'workers', 'assemble.ts'));

if (isDirectRun) {
  main().catch((err) => {
    console.error('[Assemble v2] Error fatal:', err);
    process.exit(1);
  });
}
