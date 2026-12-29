// src/infrastructure/validation/CodeValidatorService.ts
// Validacion sintactica 100% con @babel/parser (prohibido `typescript` / ts.transpileModule).

import * as babelParser from '@babel/parser';
import _traverse from '@babel/traverse';
import type {
  DeterministicAstFacts,
  LlmExecutionTelemetry,
  ValidationReportV2,
} from '../../domain/types.ts';

// Compatibilidad ESM/CJS para Babel en Node 24 + tsx
const traverse =
  (_traverse as unknown as { default?: typeof _traverse }).default ?? _traverse;

const TRIVIAL_EXPRESSION_TYPES = new Set([
  'Identifier',
  'StringLiteral',
  'NumericLiteral',
  'BooleanLiteral',
  'NullLiteral',
  'BigIntLiteral',
  'RegExpLiteral',
]);

const SUBSTANTIVE_NODE_TYPES = new Set([
  'FunctionDeclaration',
  'VariableDeclaration',
  'ClassDeclaration',
  'ExportNamedDeclaration',
  'ExportDefaultDeclaration',
  'ImportDeclaration',
  'ArrowFunctionExpression',
  'FunctionExpression',
  'CallExpression',
  'ReturnStatement',
]);

const CORE_PACKAGES = [
  'mssql',
  'stripe',
  'plaid',
  'square',
  'next-auth',
  'zod',
  'jose',
] as const;

function canonicalizeElement(value: unknown): { key: string; isTrivial: boolean } {
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase().replace(/\s+/g, ' ');
    return { key: `s:${normalized}`, isTrivial: normalized.length < 4 };
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return { key: `p:${typeof value}:${String(value)}`, isTrivial: true };
  }
  if (Array.isArray(value)) {
    return { key: `a:${JSON.stringify(value)}`, isTrivial: value.length === 0 };
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const stable: Record<string, unknown> = {};
    for (const k of keys) {
      stable[k] = obj[k];
    }
    return { key: `o:${JSON.stringify(stable)}`, isTrivial: keys.length === 0 };
  }
  return { key: `u:${String(value)}`, isTrivial: true };
}

export class CodeValidatorService {
  /**
   * Valida codigo TS/TSX reconstruido + preservacion AST + rastros minificados + telemetria LLM.
   */
  validateReconstruction(params: {
    rawAstCode: string;
    reconstructedTs: string;
    isReact: boolean;
    astFacts?: DeterministicAstFacts;
    telemetry?: LlmExecutionTelemetry;
    parsedJson?: unknown;
    rawResponseHead?: string | undefined;
    rawResponseTail?: string | undefined;
  }): ValidationReportV2 {
    const syntaxErrors = this.checkTypeScriptSyntax(params.reconstructedTs, params.isReact);
    const lengthError = this.checkMinimumRelativeLength(params.rawAstCode, params.reconstructedTs);
    if (lengthError) {
      syntaxErrors.push(lengthError);
    }
    const missingArtifacts = this.checkPreservedArtifacts(
      params.rawAstCode,
      params.reconstructedTs,
      params.astFacts
    );
    const minifiedTraces = this.detectMinifiedTraces(params.reconstructedTs);

    const llmValidation =
      params.telemetry !== undefined
        ? this.validateLlmResponse(params.telemetry, params.parsedJson)
        : { llmErrors: [], repeatedArrayPaths: [] };

    const warnings: string[] = [];
    if (minifiedTraces.length > 0) {
      warnings.push(...minifiedTraces);
    }

    const isValid =
      syntaxErrors.length === 0 &&
      missingArtifacts.length === 0 &&
      llmValidation.llmErrors.length === 0 &&
      llmValidation.repeatedArrayPaths.length === 0;

    return {
      isValid,
      syntaxErrors,
      missingArtifacts,
      minifiedTraces,
      llmErrors: llmValidation.llmErrors,
      repeatedArrayPaths: llmValidation.repeatedArrayPaths,
      warnings,
      ...(params.rawResponseHead !== undefined ? { rawResponseHead: params.rawResponseHead } : {}),
      ...(params.rawResponseTail !== undefined ? { rawResponseTail: params.rawResponseTail } : {}),
    };
  }

  /**
   * Valida respuestas JSON estructuradas sin reconstruccion de codigo (triage, extract_fast, docs, vision).
   */
  validateStructuredResponse(
    telemetry: LlmExecutionTelemetry,
    parsedJson: unknown,
    rawDiagnostics?: { rawResponseHead?: string | undefined; rawResponseTail?: string | undefined }
  ): ValidationReportV2 {
    const { llmErrors, repeatedArrayPaths } = this.validateLlmResponse(telemetry, parsedJson);

    return {
      isValid: llmErrors.length === 0 && repeatedArrayPaths.length === 0,
      syntaxErrors: [],
      missingArtifacts: [],
      minifiedTraces: [],
      llmErrors,
      repeatedArrayPaths,
      warnings: [],
      ...(rawDiagnostics?.rawResponseHead !== undefined
        ? { rawResponseHead: rawDiagnostics.rawResponseHead }
        : {}),
      ...(rawDiagnostics?.rawResponseTail !== undefined
        ? { rawResponseTail: rawDiagnostics.rawResponseTail }
        : {}),
    };
  }

