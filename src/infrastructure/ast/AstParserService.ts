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
import {
  AstMetadataExtractor,
  type ParsedAst,
  type WebpackChunkMetadata,
} from './AstMetadataExtractor.ts';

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
  headerContext: string;
  isIndivisible: boolean;
  extraRequires?: string[];
  forceRuntimeBoilerplate?: boolean;
  webpackMeta?: WebpackChunkMetadata;
}

interface ExtractedWebpackBundle {
  webpackChunkId: number | string | null;
  externalChunkIds: number[];
  entryModuleId: number | string | null;
  skippedShimCount: number;
  skippedStubCount: number;
  moduleRequireMap: Map<string, string>;
  realModules: Array<{
    moduleId: number | string;
    requireParamName: string | null;
    fnNode: BabelNode;
    bodyNodes: BabelNode[];
    bodyCode: string;
  }>;
}

export interface AstParserOptions {
  maxChunkChars?: number;
  metadataExtractor?: AstMetadataExtractor;
}

function getLiteralModuleId(node: { type: string; value?: unknown; name?: string }): number | string | null {
  if (node.type === 'NumericLiteral' && typeof node.value === 'number') {
    return node.value;
  }
  if (node.type === 'StringLiteral' && typeof node.value === 'string') {
    return node.value;
  }
  if (node.type === 'Identifier' && typeof node.name === 'string') {
    return node.name;
  }
  return null;
}

function getSingleRequireShimTarget(fnNode: {
  type: string;
  params?: Array<{ type: string; name?: string }>;
  body?: {
    type: string;
    directives?: unknown[];
    body?: Array<{ type: string; expression?: unknown }>;
    left?: unknown;
    right?: unknown;
  };
}): string | null {
  const body = fnNode.body;
  if (!body) return null;

  const extractRequireLiteral = (expr: unknown): string | null => {
    if (!expr || typeof expr !== 'object') return null;
    const assign = expr as {
      type?: string;
      left?: { type?: string; object?: { type?: string; name?: string }; property?: { type?: string; name?: string } };
      right?: { type?: string; callee?: { type?: string; name?: string }; arguments?: Array<{ type?: string; value?: unknown }> };
    };
    if (assign.type !== 'AssignmentExpression') return null;
    if (
      assign.left?.type !== 'MemberExpression' ||
      assign.left.property?.type !== 'Identifier' ||
      assign.left.property.name !== 'exports'
    ) {
      return null;
    }

    const exportsParam = fnNode.params?.[0];
    const leftObj = assign.left.object;
    const validTarget =
      (exportsParam?.type === 'Identifier' &&
        leftObj?.type === 'Identifier' &&
        leftObj.name === exportsParam.name) ||
      (leftObj?.type === 'Identifier' && leftObj.name === 'module');
    if (!validTarget) return null;

    if (
      assign.right?.type === 'CallExpression' &&
      assign.right.callee?.type === 'Identifier' &&
      assign.right.callee.name === 'require' &&
      assign.right.arguments?.length === 1 &&
      assign.right.arguments[0]?.type === 'StringLiteral' &&
      typeof assign.right.arguments[0].value === 'string'
    ) {
      return assign.right.arguments[0].value;
    }
    return null;
  };

  if (body.type === 'AssignmentExpression') {
    return extractRequireLiteral(body);
  }

  if (body.type === 'BlockStatement' && Array.isArray(body.body)) {
    const nonStrictStatements = body.body.filter((stmt) => {
      if (stmt.type !== 'ExpressionStatement') return true;
      const expr = stmt.expression as { type?: string; value?: string } | undefined;
      return !(expr?.type === 'StringLiteral' && expr.value === 'use strict');
    });
    if (nonStrictStatements.length === 1 && nonStrictStatements[0]?.type === 'ExpressionStatement') {
      return extractRequireLiteral(nonStrictStatements[0].expression);
    }
  }

  return null;
}

