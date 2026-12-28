// src/infrastructure/ast/AstParserService.ts
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { webcrack } from 'webcrack';
import * as prettier from 'prettier';
import * as parser from '@babel/parser';
import _traverse from '@babel/traverse';
import _generate from '@babel/generator';
import type { AppLayer, ParsedChunkV2 } from '../../domain/types.ts';
import { AstMetadataExtractor, type ParsedAst } from './AstMetadataExtractor.ts';

// Compatibilidad ESM/CJS para Babel en Node 24 + tsx
const traverse =
  (_traverse as unknown as { default?: typeof _traverse }).default ?? _traverse;
const generate =
  (_generate as unknown as { default?: typeof _generate }).default ?? _generate;

type BabelNode = Parameters<typeof generate>[0];

interface RawChunkCandidate {
  chunkName: string;
  parentChunkName: string | null;
  partIndex: number | null;
  partTotal: number | null;
  code: string;
  isIndivisible: boolean;
}

export interface AstParserOptions {
  maxChunkChars?: number;
  metadataExtractor?: AstMetadataExtractor;
}

export class AstParserService {
  private readonly maxChunkChars: number;
  private readonly metadataExtractor: AstMetadataExtractor;
  private readonly MAX_HEADER_LINE_CHARS = 200;
  private readonly MAX_HEADER_TOTAL_CHARS = 600;

  constructor(options: AstParserOptions = {}) {
    this.maxChunkChars = options.maxChunkChars ?? 2000;
    this.metadataExtractor = options.metadataExtractor ?? new AstMetadataExtractor();
  }

  /**
   * Desempaqueta un bundle minificado (Webpack/Next.js) en archivos individuales.
   */
  async unpackBundle(bundlePath: string, tempOutDir: string): Promise<string[]> {
    const rawCode = await fs.readFile(bundlePath, 'utf-8');
    await fs.mkdir(tempOutDir, { recursive: true });

    const result = await webcrack(rawCode);
    await result.save(tempOutDir);

    return this.listJsFiles(tempOutDir);
  }

  /**
   * Lee un archivo del disco y ejecuta normalizacion AST + chunking jerarquico + metadatos.
   */
  async formatAndChunkFile(
    filePath: string,
    relativePath?: string,
    explicitLayer?: AppLayer | 'auto'
  ): Promise<ParsedChunkV2[]> {
    const rawCode = await fs.readFile(filePath, 'utf-8');
    const rel = relativePath ?? path.basename(filePath);
    return this.parseCode(rawCode, rel, explicitLayer);
  }

