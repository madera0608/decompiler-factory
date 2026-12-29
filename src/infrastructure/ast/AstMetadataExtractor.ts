// src/infrastructure/ast/AstMetadataExtractor.ts
import { builtinModules } from 'node:module';
import * as parser from '@babel/parser';
import _traverse from '@babel/traverse';
import type {
  AppLayer,
  AstLiterals,
  AstMetadata,
  AstReactMeta,
  AstSqlArtifacts,
  DeterministicAstFacts,
} from '../../domain/types.ts';

// Compatibilidad ESM/CJS para Babel en Node 24 + tsx
const traverse =
  (_traverse as unknown as { default?: typeof _traverse }).default ?? _traverse;

export type ParsedAst = ReturnType<typeof parser.parse>;

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']);

const NODE_BUILTINS = new Set<string>();
for (const mod of builtinModules) {
  NODE_BUILTINS.add(mod);
  NODE_BUILTINS.add(mod.startsWith('node:') ? mod.slice(5) : `node:${mod}`);
}

export function isNodeBuiltin(specifier: string): boolean {
  if (!specifier) return false;
  if (specifier.startsWith('node:')) return true;
  if (NODE_BUILTINS.has(specifier)) return true;
  const base = specifier.split('/')[0];
  return base !== undefined && NODE_BUILTINS.has(base) && !specifier.startsWith('@');
}

const KNOWN_HTTP_HEADERS = new Set([
  'x-forwarded-for',
  'user-agent',
  'authorization',
  'cookie',
  'set-cookie',
  'content-type',
  'accept',
  'origin',
  'referer',
  'x-real-ip',
  'x-api-key',
  'x-signature',
  'stripe-signature',
  'plaid-verification',
  'x-square-hmacsha256-signature',
  'idempotency-key',
  'cache-control',
]);

const UNAMBIGUOUS_RUNTIME_MARKERS = [
  'AppRouteRouteModule',
  'NodeNextRequest',
  'NodeNextResponse',
  'withPropagatedContext',
  'webpack-runtime',
  '@opentelemetry',
  'RouteKind.APP_ROUTE',
  'x-nextjs-cache',
  'BaseServerSpan',
  'multiZoneDraftMode',
  'getRequestMeta',
];

const RUNTIME_BOILERPLATE_MARKERS = [
  ...UNAMBIGUOUS_RUNTIME_MARKERS,
  '__webpack_require__',
  'opentelemetry',
  'next/dist/server/route-modules',
  'next/dist/compiled',
  'trace.getTracer',
  'getTracer(',
  'patchFetch',
  'handleResponse',
  'minimalMode',
  'previousCacheEntry',
  'next.rsc',
  'getRootSpanAttributes',
];

const RUNTIME_FILE_PATTERNS = [
  /webpack-runtime\.[cm]?js$/i,
  /webpack-[a-f0-9]+\.[cm]?js$/i,
  /polyfills-[a-f0-9]+\.[cm]?js$/i,
  /framework-[a-f0-9]+\.[cm]?js$/i,
  /main-app-[a-f0-9]+\.[cm]?js$/i,
];