  /**
   * Validacion sintactica y sustantiva TS/TSX usando unicamente @babel/parser + @babel/traverse.
   * Rechaza programas vacios o triviales (ej. la palabra literal "typescript").
   */
  checkTypeScriptSyntax(code: string, isReact: boolean): string[] {
    const trimmed = code.trim();
    if (!trimmed) {
      return ['Codigo TypeScript vacio'];
    }
    let ast: ReturnType<typeof babelParser.parse>;
    try {
      ast = babelParser.parse(code, {
        sourceType: 'module',
        plugins: isReact ? ['typescript', 'jsx'] : ['typescript'],
      });
    } catch (err: unknown) {
      const parseErr = err as { message?: string; loc?: { line?: number } };
      const line = parseErr.loc?.line ?? 0;
      const message = parseErr.message ?? 'Error de sintaxis TypeScript/TSX';
      return [`Linea ${line}: ${message}`];
    }

    const body = ast.program.body;
    const onlyTrivialStatements =
      body.length === 0 ||
      body.every(
        (stmt) =>
          stmt.type === 'ExpressionStatement' &&
          TRIVIAL_EXPRESSION_TYPES.has(stmt.expression.type)
      );

    if (onlyTrivialStatements) {
      return [
        'Reconstruccion trivial o vacia: solo contiene identificador/literal sin logica real',
      ];
    }

    let hasSubstantiveNode = false;
    traverse(ast, {
      enter(nodePath) {
        if (SUBSTANTIVE_NODE_TYPES.has(nodePath.node.type)) {
          hasSubstantiveNode = true;
          nodePath.stop();
        }
      },
    });

    if (!hasSubstantiveNode) {
      return [
        'Reconstruccion trivial o vacia: sin declaraciones ni llamadas de codigo real',
      ];
    }

    return [];
  }

  /**
   * Detecta truncamiento o resumen indebido cuando el codigo reconstruido es demasiado corto.
   */
  checkMinimumRelativeLength(rawAstCode: string, reconstructedTs: string): string | null {
    const rawLen = rawAstCode.trim().length;
    const tsLen = reconstructedTs.trim().length;
    if (rawLen > 200) {
      const minExpected = Math.max(40, Math.floor(rawLen * 0.15));
      if (tsLen < minExpected) {
        return `Reconstruccion demasiado corta (${tsLen} chars vs origen ${rawLen} chars; minimo esperado ${minExpected})`;
      }
    }
    return null;
  }

  /**
   * Comprueba que la reconstruccion preserve los artefactos deterministas detectados en el AST.
   */
  checkPreservedArtifacts(
    rawCode: string,
    tsCode: string,
    astFacts?: DeterministicAstFacts
  ): string[] {
    const missing: string[] = [];

    // Paquetes core (desde hechos AST si existen + comprobacion directa en origen)
    for (const pkg of CORE_PACKAGES) {
      const inFacts = astFacts?.astLiterals.npmPackages.includes(pkg) ?? false;
      const inRaw = rawCode.includes(pkg);
      if ((inFacts || inRaw) && !tsCode.includes(pkg)) {
        missing.push(`Integracion core omitida: ${pkg}`);
      }
    }

    if (rawCode.includes('NextResponse') && !tsCode.includes('NextResponse')) {
      missing.push('Artefacto omitido: NextResponse');
    }

    // Stored procedures deterministicos
    const storedProcedures = astFacts?.astSqlArtifacts.storedProcedures ?? [];
    for (const sp of storedProcedures) {
      if (!tsCode.toLowerCase().includes(sp.toLowerCase())) {
        missing.push(`Stored procedure omitido: ${sp}`);
      }
    }

    // Verbos SQL
    const rawVerbs =
      astFacts?.astSqlArtifacts.verbs ??
      rawCode.match(/\b(SELECT|INSERT|UPDATE|DELETE|EXEC|EXECUTE)\b/gi) ??
      [];
    if (rawVerbs.length > 0) {
      const hasSqlInTs = /\b(SELECT|INSERT|UPDATE|DELETE|EXEC|EXECUTE|MERGE)\b/i.test(tsCode);
      if (!hasSqlInTs) {
        missing.push('Sentencia SQL presente en origen pero ausente en reconstruccion');
      }
    }

    // Codigos HTTP deterministicos
    const statusSet = new Set<number>(astFacts?.astLiterals.httpStatuses ?? []);
    const statusRegex = /status\s*:\s*(400|401|403|404|409|422|500)/g;
    for (const m of rawCode.matchAll(statusRegex)) {
      const parsed = Number.parseInt(m[1] ?? '', 10);
      if (Number.isFinite(parsed)) statusSet.add(parsed);
    }

    for (const codeNum of [...statusSet].sort((a, b) => a - b)) {
      if (!tsCode.includes(String(codeNum))) {
        missing.push(`Codigo HTTP ${codeNum} omitido`);
      }
    }

    return missing;
  }