  /**
   * Procesa codigo en memoria (ideal para pruebas unitarias sin disco).
   */
  async parseCode(
    rawCode: string,
    relativeFilePath: string,
    explicitLayer?: AppLayer | 'auto'
  ): Promise<ParsedChunkV2[]> {
    let formattedCode = rawCode;
    try {
      formattedCode = await prettier.format(rawCode, { parser: 'babel' });
    } catch {
      // Si Prettier falla por sintaxis no estandar, continuamos con el codigo crudo
    }

    const ast = parser.parse(formattedCode, {
      sourceType: 'unambiguous',
      plugins: ['jsx', 'typescript', 'decorators-legacy'],
    });

    const { headerContext, hasUseClient, hasUseServer } = this.normalizeMinifiedAst(ast);
    const normalizedFilePath = relativeFilePath.replace(/\\/g, '/');
    const baseFileName = path.basename(normalizedFilePath, path.extname(normalizedFilePath));

    const layer = this.resolveLayer(normalizedFilePath, explicitLayer, hasUseClient, hasUseServer);
    const rawChunks: RawChunkCandidate[] = [];

    const effectiveMax = Math.max(400, this.maxChunkChars - headerContext.length - 64);

    // Nivel 1: funciones/clases/arrow functions de nivel superior (incluyendo exports)
    traverse(ast, {
      FunctionDeclaration: (nodePath) => {
        if (!this.isTopLevelDeclaration(nodePath)) return;
        const name = nodePath.node.id?.name || `anon_fn_${nodePath.node.start ?? 0}`;
        const code = generate(nodePath.node).code;
        if (code.length > 30) {
          this.chunkHierarchically(
            rawChunks,
            `${baseFileName}::${name}`,
            code,
            nodePath.node.body.body,
            headerContext,
            effectiveMax
          );
        }
        nodePath.skip();
      },

      ClassDeclaration: (nodePath) => {
        if (!this.isTopLevelDeclaration(nodePath)) return;
        const name = nodePath.node.id?.name || `anon_class_${nodePath.node.start ?? 0}`;
        const code = generate(nodePath.node).code;
        if (code.length > 30) {
          this.chunkHierarchically(
            rawChunks,
            `${baseFileName}::${name}`,
            code,
            nodePath.node.body.body,
            headerContext,
            effectiveMax
          );
        }
        nodePath.skip();
      },

      VariableDeclarator: (nodePath) => {
        const init = nodePath.node.init;
        if (
          init &&
          (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression') &&
          this.isTopLevelVariable(nodePath)
        ) {
          const id = nodePath.node.id;
          const name = id.type === 'Identifier' ? id.name : `var_fn_${nodePath.node.start ?? 0}`;
          const code = generate(nodePath.parentPath.node).code;
          if (code.length > 30) {
            const innerNodes = init.body.type === 'BlockStatement' ? init.body.body : [];
            this.chunkHierarchically(
              rawChunks,
              `${baseFileName}::${name}`,
              code,
              innerNodes,
              headerContext,
              effectiveMax
            );
          }
          nodePath.skip();
        }
      },
    });

    // Fallback: si el modulo no tiene declaraciones de nivel superior, dividir el programa completo
    if (rawChunks.length === 0 && formattedCode.trim().length > 20) {
      const normalizedProgramCode = generate(ast.program).code;
      this.chunkHierarchically(
        rawChunks,
        `${baseFileName}::full_module`,
        normalizedProgramCode,
        ast.program.body,
        headerContext,
        effectiveMax
      );
    }

    return rawChunks.map((candidate) => {
      const facts = this.metadataExtractor.extract(candidate.code, {
        filePath: normalizedFilePath,
        layer,
        headerContext,
        isIndivisible: candidate.isIndivisible,
        fileHasUseClient: hasUseClient,
        fileHasUseServer: hasUseServer,
      });

      const contentSha256 = createHash('sha256')
        .update(candidate.code, 'utf-8')
        .digest('hex');

      return {
        layer,
        filePath: normalizedFilePath,
        chunkName: candidate.chunkName,
        parentChunkName: candidate.parentChunkName,
        partIndex: candidate.partIndex,
        partTotal: candidate.partTotal,
        contentSha256,
        rawAstCode: candidate.code,
        status: facts.astMetadata.isRuntimeBoilerplate ? 'SKIPPED_RUNTIME' : 'AST_EXTRACTED',
        ...facts,
      };
    });
  }

  private resolveLayer(
    relativePath: string,
    explicitLayer: AppLayer | 'auto' | undefined,
    hasUseClient: boolean,
    hasUseServer: boolean
  ): AppLayer {
    if (explicitLayer && explicitLayer !== 'auto') {
      return explicitLayer;
    }
    if (hasUseClient || relativePath.includes('.next/static/')) {
      return 'frontend_react';
    }
    if (
      hasUseServer ||
      relativePath.includes('.next/server/') ||
      /\/route\.[cm]?[jt]sx?$/i.test(relativePath) ||
      relativePath.startsWith('api/')
    ) {
      return 'backend_nextjs';
    }
    return 'shared';
  }

  private isTopLevelDeclaration(nodePath: {
    parentPath: { isProgram: () => boolean; isExportNamedDeclaration: () => boolean; isExportDefaultDeclaration: () => boolean } | null;
  }): boolean {
    const parent = nodePath.parentPath;
    if (!parent) return false;
    return (
      parent.isProgram() ||
      parent.isExportNamedDeclaration() ||
      parent.isExportDefaultDeclaration()
    );
  }

  private isTopLevelVariable(nodePath: {
    parentPath: {
      parentPath: { isProgram: () => boolean; isExportNamedDeclaration: () => boolean } | null;
    } | null;
  }): boolean {
    const grandParent = nodePath.parentPath?.parentPath;
    if (!grandParent) return false;
    return grandParent.isProgram() || grandParent.isExportNamedDeclaration();
  }

  /**
   * Nivel 1 -> Nivel 2 (sub-funciones con nombre dejando stub) -> Nivel 3 (partes por sentencias completas).
   */
  private chunkHierarchically(
    out: RawChunkCandidate[],
    chunkName: string,
    fullCode: string,
    innerNodes: BabelNode[],
    headerContext: string,
    effectiveMax: number
  ): void {
    const wrappedFull = `${headerContext}${fullCode}`;
    if (fullCode.length <= effectiveMax && wrappedFull.length <= this.maxChunkChars) {
      out.push({
        chunkName,
        parentChunkName: null,
        partIndex: null,
        partTotal: null,
        code: wrappedFull,
        isIndivisible: false,
      });
      return;
    }

    // Nivel 2: intentar extraer sub-funciones internas con nombre dejando un stub en el padre
    const extracted = this.extractNamedInnerFunctions(chunkName, fullCode);
    if (extracted.children.length > 0) {
      const parentCode = extracted.stubbedParentCode;
      if (parentCode.length <= effectiveMax) {
        out.push({
          chunkName,
          parentChunkName: null,
          partIndex: null,
          partTotal: null,
          code: `${headerContext}${parentCode}`,
          isIndivisible: false,
        });
      } else {
        this.splitByStatements(
          out,
          chunkName,
          parentCode,
          this.extractBodyNodesFromCode(parentCode),
          headerContext,
          effectiveMax
        );
      }

      for (const child of extracted.children) {
        this.chunkHierarchically(
          out,
          child.chunkName,
          child.code,
          this.extractBodyNodesFromCode(child.code),
          headerContext,
          effectiveMax
        );
      }
      return;
    }

    // Nivel 3: dividir por sentencias completas del bloque
    this.splitByStatements(out, chunkName, fullCode, innerNodes, headerContext, effectiveMax);
  }

  private extractNamedInnerFunctions(
    parentChunkName: string,
    fullCode: string
  ): { stubbedParentCode: string; children: Array<{ chunkName: string; code: string }> } {
    const children: Array<{ chunkName: string; code: string }> = [];
    let parentAst: ParsedAst;

    try {
      parentAst = parser.parse(fullCode, {
        sourceType: 'unambiguous',
        plugins: ['jsx', 'typescript', 'decorators-legacy'],
      });
    } catch {
      return { stubbedParentCode: fullCode, children: [] };
    }

    const extractAtDepth = (
      nodePath: {
        node: BabelNode;
        depth: number;
        skip: () => void;
        replaceWithSourceString: (src: string) => void;
      },
      childName: string,
      isVarArrow: boolean,
      isAsync: boolean
    ): void => {
      const childCode = generate(nodePath.node).code;
      if (childCode.length < 120) return;

      const qualifiedName = `${parentChunkName}::${childName}`;
      children.push({ chunkName: qualifiedName, code: childCode });

      const asyncPrefix = isAsync ? 'async ' : '';
      if (isVarArrow) {
        nodePath.replaceWithSourceString(
          `${asyncPrefix}() => { /* [EXTRACTED -> ${qualifiedName}] */ }`
        );
      } else {
        nodePath.replaceWithSourceString(
          `${asyncPrefix}function ${childName}() { /* [EXTRACTED -> ${qualifiedName}] */ }`
        );
      }
      nodePath.skip();
    };

    // Identificar el nodo raiz para no extraer la propia funcion padre
    let rootNode: BabelNode | null = null;
    if (parentAst.program.body.length === 1) {
      const first = parentAst.program.body[0] ?? null;
      if (
        first &&
        (first.type === 'ExportNamedDeclaration' || first.type === 'ExportDefaultDeclaration') &&
        first.declaration
      ) {
        rootNode = first.declaration;
      } else {
        rootNode = first;
      }
    }

    traverse(parentAst, {
      FunctionDeclaration(nodePath) {
        if (nodePath.node === rootNode) return;
        const name = nodePath.node.id?.name;
        if (!name) return;
        // Solo extraer sub-funciones directas no triviales
        if (nodePath.getFunctionParent()?.node !== rootNode) return;
        extractAtDepth(
          nodePath as unknown as Parameters<typeof extractAtDepth>[0],
          name,
          false,
          Boolean(nodePath.node.async)
        );
      },

      VariableDeclarator(nodePath) {
        const init = nodePath.node.init;
        if (!init) return;
        if (init.type !== 'ArrowFunctionExpression' && init.type !== 'FunctionExpression') return;
        if (nodePath.node.id.type !== 'Identifier') return;
        // Evitar extraer la declaracion raiz si el padre es `const Parent = () => {}`
        if (
          nodePath.parentPath.node === rootNode ||
          (rootNode?.type === 'VariableDeclaration' && rootNode.declarations.includes(nodePath.node))
        ) {
          return;
        }
        const fnParent = nodePath.getFunctionParent()?.node;
        const isDirectChild =
          fnParent === rootNode ||
          (rootNode?.type === 'VariableDeclaration' &&
            rootNode.declarations[0]?.init === fnParent);
        if (!isDirectChild) return;

        const name = nodePath.node.id.name;
        const childCode = generate(init).code;
        if (childCode.length < 120) return;

        const qualifiedName = `${parentChunkName}::${name}`;
        children.push({
          chunkName: qualifiedName,
          code: `const ${name} = ${childCode};`,
        });
        const asyncPrefix = init.async ? 'async ' : '';
        nodePath.get('init').replaceWithSourceString(
          `${asyncPrefix}() => { /* [EXTRACTED -> ${qualifiedName}] */ }`
        );
        nodePath.skip();
      },
    });

    if (children.length === 0) {
      return { stubbedParentCode: fullCode, children: [] };
    }

    return {
      stubbedParentCode: generate(parentAst.program).code,
      children,
    };
  }

  private extractBodyNodesFromCode(code: string): BabelNode[] {
    try {
      const ast = parser.parse(code, {
        sourceType: 'unambiguous',
        plugins: ['jsx', 'typescript', 'decorators-legacy'],
      });
      const first = ast.program.body[0];
      if (!first) return ast.program.body;
      if (first.type === 'FunctionDeclaration') return first.body.body;
      if (first.type === 'ClassDeclaration') return first.body.body;
      if (
        (first.type === 'ExportNamedDeclaration' || first.type === 'ExportDefaultDeclaration') &&
        first.declaration
      ) {
        if (first.declaration.type === 'FunctionDeclaration') return first.declaration.body.body;
        if (first.declaration.type === 'ClassDeclaration') return first.declaration.body.body;
      }
      if (first.type === 'VariableDeclaration') {
        const init = first.declarations[0]?.init;
        if (
          init &&
          (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression') &&
          init.body.type === 'BlockStatement'
        ) {
          return init.body.body;
        }
      }
      return ast.program.body;
    } catch {
      return [];
    }
  }

  private splitByStatements(
    out: RawChunkCandidate[],
    chunkName: string,
    fullCode: string,
    innerNodes: BabelNode[],
    headerContext: string,
    effectiveMax: number
  ): void {
    if (innerNodes.length <= 1) {
      out.push({
        chunkName,
        parentChunkName: null,
        partIndex: null,
        partTotal: null,
        code: `${headerContext}${fullCode}`,
        isIndivisible: `${headerContext}${fullCode}`.length > this.maxChunkChars,
      });
      return;
    }

    const parts: string[] = [];
    let currentBuffer = '';

    for (const node of innerNodes) {
      const stmtCode = generate(node).code;
      if (currentBuffer.length > 0 && currentBuffer.length + stmtCode.length + 1 > effectiveMax) {
        parts.push(currentBuffer);
        currentBuffer = stmtCode;
      } else {
        currentBuffer = currentBuffer ? `${currentBuffer}\n${stmtCode}` : stmtCode;
      }
    }

    if (currentBuffer.length > 0) {
      parts.push(currentBuffer);
    }

    if (parts.length <= 1) {
      const fullWithHeader = `${headerContext}${fullCode}`;
      out.push({
        chunkName,
        parentChunkName: null,
        partIndex: null,
        partTotal: null,
        code: fullWithHeader,
        isIndivisible: fullWithHeader.length > this.maxChunkChars,
      });
      return;
    }

    parts.forEach((partCode, idx) => {
      const partLabel = `// Parte ${idx + 1} de ${parts.length} de ${chunkName}\n`;
      const combined = `${headerContext}${partLabel}${partCode}`;
      out.push({
        chunkName: `${chunkName}__part${idx + 1}`,
        parentChunkName: chunkName,
        partIndex: idx + 1,
        partTotal: parts.length,
        code: combined,
        isIndivisible: combined.length > this.maxChunkChars,
      });
    });
  }

  /**
   * Normaliza patrones Webpack y captura un `headerContext` acotado (<=200 chars/linea, <=600 chars total).
   */
  private normalizeMinifiedAst(ast: ParsedAst): {
    headerContext: string;
    hasUseClient: boolean;
    hasUseServer: boolean;
  } {
    const headerLines: string[] = [];
    let totalHeaderChars = 0;
    let hasUseClient = false;
    let hasUseServer = false;

    for (const directive of ast.program.directives) {
      if (directive.value.value === 'use client') hasUseClient = true;
      if (directive.value.value === 'use server') hasUseServer = true;
    }

    const pushHeaderLine = (code: string): void => {
      if (code.length > this.MAX_HEADER_LINE_CHARS) return;
      if (totalHeaderChars + code.length + 1 > this.MAX_HEADER_TOTAL_CHARS) return;
      headerLines.push(code);
      totalHeaderChars += code.length + 1;
    };

    traverse(ast, {
      ImportDeclaration(nodePath) {
        if (nodePath.parentPath.isProgram()) {
          pushHeaderLine(generate(nodePath.node).code);
        }
      },

      VariableDeclaration(nodePath) {
        if (nodePath.parentPath.isProgram()) {
          const code = generate(nodePath.node).code;
          if (code.includes('require(')) {
            pushHeaderLine(code);
          }
        }
      },

      // Convierte `(0, f.d_)()` en `f.d_()`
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

      // Separa `b.input(...), b.input(...)` en sentencias independientes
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

    const headerContext =
      headerLines.length > 0
        ? `// Referencias de modulos:\n${headerLines.join('\n')}\n\n`
        : '';

    return { headerContext, hasUseClient, hasUseServer };
  }

  private async listJsFiles(dir: string): Promise<string[]> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const files: string[] = [];
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...(await this.listJsFiles(fullPath)));
      } else if (
        entry.name.endsWith('.js') ||
        entry.name.endsWith('.mjs') ||
        entry.name.endsWith('.cjs')
      ) {
        files.push(fullPath);
      }
    }
    return files;
  }
}