const BUSINESS_LOGIC_PATTERNS = [
  /\bmssql\b/i,
  /\bstripe\b/i,
  /\bplaid\b/i,
  /\bsquare\b/i,
  /\bnext-auth\b/i,
  /\bzod\b/i,
  /\bjose\b/i,
  /\breact-hook-form\b/i,
  /@tanstack\/react-table/i,
  /\bswr\b/i,
  /\bsharp\b/i,
  /\busp_[a-zA-Z0-9_]+/i,
  /\.execute\s*\(/,
  /\b(SELECT\s+.+\s+FROM|INSERT\s+INTO|UPDATE\s+\[?\w+\]?\s+SET|DELETE\s+FROM|EXEC\s+\[?(?:dbo\.)?\]?\w+)\b/i,
  /\bawait\s+[a-zA-Z0-9_$.]+\.json\s*\(/,
  /\breq(?:uest)?\.json\s*\(/,
  /\.headers\.get\s*\(/,
  /\bNextResponse\b/,
];

const MSSQL_TYPE_PATTERN = /\b(NVarChar|VarChar|Int|BigInt|Bit|Decimal|DateTime|UniqueIdentifier)\b/;

export interface WebpackChunkMetadata {
  webpackChunkId?: number | string | null;
  webpackModuleId?: number | string | null;
  entryModuleId?: number | string | null;
  externalChunkIds?: number[];
  skippedShimCount?: number;
  skippedStubCount?: number;
}

export interface ExtractMetadataOptions {
  filePath: string;
  layer?: AppLayer;
  headerContext?: string;
  isIndivisible?: boolean;
  fileHasUseClient?: boolean;
  fileHasUseServer?: boolean;
  extraRequires?: string[];
  propagatedHttpMethods?: string[];
  forceRuntimeBoilerplate?: boolean;
  webpackMeta?: WebpackChunkMetadata;
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  // Estimacion conservadora para codigo JS/TS + JSON (~3.5 chars/token)
  return Math.ceil(text.length / 3.5);
}

export function isBusinessCode(code: string): boolean {
  return BUSINESS_LOGIC_PATTERNS.some((pattern) => pattern.test(code));
}

export function hasRuntimeBoilerplateMarkers(code: string, filePath = ''): boolean {
  const normalizedPath = filePath.replace(/\\/g, '/');
  if (normalizedPath && RUNTIME_FILE_PATTERNS.some((pattern) => pattern.test(normalizedPath))) {
    return true;
  }

  for (const marker of UNAMBIGUOUS_RUNTIME_MARKERS) {
    if (code.includes(marker)) {
      return true;
    }
  }

  let markerHits = 0;
  for (const marker of RUNTIME_BOILERPLATE_MARKERS) {
    if (code.includes(marker)) {
      markerHits += 1;
      if (markerHits >= 2) {
        return true;
      }
    }
  }

  return false;
}

export function isNextRuntimeBoilerplate(code: string, filePath = ''): boolean {
  if (isBusinessCode(code)) {
    return false;
  }
  return hasRuntimeBoilerplateMarkers(code, filePath);
}

export function detectRuntimeBoilerplate(code: string, filePath: string): boolean {
  return isNextRuntimeBoilerplate(code, filePath);
}

function normalizePackageName(specifier: string): string | null {
  if (!specifier || specifier.startsWith('.') || specifier.startsWith('/')) {
    return null;
  }
  if (isNodeBuiltin(specifier)) {
    return null;
  }

  const parts = specifier.split('/');
  if (specifier.startsWith('@') && parts.length >= 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0] ?? null;
}

function recordImportSpecifier(
  spec: string,
  imports: Set<string>,
  npmPackages: Set<string>,
  nodeBuiltins: Set<string>,
  usesMssqlRef: { value: boolean }
): void {
  imports.add(spec);
  if (isNodeBuiltin(spec)) {
    nodeBuiltins.add(spec.startsWith('node:') ? spec.slice(5) : spec);
    return;
  }
  const pkg = normalizePackageName(spec);
  if (pkg) npmPackages.add(pkg);
  if (pkg === 'mssql' || spec === 'mssql') usesMssqlRef.value = true;
}

function deriveRoutesFromFilePath(filePath: string): string[] {
  const normalized = filePath.replace(/\\/g, '/');
  const routes = new Set<string>();

  const nextServerMatch = normalized.match(
    /(?:^|\/)\.next\/server\/app\/(.*?)(?:\/(?:route|page|layout|loading|error))?\.[cm]?[jt]sx?$/i
  );
  if (nextServerMatch && nextServerMatch[1] !== undefined) {
    const clean = nextServerMatch[1]
      .replace(/\/\([^/]+\)/g, '')
      .replace(/^\([^/]+\)\/?/, '')
      .replace(/\/+/g, '/')
      .replace(/^\/|\/$/g, '');
    routes.add(clean ? `/${clean}` : '/');
  }

  const appDirMatch = normalized.match(
    /(?:^|\/)app\/(.*?)\/(?:route|page)\.[cm]?[jt]sx?$/i
  );
  if (appDirMatch && appDirMatch[1] !== undefined) {
    const clean = appDirMatch[1]
      .replace(/\/\([^/]+\)/g, '')
      .replace(/^\([^/]+\)\/?/, '')
      .replace(/\/+/g, '/')
      .replace(/^\/|\/$/g, '');
    routes.add(clean ? `/${clean}` : '/');
  }

  return [...routes];
}

function extractSqlFromStringLiteral(
  text: string,
  storedProcedures: Set<string>,
  verbs: Set<string>,
  tables: Set<string>,
  usesMssqlRef: { value: boolean }
): void {
  const spMatches = text.matchAll(/\b((?:usp|sp)_[a-zA-Z0-9_]+)\b/gi);
  for (const m of spMatches) {
    if (m[1]) {
      storedProcedures.add(m[1]);
      usesMssqlRef.value = true;
    }
  }

  const hasStrongSqlShape =
    /\bSELECT\b[\s\S]{1,400}\bFROM\b/i.test(text) ||
    /\bINSERT\s+INTO\b/i.test(text) ||
    /\bUPDATE\s+(?:\[?\w+\]?\.)?\[?\w+\]?\s+SET\b/i.test(text) ||
    /\bDELETE\s+FROM\b/i.test(text) ||
    /\bMERGE\s+INTO\b/i.test(text) ||
    /\bEXEC(?:UTE)?\s+(?:\[?dbo\]?\.)?\[?[a-zA-Z_][a-zA-Z0-9_]*\]?/i.test(text);

  if (!hasStrongSqlShape) {
    return;
  }

  const verbMatches = text.matchAll(/\b(SELECT|INSERT|UPDATE|DELETE|EXEC|EXECUTE|MERGE)\b/gi);
  for (const vm of verbMatches) {
    if (vm[1]) {
      verbs.add(vm[1].toUpperCase());
    }
  }

  const execMatches = text.matchAll(
    /\bEXEC(?:UTE)?\s+(?:\[?[a-zA-Z0-9_]+\]?\.)?\[?([a-zA-Z_][a-zA-Z0-9_]*)\]?/gi
  );
  for (const em of execMatches) {
    if (em[1]) {
      storedProcedures.add(em[1]);
    }
  }

  const tablePatterns = [
    /\bFROM\s+((?:\[?[a-zA-Z_][a-zA-Z0-9_]*\]?\.)?\[?[a-zA-Z_][a-zA-Z0-9_]*\]?)/gi,
    /\bJOIN\s+((?:\[?[a-zA-Z_][a-zA-Z0-9_]*\]?\.)?\[?[a-zA-Z_][a-zA-Z0-9_]*\]?)/gi,
    /\bINSERT\s+INTO\s+((?:\[?[a-zA-Z_][a-zA-Z0-9_]*\]?\.)?\[?[a-zA-Z_][a-zA-Z0-9_]*\]?)/gi,
    /\bUPDATE\s+((?:\[?[a-zA-Z_][a-zA-Z0-9_]*\]?\.)?\[?[a-zA-Z_][a-zA-Z0-9_]*\]?)\s+SET\b/gi,
    /\bDELETE\s+FROM\s+((?:\[?[a-zA-Z_][a-zA-Z0-9_]*\]?\.)?\[?[a-zA-Z_][a-zA-Z0-9_]*\]?)/gi,
  ];

  for (const pattern of tablePatterns) {
    for (const tm of text.matchAll(pattern)) {
      const rawTable = tm[1]?.replace(/[\[\]]/g, '');
      if (rawTable && !/^(select|where|values|set|as|on)$/i.test(rawTable)) {
        tables.add(rawTable);
      }
    }
  }
}

function getPropertyKeyName(node: { type: string; name?: string; value?: string | number }): string | null {
  if (node.type === 'Identifier' && typeof node.name === 'string') {
    return node.name;
  }
  if (node.type === 'StringLiteral' && typeof node.value === 'string') {
    return node.value;
  }
  return null;
}

function isPascalCaseName(name: string): boolean {
  return /^[A-Z][a-zA-Z0-9]*$/.test(name) && name.length >= 2;
}

function nodeContainsJsx(text: string): boolean {
  return (
    /<[A-Z][A-Za-z0-9]*[\s/>]/.test(text) ||
    /<\/[a-zA-Z]+>/.test(text) ||
    /\b(?:jsx|jsxs|jsxDEV)\s*\(/.test(text) ||
    /\bcreateElement\s*\(/.test(text)
  );
}

function sorted(set: Set<string>): string[] {
  return [...set].sort((a, b) => a.localeCompare(b));
}

function attachOptionalMetadata(
  base: AstMetadata,
  nodeBuiltins: Set<string>,
  webpackMeta?: WebpackChunkMetadata
): AstMetadata {
  const result: AstMetadata = { ...base };
  const sortedBuiltins = sorted(nodeBuiltins);
  if (sortedBuiltins.length > 0) {
    result.nodeBuiltins = sortedBuiltins;
  }
  if (webpackMeta) {
    if (webpackMeta.webpackChunkId !== undefined) result.webpackChunkId = webpackMeta.webpackChunkId;
    if (webpackMeta.webpackModuleId !== undefined) result.webpackModuleId = webpackMeta.webpackModuleId;
    if (webpackMeta.entryModuleId !== undefined) result.entryModuleId = webpackMeta.entryModuleId;
    if (webpackMeta.externalChunkIds !== undefined) result.externalChunkIds = webpackMeta.externalChunkIds;
    if (webpackMeta.skippedShimCount !== undefined) result.skippedShimCount = webpackMeta.skippedShimCount;
    if (webpackMeta.skippedStubCount !== undefined) result.skippedStubCount = webpackMeta.skippedStubCount;
  }
  return result;
}

export class AstMetadataExtractor {
  /**
   * Extrae hechos 100% deterministas via Babel ANTES de invocar Ollama.
   */
  extract(code: string, options: ExtractMetadataOptions): DeterministicAstFacts {
    let ast: ParsedAst;
    try {
      ast = parser.parse(code, {
        sourceType: 'unambiguous',
        plugins: ['jsx', 'typescript', 'decorators-legacy'],
      });
    } catch {
      const wrapped = `function __df_partial__() {\n${code}\n}`;
      try {
        ast = parser.parse(wrapped, {
          sourceType: 'unambiguous',
          plugins: ['jsx', 'typescript', 'decorators-legacy'],
        });
      } catch {
        return this.extractHeuristicFallback(code, options);
      }
    }

    return this.extractFromAst(ast, code, options);
  }

  extractFromAst(
    ast: ParsedAst,
    code: string,
    options: ExtractMetadataOptions
  ): DeterministicAstFacts {
    const imports = new Set<string>();
    const exports = new Set<string>();
    const routes = new Set<string>(deriveRoutesFromFilePath(options.filePath));
    const httpMethods = new Set<string>();
    if (options.propagatedHttpMethods) {
      for (const method of options.propagatedHttpMethods) {
        const upper = method.toUpperCase();
        if (HTTP_METHODS.has(upper)) httpMethods.add(upper);
      }
    }
    const hooks = new Set<string>();
    const components = new Set<string>();
    const storedProcedures = new Set<string>();
    const sqlVerbs = new Set<string>();
    const sqlTables = new Set<string>();
    const envVars = new Set<string>();
    const queues = new Set<string>();
    const urls = new Set<string>();
    const npmPackages = new Set<string>();
    const nodeBuiltins = new Set<string>();
    const httpStatuses = new Set<number>();
    const headers = new Set<string>();

    const usesMssqlRef = { value: false };
    let hasAsync = false;
    let hasTryCatch = false;
    let hasJsx = false;
    let isClientComponent = Boolean(options.fileHasUseClient);
    let hasUseServer = Boolean(options.fileHasUseServer);

    // Registrar requires resueltos desde shims Webpack para el modulo actual
    if (options.extraRequires) {
      for (const spec of options.extraRequires) {
        recordImportSpecifier(spec, imports, npmPackages, nodeBuiltins, usesMssqlRef);
      }
    }

    for (const directive of ast.program.directives) {
      if (directive.value.value === 'use client') isClientComponent = true;
      if (directive.value.value === 'use server') hasUseServer = true;
    }

    const inspectString = (value: string): void => {
      if (!value) return;

      if (value === 'use client') isClientComponent = true;
      if (value === 'use server') hasUseServer = true;

      if (/^https?:\/\//i.test(value)) {
        urls.add(value);
      } else if (/^\/api\/[a-zA-Z0-9_/?=&.:-]+/.test(value)) {
        urls.add(value);
        routes.add(value.split('?')[0] ?? value);
      }

      if (KNOWN_HTTP_HEADERS.has(value.toLowerCase())) {
        headers.add(value.toLowerCase());
      }

      if (/^q\.[a-z][a-z0-9._-]+$/i.test(value)) {
        queues.add(value);
      }

      extractSqlFromStringLiteral(value, storedProcedures, sqlVerbs, sqlTables, usesMssqlRef);
    };

    const collectObjectExportMethods = (objExpr: {
      properties: Array<{ type: string; key?: unknown }>;
    }): void => {
      for (const prop of objExpr.properties) {
        if (prop.type === 'ObjectProperty' || prop.type === 'ObjectMethod') {
          const keyName = getPropertyKeyName(
            prop.key as { type: string; name?: string; value?: string | number }
          );
          if (keyName) {
            exports.add(keyName);
            if (HTTP_METHODS.has(keyName)) {
              httpMethods.add(keyName);
            }
          }
        }
      }
    };

    traverse(ast, {
      ImportDeclaration(nodePath) {
        recordImportSpecifier(
          nodePath.node.source.value,
          imports,
          npmPackages,
          nodeBuiltins,
          usesMssqlRef
        );
      },

      ExportNamedDeclaration(nodePath) {
        const decl = nodePath.node.declaration;
        if (decl) {
          if (decl.type === 'FunctionDeclaration' && decl.id) {
            const name = decl.id.name;
            if (name !== '__df_partial__') {
              exports.add(name);
              if (HTTP_METHODS.has(name)) httpMethods.add(name);
              if (isPascalCaseName(name)) components.add(name);
            }
          } else if (decl.type === 'ClassDeclaration' && decl.id) {
            exports.add(decl.id.name);
            if (isPascalCaseName(decl.id.name)) components.add(decl.id.name);
          } else if (decl.type === 'VariableDeclaration') {
            for (const item of decl.declarations) {
              if (item.id.type === 'Identifier') {
                const name = item.id.name;
                exports.add(name);
                if (HTTP_METHODS.has(name)) httpMethods.add(name);
                if (isPascalCaseName(name) && nodeContainsJsx(code)) components.add(name);
              }
            }
          }
        }
        for (const spec of nodePath.node.specifiers) {
          if (spec.type === 'ExportSpecifier') {
            const exportedName =
              spec.exported.type === 'Identifier' ? spec.exported.name : spec.exported.value;
            exports.add(exportedName);
            if (HTTP_METHODS.has(exportedName)) httpMethods.add(exportedName);
          }
        }
      },

      ExportDefaultDeclaration(nodePath) {
        exports.add('default');
        const decl = nodePath.node.declaration;
        if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id) {
          if (isPascalCaseName(decl.id.name)) components.add(decl.id.name);
        }
      },

      FunctionDeclaration(nodePath) {
        if (nodePath.node.async) hasAsync = true;
        const name = nodePath.node.id?.name;
        if (name && name !== '__df_partial__') {
          if (HTTP_METHODS.has(name)) httpMethods.add(name);
          if (isPascalCaseName(name) && nodeContainsJsx(code)) {
            components.add(name);
          }
        }
      },

      FunctionExpression(nodePath) {
        if (nodePath.node.async) hasAsync = true;
      },

      ArrowFunctionExpression(nodePath) {
        if (nodePath.node.async) hasAsync = true;
      },

      TryStatement() {
        hasTryCatch = true;
      },

      JSXElement() {
        hasJsx = true;
      },

      JSXFragment() {
        hasJsx = true;
      },

      StringLiteral(nodePath) {
        inspectString(nodePath.node.value);
      },

      TemplateLiteral(nodePath) {
        const joined = nodePath.node.quasis.map((q) => q.value.cooked ?? q.value.raw).join(' ? ');
        inspectString(joined);
      },

      MemberExpression(nodePath) {
        const obj = nodePath.node.object;
        const prop = nodePath.node.property;

        // process.env.VAR o process.env['VAR']
        if (
          obj.type === 'MemberExpression' &&
          obj.object.type === 'Identifier' &&
          obj.object.name === 'process' &&
          obj.property.type === 'Identifier' &&
          obj.property.name === 'env'
        ) {
          if (!nodePath.node.computed && prop.type === 'Identifier') {
            envVars.add(prop.name);
          } else if (nodePath.node.computed && prop.type === 'StringLiteral') {
            envVars.add(prop.value);
          }
        }

        // sql.NVarChar / sql.Int / etc.
        if (
          obj.type === 'Identifier' &&
          (obj.name === 'sql' || obj.name === 'mssql') &&
          prop.type === 'Identifier' &&
          MSSQL_TYPE_PATTERN.test(prop.name)
        ) {
          usesMssqlRef.value = true;
        }
      },

      AssignmentExpression(nodePath) {
        const left = nodePath.node.left;
        const right = nodePath.node.right;
        if (left.type !== 'MemberExpression') return;

        // module.exports = { POST: ..., GET: ... } o a.exports = { ... }
        if (
          left.property.type === 'Identifier' &&
          left.property.name === 'exports' &&
          right.type === 'ObjectExpression'
        ) {
          collectObjectExportMethods(right);
          return;
        }

        // exports.POST = ... / module.exports.GET = ...
        if (
          left.object.type === 'Identifier' &&
          left.object.name === 'exports' &&
          left.property.type === 'Identifier'
        ) {
          exports.add(left.property.name);
          if (HTTP_METHODS.has(left.property.name)) httpMethods.add(left.property.name);
        } else if (
          left.object.type === 'MemberExpression' &&
          left.object.object.type === 'Identifier' &&
          left.object.object.name === 'module' &&
          left.object.property.type === 'Identifier' &&
          left.object.property.name === 'exports' &&
          left.property.type === 'Identifier'
        ) {
          exports.add(left.property.name);
          if (HTTP_METHODS.has(left.property.name)) httpMethods.add(left.property.name);
        }
      },

      ObjectProperty(nodePath) {
        const keyName = getPropertyKeyName(
          nodePath.node.key as { type: string; name?: string; value?: string | number }
        );
        if (!keyName) return;

        const val = nodePath.node.value;

        // { status: 500 }
        if (keyName === 'status' && val.type === 'NumericLiteral') {
          if (val.value >= 100 && val.value <= 599) {
            httpStatuses.add(val.value);
          }
        }

        // { method: 'POST' }
        if (keyName === 'method' && val.type === 'StringLiteral') {
          const upper = val.value.toUpperCase();
          if (HTTP_METHODS.has(upper)) httpMethods.add(upper);
        }

        // headers: { 'x-forwarded-for': ... }
        if (keyName === 'headers' && val.type === 'ObjectExpression') {
          for (const hProp of val.properties) {
            if (hProp.type === 'ObjectProperty') {
              const headerKey = getPropertyKeyName(
                hProp.key as { type: string; name?: string; value?: string | number }
              );
              if (headerKey) headers.add(headerKey.toLowerCase());
            }
          }
        }
      },

      CallExpression(nodePath) {
        const callee = nodePath.node.callee;
        const firstArg = nodePath.node.arguments[0];
        const secondArg = nodePath.node.arguments[1];

        let calledName: string | null = null;
        if (callee.type === 'Identifier') {
          calledName = callee.name;
        } else if (callee.type === 'MemberExpression' && callee.property.type === 'Identifier') {
          calledName = callee.property.name;
        }

        if (!calledName) return;

        // Webpack export helper: `<rt>.d(<exports>, { POST: () => ..., GET: () => ... })`
        if (
          calledName === 'd' &&
          callee.type === 'MemberExpression' &&
          secondArg?.type === 'ObjectExpression'
        ) {
          collectObjectExportMethods(secondArg);
        }

        // require('pkg')
        if (calledName === 'require' && firstArg?.type === 'StringLiteral') {
          recordImportSpecifier(
            firstArg.value,
            imports,
            npmPackages,
            nodeBuiltins,
            usesMssqlRef
          );
        }

        // React runtime sin JSX literal
        if (
          calledName === 'jsx' ||
          calledName === 'jsxs' ||
          calledName === 'jsxDEV' ||
          calledName === 'createElement'
        ) {
          hasJsx = true;
        }

        // React hooks: useState, useEffect, useSWR, useForm, etc.
        if (/^use[A-Z]\w*$/.test(calledName)) {
          hooks.add(calledName);
        }

        // MSSQL .execute('usp_...') / .request()
        if (calledName === 'execute' && firstArg?.type === 'StringLiteral') {
          storedProcedures.add(firstArg.value);
          sqlVerbs.add('EXEC');
          usesMssqlRef.value = true;
        }
        if (calledName === 'request' && code.includes('mssql')) {
          usesMssqlRef.value = true;
        }

        // .status(401)
        if (calledName === 'status' && firstArg?.type === 'NumericLiteral') {
          if (firstArg.value >= 100 && firstArg.value <= 599) {
            httpStatuses.add(firstArg.value);
          }
        }

        // .headers.get('user-agent') / .headers.set('content-type', ...)
        if (
          (calledName === 'get' || calledName === 'set' || calledName === 'has') &&
          callee.type === 'MemberExpression' &&
          callee.object.type === 'MemberExpression' &&
          callee.object.property.type === 'Identifier' &&
          callee.object.property.name === 'headers' &&
          firstArg?.type === 'StringLiteral'
        ) {
          headers.add(firstArg.value.toLowerCase());
        }

        // RabbitMQ colas
        if (
          (calledName === 'assertQueue' || calledName === 'sendToQueue') &&
          firstArg?.type === 'StringLiteral'
        ) {
          queues.add(firstArg.value);
        }
      },
    });

    if (!hasJsx && nodeContainsJsx(code)) {
      hasJsx = true;
    }

    const normalizedPath = options.filePath.replace(/\\/g, '/');
    const isServerPath =
      normalizedPath.includes('.next/server/') ||
      /\/route\.[cm]?[jt]sx?$/i.test(normalizedPath) ||
      options.layer === 'backend_nextjs';

    const isServerComponent = !isClientComponent && (hasUseServer || isServerPath);
    const isRuntimeBoilerplate =
      options.forceRuntimeBoilerplate === true
        ? true
        : detectRuntimeBoilerplate(code, options.filePath);

    const astReactMeta: AstReactMeta = {
      isClientComponent,
      isServerComponent,
      hasJsx,
      hooks: sorted(hooks),
      components: sorted(components),
    };

    const astSqlArtifacts: AstSqlArtifacts = {
      usesMssql: usesMssqlRef.value || imports.has('mssql') || /\bmssql\b/.test(code),
      storedProcedures: sorted(storedProcedures),
      verbs: sorted(sqlVerbs),
      tables: sorted(sqlTables),
    };

    const astLiterals: AstLiterals = {
      envVars: sorted(envVars),
      queues: sorted(queues),
      urls: sorted(urls),
      npmPackages: sorted(npmPackages),
      httpStatuses: [...httpStatuses].sort((a, b) => a - b),
      headers: sorted(headers),
    };

    const astMetadata = attachOptionalMetadata(
      {
        hasAsync,
        hasTryCatch,
        isRuntimeBoilerplate,
        headerContext: options.headerContext ?? '',
        tokenEstimate: estimateTokens(code),
        isIndivisible: Boolean(options.isIndivisible),
      },
      nodeBuiltins,
      options.webpackMeta
    );

    return {
      astImports: sorted(imports),
      astExports: sorted(exports),
      astRoutes: sorted(routes),
      astHttpMethods: sorted(httpMethods),
      astReactMeta,
      astSqlArtifacts,
      astLiterals,
      astMetadata,
    };
  }

  private extractHeuristicFallback(
    code: string,
    options: ExtractMetadataOptions
  ): DeterministicAstFacts {
    const imports = new Set<string>();
    const npmPackages = new Set<string>();
    const nodeBuiltins = new Set<string>();
    const storedProcedures = new Set<string>();
    const verbs = new Set<string>();
    const tables = new Set<string>();
    const httpStatuses = new Set<number>();
    const envVars = new Set<string>();
    const usesMssqlRef = { value: /\bmssql\b/.test(code) };

    if (options.extraRequires) {
      for (const spec of options.extraRequires) {
        recordImportSpecifier(spec, imports, npmPackages, nodeBuiltins, usesMssqlRef);
      }
    }

    for (const m of code.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (m[1]) {
        recordImportSpecifier(m[1], imports, npmPackages, nodeBuiltins, usesMssqlRef);
      }
    }

    extractSqlFromStringLiteral(code, storedProcedures, verbs, tables, usesMssqlRef);

    for (const m of code.matchAll(/\bstatus\s*:\s*(\d{3})\b/g)) {
      const codeNum = Number.parseInt(m[1] ?? '', 10);
      if (codeNum >= 100 && codeNum <= 599) httpStatuses.add(codeNum);
    }

    for (const m of code.matchAll(/process\.env\.([A-Z0-9_]+)/g)) {
      if (m[1]) envVars.add(m[1]);
    }

    const isClientComponent = /['"]use client['"]/.test(code) || Boolean(options.fileHasUseClient);
    const hasUseServer = /['"]use server['"]/.test(code) || Boolean(options.fileHasUseServer);
    const fallbackHttpMethods = new Set<string>();
    if (options.propagatedHttpMethods) {
      for (const method of options.propagatedHttpMethods) {
        const upper = method.toUpperCase();
        if (HTTP_METHODS.has(upper)) fallbackHttpMethods.add(upper);
      }
    }

    return {
      astImports: sorted(imports),
      astExports: [],
      astRoutes: deriveRoutesFromFilePath(options.filePath),
      astHttpMethods: sorted(fallbackHttpMethods),
      astReactMeta: {
        isClientComponent,
        isServerComponent: !isClientComponent && (hasUseServer || options.layer === 'backend_nextjs'),
        hasJsx: nodeContainsJsx(code),
        hooks: [],
        components: [],
      },
      astSqlArtifacts: {
        usesMssql: usesMssqlRef.value,
        storedProcedures: sorted(storedProcedures),
        verbs: sorted(verbs),
        tables: sorted(tables),
      },
      astLiterals: {
        envVars: sorted(envVars),
        queues: [],
        urls: [],
        npmPackages: sorted(npmPackages),
        httpStatuses: [...httpStatuses].sort((a, b) => a - b),
        headers: [],
      },
      astMetadata: attachOptionalMetadata(
        {
          hasAsync: /\basync\b/.test(code),
          hasTryCatch: /\btry\s*\{/.test(code),
          isRuntimeBoilerplate:
            options.forceRuntimeBoilerplate === true
              ? true
              : detectRuntimeBoilerplate(code, options.filePath),
          headerContext: options.headerContext ?? '',
          tokenEstimate: estimateTokens(code),
          isIndivisible: Boolean(options.isIndivisible),
        },
        nodeBuiltins,
        options.webpackMeta
      ),
    };
  }
}