function isEmptyModuleStub(fnNode: {
  body?: { type: string; directives?: unknown[]; body?: unknown[] };
}): boolean {
  const body = fnNode.body;
  if (!body || body.type !== 'BlockStatement') return false;
  const stmts = body.body ?? [];
  return stmts.length === 0;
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

    // Paso previo v2.0.1: detectar y desempaquetar bundles IIFE Webpack Server de Next.js (`<obj>.modules = { ... }`)
    const webpackBundle = this.tryExtractWebpackServerBundle(ast);
    if (webpackBundle) {
      this.emitWebpackServerChunks(rawChunks, baseFileName, webpackBundle);
    } else {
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
    }

    return rawChunks.map((candidate) => {
      const facts = this.metadataExtractor.extract(candidate.code, {
        filePath: normalizedFilePath,
        layer,
        headerContext: candidate.headerContext,
        isIndivisible: candidate.isIndivisible,
        fileHasUseClient: hasUseClient,
        fileHasUseServer: hasUseServer,
        ...(candidate.extraRequires ? { extraRequires: candidate.extraRequires } : {}),
        ...(candidate.forceRuntimeBoilerplate !== undefined
          ? { forceRuntimeBoilerplate: candidate.forceRuntimeBoilerplate }
          : {}),
        ...(candidate.webpackMeta ? { webpackMeta: candidate.webpackMeta } : {}),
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

  /**
   * Detecta y desempaqueta IIFEs de Webpack Server de Next.js (`<obj>.modules = { ... }`)
   * o modulos server de nivel superior con `exports.modules = { ... }`.
   */
  private tryExtractWebpackServerBundle(ast: ParsedAst): ExtractedWebpackBundle | null {
    let targetStatements: BabelNode[] | null = null;

    if (ast.program.body.length === 1) {
      const first = ast.program.body[0];
      if (first?.type === 'ExpressionStatement') {
        let expr: unknown = first.expression;
        // Soportar `!(() => { ... })()` o `(() => { ... })()`
        if (expr && typeof expr === 'object' && (expr as { type?: string }).type === 'UnaryExpression') {
          expr = (expr as { argument?: unknown }).argument;
        }
        if (
          expr &&
          typeof expr === 'object' &&
          (expr as { type?: string }).type === 'CallExpression'
        ) {
          const callee = (expr as { callee?: { type?: string; body?: { type?: string; body?: BabelNode[] } } }).callee;
          if (
            callee &&
            (callee.type === 'ArrowFunctionExpression' || callee.type === 'FunctionExpression') &&
            callee.body?.type === 'BlockStatement' &&
            Array.isArray(callee.body.body)
          ) {
            targetStatements = callee.body.body;
          }
        }
      }
    }

    if (!targetStatements) {
      targetStatements = ast.program.body;
    }

    interface ModulesObjectShape {
      properties: Array<{ type: string; key?: unknown; value?: unknown }>;
    }
    let modulesObject: ModulesObjectShape | null = null;
    let webpackChunkId: number | string | null = null;
    let externalChunkIds: number[] = [];
    let entryModuleId: number | string | null = null;

    for (const stmt of targetStatements) {
      if (!stmt || typeof stmt !== 'object') continue;
      if (stmt.type === 'ExpressionStatement') {
        const expr = stmt.expression;
        if (expr.type === 'AssignmentExpression' && expr.left.type === 'MemberExpression') {
          const prop = expr.left.property;
          if (prop.type === 'Identifier' && prop.name === 'modules' && expr.right.type === 'ObjectExpression') {
            modulesObject = expr.right as unknown as ModulesObjectShape;
          } else if (prop.type === 'Identifier' && prop.name === 'id') {
            const idVal = getLiteralModuleId(expr.right as { type: string; value?: unknown; name?: string });
            if (idVal !== null) webpackChunkId = idVal;
          }
        }
      }
    }

    if (!modulesObject) {
      return null;
    }

    // Buscar `<rt>.X(0, [5873, 1223], () => <rt>(<rt>.s = 42410))` y asignaciones `<rt>.s = <id>`
    traverse(ast, {
      CallExpression(nodePath) {
        const callee = nodePath.node.callee;
        if (
          callee.type === 'MemberExpression' &&
          callee.property.type === 'Identifier' &&
          callee.property.name === 'X' &&
          nodePath.node.arguments.length >= 2 &&
          nodePath.node.arguments[1]?.type === 'ArrayExpression'
        ) {
          const ids: number[] = [];
          for (const el of nodePath.node.arguments[1].elements) {
            if (el?.type === 'NumericLiteral') {
              ids.push(el.value);
            }
          }
          if (ids.length > 0) {
            externalChunkIds = ids;
          }
        }
      },
      AssignmentExpression(nodePath) {
        const left = nodePath.node.left;
        if (
          left.type === 'MemberExpression' &&
          left.property.type === 'Identifier' &&
          left.property.name === 's' &&
          entryModuleId === null
        ) {
          const candidateId = getLiteralModuleId(
            nodePath.node.right as { type: string; value?: unknown; name?: string }
          );
          if (candidateId !== null) {
            entryModuleId = candidateId;
          }
        }
      },
    });

    // Pasada 1: clasificar stubs, shims 1-linea y modulos reales
    const moduleRequireMap = new Map<string, string>();
    const realModules: ExtractedWebpackBundle['realModules'] = [];
    let skippedShimCount = 0;
    let skippedStubCount = 0;

    for (const prop of modulesObject.properties) {
      if (prop.type !== 'ObjectProperty') continue;
      const moduleId = getLiteralModuleId(
        prop.key as { type: string; value?: unknown; name?: string }
      );
      if (moduleId === null) continue;

      const value = prop.value as {
        type: string;
        params?: Array<{ type: string; name?: string }>;
        body?: { type: string; directives?: unknown[]; body?: BabelNode[] };
      };
      if (value.type !== 'ArrowFunctionExpression' && value.type !== 'FunctionExpression') {
        continue;
      }

      if (isEmptyModuleStub(value)) {
        skippedStubCount += 1;
        continue;
      }

      const shimTarget = getSingleRequireShimTarget(value);
      if (shimTarget !== null) {
        moduleRequireMap.set(String(moduleId), shimTarget);
        skippedShimCount += 1;
        continue;
      }

      const reqParam = value.params?.[2];
      const requireParamName = reqParam?.type === 'Identifier' ? reqParam.name ?? null : null;
      const bodyNodes: BabelNode[] =
        value.body?.type === 'BlockStatement' && Array.isArray(value.body.body)
          ? value.body.body
          : value.body
            ? [value.body as unknown as BabelNode]
            : [];

      const bodyCode = bodyNodes.map((n) => generate(n).code).join('\n');
      realModules.push({
        moduleId,
        requireParamName,
        fnNode: value as unknown as BabelNode,
        bodyNodes,
        bodyCode,
      });
    }

    return {
      webpackChunkId,
      externalChunkIds,
      entryModuleId,
      skippedShimCount,
      skippedStubCount,
      moduleRequireMap,
      realModules,
    };
  }

  private emitWebpackServerChunks(
    rawChunks: RawChunkCandidate[],
    baseFileName: string,
    bundle: ExtractedWebpackBundle
  ): void {
    const baseMeta: WebpackChunkMetadata = {
      webpackChunkId: bundle.webpackChunkId,
      entryModuleId: bundle.entryModuleId,
      externalChunkIds: bundle.externalChunkIds,
      skippedShimCount: bundle.skippedShimCount,
      skippedStubCount: bundle.skippedStubCount,
    };

    // Caso 1: bundle puramente de shims/stubs (sin codigo real)
    if (bundle.realModules.length === 0) {
      rawChunks.push({
        chunkName: `${baseFileName}::runtime_only`,
        parentChunkName: null,
        partIndex: null,
        partTotal: null,
        code: `// Webpack runtime bundle sin modulos de negocio (chunkId=${String(bundle.webpackChunkId ?? 'n/a')}, shims=${bundle.skippedShimCount}, stubs=${bundle.skippedStubCount})`,
        headerContext: '',
        isIndivisible: false,
        forceRuntimeBoilerplate: true,
        webpackMeta: { ...baseMeta, webpackModuleId: null },
      });
      return;
    }

    // Pasada 2: emitir solo modulos reales con `headerContext` resuelto a sus refs
    for (const mod of bundle.realModules) {
      const { headerContext, resolvedRequires } = this.buildWebpackModuleHeaderContext(
        mod.bodyCode,
        mod.requireParamName,
        bundle.moduleRequireMap
      );

      const isEntry =
        bundle.entryModuleId !== null &&
        String(mod.moduleId) === String(bundle.entryModuleId);
      const chunkName = isEntry
        ? `${baseFileName}::entry_${mod.moduleId}`
        : `${baseFileName}::mod_${mod.moduleId}`;

      const effectiveMax = Math.max(400, this.maxChunkChars - headerContext.length - 64);
      const webpackMeta: WebpackChunkMetadata = {
        ...baseMeta,
        webpackModuleId: mod.moduleId,
      };

      this.chunkHierarchically(
        rawChunks,
        chunkName,
        mod.bodyCode,
        mod.bodyNodes,
        headerContext,
        effectiveMax,
        resolvedRequires,
        webpackMeta
      );
    }
  }

  private buildWebpackModuleHeaderContext(
    moduleCode: string,
    requireParamName: string | null,
    moduleRequireMap: Map<string, string>
  ): { headerContext: string; resolvedRequires: string[] } {
    if (!requireParamName || moduleRequireMap.size === 0) {
      return { headerContext: '', resolvedRequires: [] };
    }

    const usedIds = new Set<string>();
    try {
      const modAst = parser.parse(moduleCode, {
        sourceType: 'unambiguous',
        plugins: ['jsx', 'typescript', 'decorators-legacy'],
      });
      traverse(modAst, {
        CallExpression(nodePath) {
          const callee = nodePath.node.callee;
          const arg0 = nodePath.node.arguments[0];
          if (
            callee.type === 'Identifier' &&
            callee.name === requireParamName &&
            arg0 &&
            (arg0.type === 'NumericLiteral' || arg0.type === 'StringLiteral')
          ) {
            const idStr = String(arg0.value);
            if (moduleRequireMap.has(idStr)) {
              usedIds.add(idStr);
            }
          }
        },
      });
    } catch {
      // Fallback regex si el cuerpo incluye sintaxis parcial
      const escaped = requireParamName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`\\b${escaped}\\(\\s*['"]?([a-zA-Z0-9_]+)['"]?\\s*\\)`, 'g');
      for (const m of moduleCode.matchAll(regex)) {
        if (m[1] && moduleRequireMap.has(m[1])) {
          usedIds.add(m[1]);
        }
      }
    }

    const resolvedRequires: string[] = [];
    const lines: string[] = [];
    const prefix = '// Webpack refs:\n';
    let totalChars = prefix.length + 1;

    for (const idStr of [...usedIds].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))) {
      const target = moduleRequireMap.get(idStr);
      if (!target) continue;
      resolvedRequires.push(target);
      const line = `// ${idStr} => "${target}"`;
      if (line.length > this.MAX_HEADER_LINE_CHARS) continue;
      if (totalChars + line.length + 1 > this.MAX_HEADER_TOTAL_CHARS) continue;
      lines.push(line);
      totalChars += line.length + 1;
    }

    const headerContext = lines.length > 0 ? `${prefix}${lines.join('\n')}\n\n` : '';
    return { headerContext, resolvedRequires: [...new Set(resolvedRequires)] };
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
    parentPath: {
      isProgram: () => boolean;
      isExportNamedDeclaration: () => boolean;
      isExportDefaultDeclaration: () => boolean;
    } | null;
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
    effectiveMax: number,
    extraRequires?: string[],
    webpackMeta?: WebpackChunkMetadata
  ): void {
    const sharedMeta = {
      headerContext,
      ...(extraRequires ? { extraRequires } : {}),
      ...(webpackMeta ? { webpackMeta } : {}),
    };

    const wrappedFull = `${headerContext}${fullCode}`;
    if (fullCode.length <= effectiveMax && wrappedFull.length <= this.maxChunkChars) {
      out.push({
        chunkName,
        parentChunkName: null,
        partIndex: null,
        partTotal: null,
        code: wrappedFull,
        isIndivisible: false,
        ...sharedMeta,
      });
      return;
    }

    // Nivel 2: extraer sub-funciones internas con nombre dejando stub en el padre
    const extracted = this.extractNamedInnerFunctions(chunkName, fullCode);
    if (extracted.children.length > 0) {
      const parentCode = extracted.stubbedParentCode;
      if (parentCode.length <= effectiveMax && `${headerContext}${parentCode}`.length <= this.maxChunkChars) {
        out.push({
          chunkName,
          parentChunkName: null,
          partIndex: null,
          partTotal: null,
          code: `${headerContext}${parentCode}`,
          isIndivisible: false,
          ...sharedMeta,
        });
      } else {
        this.splitByStatements(
          out,
          chunkName,
          parentCode,
          this.extractBodyNodesFromCode(parentCode),
          headerContext,
          effectiveMax,
          extraRequires,
          webpackMeta
        );
      }

      for (const child of extracted.children) {
        this.chunkHierarchically(
          out,
          child.chunkName,
          child.code,
          this.extractBodyNodesFromCode(child.code),
          headerContext,
          effectiveMax,
          extraRequires,
          webpackMeta
        );
      }
      return;
    }

    // Nivel 3: dividir por sentencias completas del bloque
    this.splitByStatements(
      out,
      chunkName,
      fullCode,
      innerNodes,
      headerContext,
      effectiveMax,
      extraRequires,
      webpackMeta
    );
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

    // Si hay exactamente 1 declaracion funcion/variable raiz, extraer sus hijos directos.
    // Si hay multiples sentencias (ej. cuerpo de modulo Webpack), extraer funciones de nivel superior de ese cuerpo.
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

    const programMode = rootNode === null;

    traverse(parentAst, {
      FunctionDeclaration(nodePath) {
        const name = nodePath.node.id?.name;
        if (!name) return;
        if (programMode) {
          if (!nodePath.parentPath.isProgram()) return;
        } else {
          if (nodePath.node === rootNode) return;
          if (nodePath.getFunctionParent()?.node !== rootNode) return;
        }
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

        if (programMode) {
          if (!nodePath.parentPath.parentPath?.isProgram()) return;
        } else {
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
        }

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
      if (ast.program.body.length !== 1) {
        return ast.program.body;
      }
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
    effectiveMax: number,
    extraRequires?: string[],
    webpackMeta?: WebpackChunkMetadata
  ): void {
    const sharedMeta = {
      headerContext,
      ...(extraRequires ? { extraRequires } : {}),
      ...(webpackMeta ? { webpackMeta } : {}),
    };

    if (innerNodes.length <= 1) {
      const fullWithHeader = `${headerContext}${fullCode}`;
      out.push({
        chunkName,
        parentChunkName: null,
        partIndex: null,
        partTotal: null,
        code: fullWithHeader,
        isIndivisible: fullWithHeader.length > this.maxChunkChars,
        ...sharedMeta,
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
        ...sharedMeta,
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
        ...sharedMeta,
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
