// src/infrastructure/ast/AstParserService.ts
import fs from 'node:fs/promises';
import path from 'node:path';
import { webcrack } from 'webcrack';
import * as prettier from 'prettier';
import * as parser from '@babel/parser';
import _traverse from '@babel/traverse';
import _generate from '@babel/generator';

// Compatibilidad ESM/CJS para Babel en Node 24
const traverse = (_traverse as unknown as { default: typeof _traverse }).default || _traverse;
const generate = (_generate as unknown as { default: typeof _generate }).default || _generate;

type BabelNode = Parameters<typeof generate>[0];

export interface ParsedChunk {
  chunkName: string;
  code: string;
}

export class AstParserService {
  private readonly MAX_CHUNK_CHARS = 3200;

  /**
   * Desempaqueta un bundle minificado (React/Webpack) en archivos individuales
   */
  async unpackBundle(bundlePath: string, tempOutDir: string): Promise<string[]> {
    const rawCode = await fs.readFile(bundlePath, 'utf-8');
    await fs.mkdir(tempOutDir, { recursive: true });

    const result = await webcrack(rawCode);
    await result.save(tempOutDir);

    return this.listJsFiles(tempOutDir);
  }


async formatAndChunkFile(filePath: string): Promise<ParsedChunk[]> {
    const rawCode = await fs.readFile(filePath, 'utf-8');

    let formattedCode = rawCode;
    try {
      formattedCode = await prettier.format(rawCode, { parser: 'babel' });
    } catch {
      // Si Prettier falla por sintaxis no estándar, continuamos con el código crudo
    }

    const ast = parser.parse(formattedCode, {
      sourceType: 'unambiguous',
      plugins: ['jsx', 'typescript', 'decorators-legacy'],
    });

    // 1. Limpia patrones de Webpack/minificación en el AST y extrae los imports/requires superiores
    const headerLines = this.normalizeMinifiedAst(ast);
    const headerContext =
      headerLines.length > 0
        ? `// Referencias de módulos del archivo:\n${headerLines.join('\n')}\n\n`
        : '';

    const chunks: ParsedChunk[] = [];
    const baseFileName = path.basename(filePath, path.extname(filePath));

    traverse(ast, {
      FunctionDeclaration: (nodePath) => {
        const name = nodePath.node.id?.name || `anon_fn_${nodePath.node.start}`;
        const code = generate(nodePath.node).code;
        if (code.length > 80) {
          this.pushChunkOrSplit(
            chunks,
            `${baseFileName}::${name}`,
            code,
            nodePath.node.body.body,
            headerContext
          );
        }
        nodePath.skip();
      },
      ClassDeclaration: (nodePath) => {
        const name = nodePath.node.id?.name || `anon_class_${nodePath.node.start}`;
        const code = generate(nodePath.node).code;
        this.pushChunkOrSplit(
          chunks,
          `${baseFileName}::${name}`,
          code,
          nodePath.node.body.body,
          headerContext
        );
        nodePath.skip();
      },
      VariableDeclarator: (nodePath) => {
        const init = nodePath.node.init;
        if (
          init &&
          (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression') &&
          nodePath.parentPath.parent?.type === 'Program'
        ) {
          const id = nodePath.node.id;
          const name = id.type === 'Identifier' ? id.name : `var_fn_${nodePath.node.start}`;
          const code = generate(nodePath.parentPath.node).code;
          if (code.length > 80) {
            const innerNodes = init.body.type === 'BlockStatement' ? init.body.body : [];
            this.pushChunkOrSplit(
              chunks,
              `${baseFileName}::${name}`,
              code,
              innerNodes,
              headerContext
            );
          }
          nodePath.skip();
        }
      },
    });

    if (chunks.length === 0 && formattedCode.trim().length > 50) {
      this.pushChunkOrSplit(
        chunks,
        `${baseFileName}::full_module`,
        formattedCode,
        ast.program.body,
        headerContext
      );
    }

    return chunks;
  }

  private pushChunkOrSplit(
    chunks: ParsedChunk[],
    chunkName: string,
    fullCode: string,
    innerNodes: BabelNode[],
    headerContext = ''
  ): void {
    if (fullCode.length <= this.MAX_CHUNK_CHARS || innerNodes.length <= 1) {
      chunks.push({ chunkName, code: `${headerContext}${fullCode}` });
      return;
    }

    const parts = this.splitAstNodes(innerNodes, this.MAX_CHUNK_CHARS);
    if (parts.length <= 1) {
      chunks.push({ chunkName, code: `${headerContext}${fullCode}` });
      return;
    }

    parts.forEach((partCode, idx) => {
      chunks.push({
        chunkName: `${chunkName}__part${idx + 1}`,
        code: `${headerContext}// Parte ${idx + 1} de ${parts.length} de ${chunkName}\n${partCode}`,
      });
    });
  }


  /**
   * Agrupa sentencias AST consecutivas sin superar maxChars
   */
  private splitAstNodes(nodes: BabelNode[], maxChars: number): string[] {
    const parts: string[] = [];
    let currentBuffer = '';

    for (const node of nodes) {
      const stmtCode = generate(node).code;

      if (currentBuffer.length > 0 && currentBuffer.length + stmtCode.length + 1 > maxChars) {
        parts.push(currentBuffer);
        currentBuffer = stmtCode;
      } else {
        currentBuffer = currentBuffer ? `${currentBuffer}\n${stmtCode}` : stmtCode;
      }
    }

    if (currentBuffer.length > 0) {
      parts.push(currentBuffer);
    }

    return parts;
  }

  private async listJsFiles(dir: string): Promise<string[]> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const files: string[] = [];
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...(await this.listJsFiles(fullPath)));
      } else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) {
        files.push(fullPath);
      }
    }
    return files;
  }

  private normalizeMinifiedAst(ast: ReturnType<typeof parser.parse>): string[] {
    const headerLines: string[] = [];
    let totalHeaderChars = 0;

    traverse(ast, {
      // 1. Captura solo requires/imports cortos de nivel superior (máx. 600 chars en total)
      VariableDeclaration(nodePath) {
        if (nodePath.parentPath.isProgram() && totalHeaderChars < 600) {
          const code = generate(nodePath.node).code;
          if (code.length <= 200 && code.includes('require(')) {
            headerLines.push(code);
            totalHeaderChars += code.length;
          }
        }
      },
      // 2. Convierte `(0, f.d_)()` en `f.d_()`
      CallExpression(nodePath) {
        const callee = nodePath.node.callee;
        if (
          callee.type === 'SequenceExpression' &&
          callee.expressions.length === 2 &&
          callee.expressions[0]?.type === 'NumericLiteral' &&
          callee.expressions[0].value === 0 &&
          callee.expressions[1]
        ) {
          nodePath.node.callee = callee.expressions[1];
        }
      },
      // 3. Separa `b.input(...), b.input(...)` en líneas independientes con `;`
      ExpressionStatement(nodePath) {
        const expr = nodePath.node.expression;
        if (expr.type === 'SequenceExpression') {
          const statements = expr.expressions.map((subExpr) => ({
            type: 'ExpressionStatement' as const,
            expression: subExpr,
          }));
          nodePath.replaceWithMultiple(statements as never[]);
        }
      },
    });

    return headerLines;
  }
}