  /**
   * Detecta rastros residuales de minificacion (`(0, fn)` o parametros de una letra tipados como `: any`).
   */
  detectMinifiedTraces(tsCode: string): string[] {
    const traces: string[] = [];

    if (/\(\s*0\s*,/.test(tsCode)) {
      traces.push('Rastro Webpack detectado: expresion `(0,`');
    }

    const singleLetterAny = tsCode.match(/[(,]\s*([a-z])\s*:\s*any\b/g);
    if (singleLetterAny && singleLetterAny.length > 0) {
      traces.push(
        `Parametros minificados tipados como any (${singleLetterAny.length}): ${singleLetterAny.slice(0, 3).map((s) => s.trim()).join(', ')}`
      );
    }

    return traces;
  }

  /**
   * Verifica `done_reason === 'stop'` y detecta bucles de elementos duplicados/repetidos en arrays JSON.
   */
  validateLlmResponse(
    telemetry: LlmExecutionTelemetry,
    parsedJson: unknown
  ): { llmErrors: string[]; repeatedArrayPaths: string[] } {
    const llmErrors: string[] = [];

    if (telemetry.doneReason !== 'stop') {
      llmErrors.push(
        `Generacion incompleta: done_reason="${telemetry.doneReason ?? 'null'}" (se requiere "stop")`
      );
    }

    if (telemetry.errorMessage) {
      llmErrors.push(`Error de parseo/LLM: ${telemetry.errorMessage}`);
    }

    const repeatedArrayPaths =
      parsedJson !== null && parsedJson !== undefined
        ? this.detectRepeatedArrayElements(parsedJson)
        : [];

    if (repeatedArrayPaths.length > 0) {
      llmErrors.push(
        `Bucle de elementos repetidos detectado en JSON: ${repeatedArrayPaths.join(', ')}`
      );
    }

    return { llmErrors, repeatedArrayPaths };
  }

  /**
   * Detector generico de bucles LLM en arrays JSON (sin falsos positivos en datos legitimos cortos).
   * - Run consecutivo >= 3 para strings (>=4 chars) u objetos no vacios (>= 4 para primitivas cortas/numeros).
   * - En arrays largos (>= 5 elementos no triviales), marca si un mismo elemento se repite >= 3 veces o ratio unico < 0.5.
   */
  detectRepeatedArrayElements(value: unknown, rootPath = '$'): string[] {
    const flagged: string[] = [];
    const seenObjects = new WeakSet<object>();

    const walk = (node: unknown, currentPath: string): void => {
      if (node === null || node === undefined || typeof node !== 'object') {
        return;
      }
      if (seenObjects.has(node)) {
        return;
      }
      seenObjects.add(node);

      if (Array.isArray(node)) {
        if (node.length >= 3) {
          const canonical = node.map((item) => canonicalizeElement(item));

          // Regla 1: repeticion consecutiva
          let runLength = 1;
          let hitConsecutive = false;
          for (let i = 1; i < canonical.length; i += 1) {
            const prev = canonical[i - 1];
            const curr = canonical[i];
            if (prev && curr && curr.key === prev.key) {
              runLength += 1;
              const threshold = curr.isTrivial ? 4 : 3;
              if (runLength >= threshold) {
                flagged.push(`${currentPath} (repeticion consecutiva x${runLength})`);
                hitConsecutive = true;
                break;
              }
            } else {
              runLength = 1;
            }
          }

          // Regla 2: alta densidad de duplicados en arrays largos (>= 5 no triviales)
          if (!hitConsecutive && node.length >= 5) {
            const nonTrivial = canonical.filter((c) => !c.isTrivial);
            if (nonTrivial.length >= 5) {
              const counts = new Map<string, number>();
              for (const entry of nonTrivial) {
                counts.set(entry.key, (counts.get(entry.key) ?? 0) + 1);
              }
              const maxCount = Math.max(...counts.values());
              const uniqueRatio = counts.size / nonTrivial.length;
              if (maxCount >= 3 || uniqueRatio < 0.5) {
                flagged.push(
                  `${currentPath} (duplicacion anomala: max=${maxCount}, unicos=${counts.size}/${nonTrivial.length})`
                );
              }
            }
          }
        }

        for (let i = 0; i < node.length; i += 1) {
          walk(node[i], `${currentPath}[${i}]`);
        }
        return;
      }

      const record = node as Record<string, unknown>;
      for (const key of Object.keys(record)) {
        walk(record[key], `${currentPath}.${key}`);
      }
    };

    walk(value, rootPath);
    return flagged;
  }
}
