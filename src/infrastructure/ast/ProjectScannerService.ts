// src/infrastructure/ast/ProjectScannerService.ts
// Escaner global Next.js standalone (v2.1.2): descubrimiento automatico, exclusion de manifiestos/paginas
// de runtime, indice Webpack cruzado (SequenceExpression), poda BFS vendor intra-ruta, filtros zod/next/jose,
// conteo completo de stored procedures (usp_* + .execute), desminificacion AST y ETA realista.

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as parser from '@babel/parser';
import _traverse from '@babel/traverse';
import _generate from '@babel/generator';
import * as prettier from 'prettier';
import type { AppLayer, SkipCategory } from '../../domain/types.ts';
import {
  AstMetadataExtractor,
  estimateTokens,
  isNextRuntimeBoilerplate,
  isNodeBuiltin,
  type ParsedAst,
} from './AstMetadataExtractor.ts';

// Compatibilidad ESM/CJS para Babel en Node 24 + tsx
const traverse =
  (_traverse as unknown as { default?: typeof _traverse }).default ?? _traverse;
const generate =
  (_generate as unknown as { default?: typeof _generate }).default ?? _generate;

type BabelNode = Parameters<typeof generate>[0];

export const VENDOR_LARGE_FILE_BYTES = 150 * 1024;
export const FRONTEND_VENDOR_HASH_BYTES = 100 * 1024;
export const TRIVIAL_STUB_MAX_CHARS = 65;
export const SHORT_SP_MAX_CHARS = 550;
export const SHORT_SP_MAX_TOKENS = 160;

// Benchmarks reales medidos en Ubuntu (i7-6500U, Ollama 0.40.26, num_ctx: 2048)
const BENCH_EMBED_SEC_PER_CHUNK = 0.2;
const BENCH_15B_SEC = 45;
const BENCH_GRANITE_SEC = 65;
const BENCH_7B_SEC = 260;

const SERVER_RUNTIME_FILENAMES = [
  /^webpack-runtime\.[cm]?js$/i,
  /^webpack-[a-f0-9_-]+\.[cm]?js$/i,
  /^polyfills-[a-f0-9_-]+\.[cm]?js$/i,
  /^framework-[a-f0-9_-]+\.[cm]?js$/i,
  /^main-app-[a-f0-9_-]+\.[cm]?js$/i,
  /_client-reference-manifest\.[cm]?js$/i,
];

const STATIC_RUNTIME_FILENAMES = [
  ...SERVER_RUNTIME_FILENAMES,
  /^main-[a-f0-9_-]+\.[cm]?js$/i,
];

const NEXT_PAGES_RUNTIME_BASENAMES = new Set([
  '_error.js',
  '_error.mjs',
  '_error.cjs',
  '_app.js',
  '_app.mjs',
  '_app.cjs',
  '_document.js',
  '_document.mjs',
  '_document.cjs',
  '404.js',
  '500.js',
]);

const IGNORED_DIRS = new Set(['node_modules', 'public', '.git', '_unpacked']);
const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']);

interface VendorRule {
  pkg: string;
  requirePackage?: boolean;
  strongMarkers: string[];
  markers: string[];
  minMarkerHits: number;
}

const VENDOR_RULES: VendorRule[] = [
  {
    pkg: 'readable-stream',
    strongMarkers: [
      'validateAbortSignal',
      'isReadableNodeStream',
      'isWritableNodeStream',
      'kIsDestroyed',
      'kControllerErrorFunction',
      'aggregateTwoErrors',
      'hideStackFrames',
    ],
    markers: [
      'validateAbortSignal',
      'isReadableNodeStream',
      'isWritableNodeStream',
      'kIsDestroyed',
      'kControllerErrorFunction',
      'aggregateTwoErrors',
      'hideStackFrames',
      'ArrayPrototypeIncludes',
      'errorOrDestroy',
      'undestroy',
      'AbortError',
      'destroyer',
    ],
    minMarkerHits: 3,
  },
  {
    pkg: 'mssql',
    strongMarkers: ['tedious', 'sp_prepare', 'sp_execute', 'sp_unprepare'],
    markers: ['tedious', 'tarn', 'sp_prepare', 'sp_execute', 'sp_unprepare', 'ConnectionPool'],
    minMarkerHits: 2,
  },
  {
    pkg: 'swr',
    requirePackage: true,
    strongMarkers: ['useSWRConfig', 'SWRGlobalState', 'swr/_internal'],
    markers: [
      'useSWRConfig',
      'SWRConfig',
      'SWRGlobalState',
      'INFINITE_PREFIX',
      'unstable_serialize',
      'swr/_internal',
      '__SWR_',
    ],
    minMarkerHits: 2,
  },
  {
    pkg: 'pino',
    requirePackage: true,
    strongMarkers: ['pino-std-serializers', 'thread-stream'],
    markers: ['pino-std-serializers', 'pino.levels', 'sonic-boom', 'thread-stream'],
    minMarkerHits: 2,
  },
  {
    pkg: '@opentelemetry',
    strongMarkers: ['@opentelemetry/', 'BasicTracerProvider'],
    markers: ['@opentelemetry/', 'OTEL_', 'SpanStatusCode', 'BasicTracerProvider', 'trace.getTracer'],
    minMarkerHits: 2,
  },
  {
    pkg: 'react-dom',
    strongMarkers: ['__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED', 'createRootImpl'],
    markers: [
      'react-dom',
      'ReactDOM',
      '__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED',
      'createRootImpl',
      'renderWithHooks',
    ],
    minMarkerHits: 2,
  },
  {
    pkg: 'scheduler',
    strongMarkers: ['unstable_scheduleCallback', 'unstable_runWithPriority'],
    markers: ['scheduler', 'unstable_scheduleCallback', 'unstable_runWithPriority'],
    minMarkerHits: 2,
  },
  {
    pkg: 'react-hook-form',
    requirePackage: true,
    strongMarkers: ['useFormContext', 'FormProvider', 'getFieldState'],
    markers: ['react-hook-form', 'useFormContext', 'FormProvider', 'useFieldArray', 'useController', 'shouldUnregister'],
    minMarkerHits: 2,
  },
  {
    pkg: '@tanstack',
    strongMarkers: ['@tanstack/react-table', 'createTable', 'getCoreRowModel'],
    markers: ['@tanstack', 'createTable', 'getCoreRowModel', 'getPaginationRowModel', 'getSortedRowModel'],
    minMarkerHits: 2,
  },
  {
    pkg: 'jose',
    requirePackage: true,
    strongMarkers: ['JOSEError', 'decodeProtectedHeader', 'JWSSignatureVerificationFailed'],
    markers: [
      'CompactSign',
      'jwtVerify',
      'decodeProtectedHeader',
      'JOSEError',
      'JWSSignatureVerificationFailed',
      'SignJWT',
      'compactDecrypt',
      'flattenedVerify',
      'FlattenedSign',
      'jwtDecrypt',
      'EncryptJWT',
      'CompactEncrypt',
      'GeneralJWS',
    ],
    minMarkerHits: 3,
  },
  {
    pkg: 'sharp',
    requirePackage: true,
    strongMarkers: ['libvips', 'sharp/lib'],
    markers: ['sharp-', 'libvips', 'sharp/lib'],
    minMarkerHits: 2,
  },
  {
    pkg: 'zod',
    requirePackage: true,
    strongMarkers: ['ZodIssueCode', 'ZodParsedType', 'addIssueToContext'],
    markers: [
      'ZodIssueCode',
      'ZodParsedType',
      'addIssueToContext',
      'ZodError',
      'ZodFirstPartyTypeKind',
    ],
    minMarkerHits: 2,
  },
  {
    pkg: 'stripe',
    requirePackage: true,
    strongMarkers: ['StripeResource', 'StripeAPIError', 'stripe-node'],
    markers: ['StripeResource', 'StripeAPIError', 'api.stripe.com', 'stripe-node', 'StripeSignatureVerificationError'],
    minMarkerHits: 2,
  },
  {
    pkg: 'square',
    requirePackage: true,
    strongMarkers: ['SquareClient', 'SquareError', 'SquareEnvironment', 'connect.squareup.com'],
    markers: [
      'SquareClient',
      'SquareEnvironment',
      'SquareError',
      'SquareVersion',
      'squareupsandbox',
      'connect.squareup.com',
      'connect.squareupsandbox.com',
      'BearerAuthProvider',
      'SquareTimeoutError',
      'core/fetcher',
      'core/schemas',
      'serialization',
    ],
    minMarkerHits: 2,
  },
  {
    pkg: 'plaid',
    requirePackage: true,
    strongMarkers: ['PlaidApi', 'plaid-node', 'react-plaid-link'],
    markers: ['PlaidApi', 'plaid-node', 'production.plaid.com', 'sandbox.plaid.com', 'react-plaid-link'],
    minMarkerHits: 2,
  },
];

// Regla `next` separada: nunca se aplica a archivos app/**/page.js|layout.js como vendor_dependency
const NEXT_FRAMEWORK_RULE: VendorRule = {
  pkg: 'next',
  strongMarkers: ['next/dist/compiled', 'AppRouteRouteModule', 'AppPageRouteModule'],
  markers: [
    'next/dist/compiled',
    'next/dist/server/app-render',
    'next/dist/shared/lib',
    'AppRouteRouteModule',
    'AppPageRouteModule',
    'NodeNextRequest',
  ],
  minMarkerHits: 2,
};

// Firmas internas tipicas de SDKs generados (Fern/OpenAPI/Stripe/Plaid) dentro de rutas que ya embeben un SDK
const EMBEDDED_SDK_INTERNAL_MARKERS = [
  'serialization',
  'core/schemas',
  'core/fetcher',
  'HttpResponsePromise',
  'WithRawResponse',
  'RawResponse',
  'BearerAuthProvider',
  'ApiError',
  'SquareError',
  'SquareClient',
  'SquareEnvironment',
  'SquareTimeoutError',
  'StripeResource',
  'StripeAPIError',
  'PlaidApi',
  'createRequest',
  'Fetcher',
  'parseOrThrow',
  'jsonOrThrow',
  'objectWithoutOptionalProperties',
  'unrecognizedObjectKeys',
  'undiscriminatedUnion',
  'BaseClient',
  'RequestOptions',
  'openapi',
];

const SQL_DRIVER_INTERNALS = new Set(['sp_prepare', 'sp_execute', 'sp_unprepare']);
const CUSTOM_SP_RE = /\busp_[a-zA-Z0-9_]+/i;
const GOLDEN_BUSINESS_RE =
  /\bNextResponse\b|\busp_[a-zA-Z0-9_]+|\bpool\.request\s*\(|\.execute\s*\(|\breq(?:uest)?\.json\s*\(|\bawait\s+[a-zA-Z0-9_$.]+\.json\s*\(|\bgetServerSession\b/i;
const SHARED_BUSINESS_PROTECT_RE =
  /\bNextResponse\b|\busp_[a-zA-Z0-9_]+|\bpool\.request\s*\(|\.execute\s*\(|\bgetServerSession\b/i;
const JOSE_SUBMODULE_PROTECT_RE = /\bmssql\b|\bnext-auth\b/i;
const ZOD_SIGNATURE_RE =
  /\bzod\b|ZodIssueCode|ZodParsedType|addIssueToContext|ZodError|ZodFirstPartyTypeKind/gi;
const NEXT_DIST_RE = /next\/dist\//g;
const SDK_RUNTIME_ENV_RE = /^(?:NODE_ENV|DEBUG|SQUARE_|STRIPE_|PLAID_|FERN_)/;
const ROUTE_HANDLER_RE = /\bNextResponse\b|\bRouteKind\.APP_ROUTE\b/;
const FRONTEND_APP_HINT_RE = /\b\/api\/[a-zA-Z0-9_/-]+|\busp_[a-zA-Z0-9_]+/;

export type BackendFileKind = 'api_route' | 'page_server';

export interface DiscoveredFile {
  absolutePath: string;
  relativePath: string;
  mirrorPath: string;
  layer: AppLayer;
  sizeBytes: number;
  fileName: string;
}

export interface DiscoveredProject {
  rootDir: string;
  nextDir: string;
  projectName: string;
  packageJsonPath: string | null;
  declaredDependencies: string[];
  files: DiscoveredFile[];
  skippedRuntimeFiles: SkippedFileEntry[];
}

export interface RawWebpackModuleInfo {
  moduleId: string;
  sourceFile: string;
  mirrorPath: string;
  layer: AppLayer;
  bundleKind: 'server' | 'client';
  webpackChunkId: number | string | null;
  entryModuleId: number | string | null;
  externalChunkIds: number[];
  requireParamName: string | null;
  isStub: boolean;
  isShim: boolean;
  requiredPackage: string | null;
  reexportTargetId: string | null;
  bodyCode: string;
  exports: string[];
  httpMethods: string[];
  hasCustomSql: boolean;
  storedProcedures: string[];
  envVars: string[];
  referencedModuleIds: string[];
}

export interface VendorClassification {
  isVendor: boolean;
  skipCategory: SkipCategory | null;
  matchedVendorPackage: string | null;
  reason: string | null;
}

export interface GlobalModuleEntry {
  moduleId: string;
  sourceFile: string;
  mirrorPath: string;
  layer: AppLayer;
  reexportTargetId: string | null;
  requiredPackage: string | null;
  exports: string[];
  hasCustomSql: boolean;
  storedProcedures: string[];
  codeLength: number;
  isVendor: boolean;
  matchedVendorPackage: string | null;
  skipCategory: SkipCategory | null;
}

export interface GlobalModuleMap {
  entries: Map<string, GlobalModuleEntry[]>;
  byId: Map<string, GlobalModuleEntry>;
  declaredDependencies: Set<string>;
}

export interface ResolvedModuleRef {
  moduleId: string;
  target: string;
  kind: 'package' | 'cross_file' | 'builtin' | 'unresolved';
  exports: string[];
}

export interface SkippedFileEntry {
  relativePath: string;
  layer: AppLayer;
  sizeBytes: number;
  skipCategory: SkipCategory;
  matchedVendorPackage: string | null;
  reason: string;
}

export interface RecoveredModuleSection {
  moduleId: string;
  isEntry: boolean;
  deminifiedCode: string;
  exports: string[];
  httpMethods: string[];
  storedProcedures: string[];
  envVars: string[];
  resolvedRefs: ResolvedModuleRef[];
  estimatedChunks: number;
  isShortSpWrapper: boolean;
  isComplexNightly: boolean;
}

export interface RecoveredFileEntry {
  absolutePath: string;
  relativePath: string;
  mirrorPath: string;
  outputRelativePath: string;
  layer: AppLayer;
  fileKind: BackendFileKind | 'shared_chunk' | 'frontend_chunk';
  sizeBytes: number;
  contentSha256: string;
  moduleIds: string[];
  httpMethods: string[];
  routes: string[];
  storedProcedures: string[];
  envVars: string[];
  exports: string[];
  externalChunkIds: number[];
  resolvedRefs: ResolvedModuleRef[];
  recoveredCode: string;
  sections: RecoveredModuleSection[];
  estTokens: number;
  estimatedBusinessChunks: number;
  fastChunksCount: number;
  nightlyChunksCount: number;
  skippedVendorModules: number;
  hasTryCatch: boolean;
  isComplexNightly: boolean;
  isShortSpWrapper: boolean;
}

export interface ProjectEtaEstimate {
  fastOnlyChunks: number;
  docsForFastChunks: number;
  nightlyChunks: number;
  docsForNightlyChunks: number;
  docsChunks: number;
  fastOnlySeconds: number;
  includeNightlySeconds: number;
}

export interface ProjectScanSummary {
  totalFilesDiscovered: number;
  businessFiles: number;
  skippedVendorFiles: number;
  skippedRuntimeFiles: number;
  skippedVendorModules: number;
  skippedStubModules: number;
  skippedShimModules: number;
  totalBusinessModules: number;
  estimatedBusinessChunks: number;
  apiRoutesCount: number;
  serverPagesCount: number;
  sharedChunksCount: number;
  frontendChunksCount: number;
  coreBusinessFiles: number;
  coreEstimatedChunks: number;
  uniqueStoredProcedures: string[];
  uniqueEnvVars: string[];
}

export interface ProjectIndexJson {
  version: '2.1.2';
  projectName: string;
  generatedAt: string;
  rootDir: string;
  declaredDependencies: string[];
  summary: ProjectScanSummary;
  etaEstimate: ProjectEtaEstimate;
  coreEtaEstimate: ProjectEtaEstimate;
  apiRoutes: Array<{
    type: BackendFileKind;
    route: string;
    relativePath: string;
    recoveredFile: string;
    httpMethods: string[];
    storedProcedures: string[];
    exports: string[];
    externalChunkIds: number[];
    skippedVendorModules: number;
    resolvedRefs: string[];
  }>;
  sharedChunks: Array<{
    relativePath: string;
    recoveredFile: string;
    moduleIds: string[];
    storedProcedures: string[];
    exports: string[];
    resolvedRefs: string[];
  }>;
  frontendChunks: Array<{
    relativePath: string;
    recoveredFile: string;
    moduleIds: string[];
    exports: string[];
    resolvedRefs: string[];
  }>;
  skippedFiles: SkippedFileEntry[];
  moduleMap: Array<{
    moduleId: string;
    resolvedTarget: string | null;
    sourceFile: string;
    layer: AppLayer;
    exports: string[];
    skipCategory: SkipCategory | null;
  }>;
}

export interface ProjectScanResult {
  project: DiscoveredProject;
  moduleMap: GlobalModuleMap;
  recoveredFiles: RecoveredFileEntry[];
  skippedFiles: SkippedFileEntry[];
  summary: ProjectScanSummary;
  etaEstimate: ProjectEtaEstimate;
  coreEtaEstimate: ProjectEtaEstimate;
  projectIndex: ProjectIndexJson;
  projectMapMarkdown: string;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

function getLiteralModuleId(node: { type: string; value?: unknown; name?: string }): string | null {
  if (node.type === 'NumericLiteral' && typeof node.value === 'number') return String(node.value);
  if (node.type === 'StringLiteral' && typeof node.value === 'string') return node.value;
  if (node.type === 'Identifier' && typeof node.name === 'string') return node.name;
  return null;
}

function getPropertyKeyName(node: { type: string; name?: string; value?: unknown }): string | null {
  if (node.type === 'Identifier' && typeof node.name === 'string') return node.name;
  if (node.type === 'StringLiteral' && typeof node.value === 'string') return node.value;
  return null;
}

export function isNextAppPageOrLayout(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  return (
    normalized.includes('/server/app/') &&
    /\/(?:page|layout|loading|error|not-found|default|template)\.[cm]?[jt]sx?$/i.test(normalized)
  );
}

export function isCoreBusinessFile(
  file: Pick<RecoveredFileEntry, 'layer' | 'fileKind' | 'storedProcedures' | 'moduleIds' | 'exports'>
): boolean {
  if (file.layer === 'backend_nextjs' && file.fileKind === 'api_route') {
    return true;
  }
  if (
    file.layer === 'shared' &&
    (file.storedProcedures.length > 0 || file.moduleIds.length > 0 || file.exports.length > 0)
  ) {
    return true;
  }
  return false;
}

function isThirdPartyFrontendHashChunk(relativePath: string, fileName: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  if (!normalized.includes('/static/chunks/') || normalized.includes('/static/chunks/app/')) {
    return false;
  }
  return /^[0-9a-f]{8}-/i.test(fileName) || /^\d+-/.test(fileName);
}

function extractRequireShim(fnNode: {
  params?: Array<{ type: string; name?: string }>;
  body?: {
    type: string;
    body?: Array<{ type: string; expression?: unknown }>;
    left?: unknown;
    right?: unknown;
  };
}): string | null {
  const body = fnNode.body;
  if (!body) return null;

  const inspectAssign = (expr: unknown): string | null => {
    if (!expr || typeof expr !== 'object') return null;
    const assign = expr as {
      type?: string;
      left?: { type?: string; object?: { type?: string; name?: string }; property?: { type?: string; name?: string } };
      right?: {
        type?: string;
        callee?: { type?: string; name?: string };
        arguments?: Array<{ type?: string; value?: unknown }>;
      };
    };
    if (assign.type !== 'AssignmentExpression') return null;
    if (assign.left?.type !== 'MemberExpression' || assign.left.property?.name !== 'exports') {
      return null;
    }
    const exportsParam = fnNode.params?.[0];
    const targetOk =
      (exportsParam?.type === 'Identifier' && assign.left.object?.name === exportsParam.name) ||
      assign.left.object?.name === 'module';
    if (!targetOk) return null;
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

  if (body.type === 'AssignmentExpression') return inspectAssign(body);
  if (body.type === 'BlockStatement' && Array.isArray(body.body)) {
    const nonStrict = body.body.filter((stmt) => {
      if (stmt.type !== 'ExpressionStatement') return true;
      const expr = stmt.expression as { type?: string; value?: string } | undefined;
      return !(expr?.type === 'StringLiteral' && expr.value === 'use strict');
    });
    if (nonStrict.length === 1 && nonStrict[0]?.type === 'ExpressionStatement') {
      return inspectAssign(nonStrict[0].expression);
    }
  }
  return null;
}

function extractReexportTargetId(fnNode: {
  params?: Array<{ type: string; name?: string }>;
  body?: {
    type: string;
    body?: Array<{ type: string; expression?: unknown; argument?: unknown }>;
  };
}): string | null {
  const reqParam = fnNode.params?.[2];
  const reqName = reqParam?.type === 'Identifier' ? reqParam.name : null;
  if (!reqName) return null;

  const body = fnNode.body;
  if (!body || body.type !== 'BlockStatement' || !Array.isArray(body.body)) {
    return null;
  }

  const nonStrict = body.body.filter((stmt) => {
    if (stmt.type !== 'ExpressionStatement') return true;
    const expr = stmt.expression as { type?: string; value?: string } | undefined;
    return !(expr?.type === 'StringLiteral' && expr.value === 'use strict');
  });
  if (nonStrict.length !== 1) return null;
  const only = nonStrict[0];
  if (!only) return null;

  const extractCallId = (call: unknown): string | null => {
    if (!call || typeof call !== 'object') return null;
    const c = call as {
      type?: string;
      callee?: { type?: string; name?: string };
      arguments?: Array<{ type?: string; value?: unknown }>;
    };
    if (
      c.type === 'CallExpression' &&
      c.callee?.type === 'Identifier' &&
      c.callee.name === reqName &&
      c.arguments?.length === 1 &&
      c.arguments[0] &&
      typeof c.arguments[0].type === 'string'
    ) {
      return getLiteralModuleId(
        c.arguments[0] as { type: string; value?: unknown; name?: string }
      );
    }
    return null;
  };

  if (only.type === 'ExpressionStatement') {
    const expr = only.expression as {
      type?: string;
      left?: { type?: string; property?: { type?: string; name?: string } };
      right?: unknown;
    };
    if (
      expr?.type === 'AssignmentExpression' &&
      expr.left?.type === 'MemberExpression' &&
      expr.left.property?.name === 'exports'
    ) {
      return extractCallId(expr.right);
    }
  }
  if (only.type === 'ReturnStatement') {
    return extractCallId(only.argument);
  }
  return null;
}

function isEmptyStub(fnNode: { body?: { type: string; body?: unknown[] } }): boolean {
  return fnNode.body?.type === 'BlockStatement' && (fnNode.body.body?.length ?? 0) === 0;
}

function extractModuleQuickFacts(
  code: string,
  requireParamName: string | null
): {
  exports: string[];
  httpMethods: string[];
  storedProcedures: string[];
  envVars: string[];
  referencedModuleIds: string[];
  hasCustomSql: boolean;
} {
  const exportsSet = new Set<string>();
  const methodsSet = new Set<string>();
  const spSet = new Set<string>();
  const envSet = new Set<string>();
  const refsSet = new Set<string>();

  for (const m of code.matchAll(/\b(usp_[a-zA-Z0-9_]+)\b/gi)) {
    if (m[1]) spSet.add(m[1]);
  }
  for (const m of code.matchAll(/process\.env\.([A-Z0-9_]+)/g)) {
    if (m[1]) envSet.add(m[1]);
  }

  let parsed: ParsedAst | null = null;
  try {
    parsed = parser.parse(code, {
      sourceType: 'unambiguous',
      plugins: ['jsx', 'typescript', 'decorators-legacy'],
    });
  } catch {
    try {
      parsed = parser.parse(`function __df_scan__() {\n${code}\n}`, {
        sourceType: 'unambiguous',
        plugins: ['jsx', 'typescript', 'decorators-legacy'],
      });
    } catch {
      parsed = null;
    }
  }

  if (parsed) {
    traverse(parsed, {
      CallExpression(nodePath) {
        const callee = nodePath.node.callee;
        const arg0 = nodePath.node.arguments[0];
        const arg1 = nodePath.node.arguments[1];

        if (
          requireParamName &&
          callee.type === 'Identifier' &&
          callee.name === requireParamName &&
          arg0 &&
          (arg0.type === 'NumericLiteral' || arg0.type === 'StringLiteral')
        ) {
          refsSet.add(String(arg0.value));
        }

        if (
          callee.type === 'MemberExpression' &&
          callee.property.type === 'Identifier' &&
          callee.property.name === 'd' &&
          arg1?.type === 'ObjectExpression'
        ) {
          for (const prop of arg1.properties) {
            if (prop.type === 'ObjectProperty' || prop.type === 'ObjectMethod') {
              const name = getPropertyKeyName(
                prop.key as { type: string; name?: string; value?: unknown }
              );
              if (name) {
                exportsSet.add(name);
                if (HTTP_METHODS.has(name)) methodsSet.add(name);
              }
            }
          }
        }

        if (
          callee.type === 'MemberExpression' &&
          callee.property.type === 'Identifier' &&
          callee.property.name === 'execute' &&
          arg0?.type === 'StringLiteral'
        ) {
          const spName = arg0.value.trim();
          if (spName && !SQL_DRIVER_INTERNALS.has(spName.toLowerCase())) {
            spSet.add(spName);
          }
        }
      },
      ExportNamedDeclaration(nodePath) {
        const decl = nodePath.node.declaration;
        if (
          decl &&
          (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') &&
          decl.id
        ) {
          exportsSet.add(decl.id.name);
          if (HTTP_METHODS.has(decl.id.name)) methodsSet.add(decl.id.name);
        }
        if (decl?.type === 'VariableDeclaration') {
          for (const d of decl.declarations) {
            if (d.id.type === 'Identifier') {
              exportsSet.add(d.id.name);
              if (HTTP_METHODS.has(d.id.name)) methodsSet.add(d.id.name);
            }
          }
        }
        for (const spec of nodePath.node.specifiers) {
          if (spec.type === 'ExportSpecifier') {
            const name =
              spec.exported.type === 'Identifier' ? spec.exported.name : spec.exported.value;
            exportsSet.add(name);
            if (HTTP_METHODS.has(name)) methodsSet.add(name);
          }
        }
      },
      MemberExpression(nodePath) {
        const obj = nodePath.node.object;
        const prop = nodePath.node.property;
        if (
          obj.type === 'MemberExpression' &&
          obj.object.type === 'Identifier' &&
          obj.object.name === 'process' &&
          obj.property.type === 'Identifier' &&
          obj.property.name === 'env'
        ) {
          if (!nodePath.node.computed && prop.type === 'Identifier') {
            envSet.add(prop.name);
          } else if (nodePath.node.computed && prop.type === 'StringLiteral') {
            envSet.add(prop.value);
          }
        }
      },
    });
  } else if (requireParamName) {
    const escaped = requireParamName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`\\b${escaped}\\(\\s*['"]?([a-zA-Z0-9_]+)['"]?\\s*\\)`, 'g');
    for (const m of code.matchAll(re)) {
      if (m[1]) refsSet.add(m[1]);
    }
  }

  const sort = (s: Set<string>) => [...s].sort((a, b) => a.localeCompare(b));
  return {
    exports: sort(exportsSet),
    httpMethods: sort(methodsSet),
    storedProcedures: sort(spSet),
    envVars: sort(envSet),
    referencedModuleIds: [...refsSet].sort((a, b) =>
      a.localeCompare(b, undefined, { numeric: true })
    ),
    hasCustomSql: spSet.size > 0,
  };
}

function matchSingleRule(
  code: string,
  rule: VendorRule
): { pkg: string; hits: number; strongHit: boolean } | null {
  let hits = 0;
  for (const marker of rule.markers) {
    if (code.includes(marker)) hits += 1;
  }
  const strongHit = rule.strongMarkers.some((m) => code.includes(m));
  if (hits >= rule.minMarkerHits || (strongHit && hits >= 2)) {
    return { pkg: rule.pkg, hits, strongHit };
  }
  return null;
}

function matchVendorRule(
  code: string,
  declaredDependencies: Set<string>,
  options?: { allowNextFrameworkRule?: boolean }
): { pkg: string; hits: number; strongHit: boolean } | null {
  let best: { pkg: string; hits: number; strongHit: boolean } | null = null;

  for (const rule of VENDOR_RULES) {
    if (
      rule.requirePackage &&
      declaredDependencies.size > 0 &&
      !declaredDependencies.has(rule.pkg)
    ) {
      continue;
    }

    const match = matchSingleRule(code, rule);
    if (match) {
      if (!best || match.hits > best.hits || (match.hits === best.hits && match.strongHit && !best.strongHit)) {
        best = match;
      }
    }
  }

  if (!best && options?.allowNextFrameworkRule !== false) {
    best = matchSingleRule(code, NEXT_FRAMEWORK_RULE);
  }

  return best;
}

function detectEmbeddedSdkPackage(
  filePath: string,
  rawCode: string,
  declaredDependencies: Set<string>
): string | null {
  const normalized = filePath.replace(/\\/g, '/');
  if (!normalized.includes('/app/api/')) {
    return null;
  }
  for (const pkg of ['square', 'stripe', 'plaid'] as const) {
    if (declaredDependencies.size > 0 && !declaredDependencies.has(pkg)) continue;
    const rule = VENDOR_RULES.find((r) => r.pkg === pkg);
    if (!rule) continue;
    const match = matchSingleRule(rawCode, rule);
    if (match && match.strongHit) {
      return pkg;
    }
  }
  return null;
}

function hasGoldenBusinessSignals(code: string, storedProcedures?: string[]): boolean {
  if ((storedProcedures?.length ?? 0) > 0) return true;
  return GOLDEN_BUSINESS_RE.test(code);
}

function hasCustomBusinessEnvVar(envVars: string[]): boolean {
  return envVars.some((name) => !SDK_RUNTIME_ENV_RE.test(name));
}

/**
 * Poda por alcanzabilidad (BFS) para rutas servidor con SDK embebido (square/stripe/plaid).
 * Arranca en `entryModuleId` y NO cruza nodos semilla `vendor_dependency`.
 */
export function pruneUnreachableVendorModules(
  modules: RawWebpackModuleInfo[],
  initialVendorIds: Set<string>,
  options: {
    dominantSdkPackage: string;
    protectedModuleIds: Set<string>;
  }
): Set<string> {
  const pruned = new Set<string>();
  if (initialVendorIds.size < 2) {
    return pruned;
  }

  const byId = new Map<string, RawWebpackModuleInfo>();
  for (const mod of modules) {
    byId.set(mod.moduleId, mod);
  }

  const entryId =
    modules.find((m) => m.entryModuleId !== null)?.entryModuleId !== undefined &&
    modules.find((m) => m.entryModuleId !== null)?.entryModuleId !== null
      ? String(modules.find((m) => m.entryModuleId !== null)!.entryModuleId)
      : null;
  if (!entryId || !byId.has(entryId)) {
    return pruned;
  }

  const reachable = new Set<string>();
  const queue: string[] = [entryId];
  while (queue.length > 0) {
    const currentId = queue.shift()!;
    if (reachable.has(currentId)) continue;
    // Detener BFS en nodos semilla vendor_dependency para no alcanzar hijos internos del SDK
    if (initialVendorIds.has(currentId) && currentId !== entryId) continue;

    reachable.add(currentId);
    const mod = byId.get(currentId);
    if (!mod) continue;
    for (const refId of mod.referencedModuleIds) {
      if (!reachable.has(refId) && byId.has(refId) && !initialVendorIds.has(refId)) {
        queue.push(refId);
      }
    }
  }

  for (const mod of modules) {
    if (mod.isShim || mod.isStub || mod.reexportTargetId) continue;
    if (initialVendorIds.has(mod.moduleId)) continue;
    if (reachable.has(mod.moduleId)) continue;
    if (mod.moduleId === entryId || options.protectedModuleIds.has(mod.moduleId)) continue;
    if (hasGoldenBusinessSignals(mod.bodyCode, mod.storedProcedures)) continue;
    if (hasCustomBusinessEnvVar(mod.envVars)) continue;

    pruned.add(mod.moduleId);
  }

  return pruned;
}

/**
 * Clasificador determinista a nivel de modulo Webpack (incluye filtro intra-ruta de SDKs).
 */
export function classifyVendorModule(
  code: string,
  options: {
    filePath: string;
    layer: AppLayer;
    declaredDependencies: Set<string>;
    storedProcedures?: string[];
    httpMethods?: string[];
    isEntryModule?: boolean;
    callsBusinessModule?: boolean;
    embeddedSdkPackage?: string | null;
  }
): VendorClassification {
  const trimmed = code.trim();
  const normalizedPath = options.filePath.replace(/\\/g, '/');
  const isPageOrLayout = isNextAppPageOrLayout(normalizedPath);

  // Regla de oro para NO perder negocio (entrada de ruta, NextResponse, usp_*, SQL, req.json, getServerSession o llamada a modulo de negocio como 41222/8563)
  if (
    options.isEntryModule ||
    options.callsBusinessModule ||
    hasGoldenBusinessSignals(trimmed, options.storedProcedures) ||
    (options.httpMethods?.length ?? 0) > 0 ||
    ROUTE_HANDLER_RE.test(trimmed)
  ) {
    return { isVendor: false, skipCategory: null, matchedVendorPackage: null, reason: null };
  }

  // Proteger submodulos con mssql/next-auth frente a descarte por firmas jose (ej. 7025.js mixto)
  const hasAuthOrSqlPkg = JOSE_SUBMODULE_PROTECT_RE.test(trimmed);

  // Trivial stub (< 65 chars sin SPs, sin rutas, sin exports de negocio)
  if (trimmed.length < TRIVIAL_STUB_MAX_CHARS && !/\bexport\b/.test(trimmed)) {
    return {
      isVendor: false,
      skipCategory: 'trivial_stub',
      matchedVendorPackage: null,
      reason: `Fragmento trivial (< ${TRIVIAL_STUB_MAX_CHARS} chars)`,
    };
  }

  // Runtime interno Next.js (nunca marcar page.js/layout.js como vendor_dependency: 'next')
  if (isNextRuntimeBoilerplate(trimmed, normalizedPath)) {
    return {
      isVendor: false,
      skipCategory: 'framework_runtime',
      matchedVendorPackage: 'next',
      reason: 'Boilerplate interno del runtime de Next.js',
    };
  }

  // No marcar como vendor componentes de app cliente salvo match fuerte de react-dom/scheduler/swr internals
  const isStaticAppChunk =
    options.layer === 'frontend_react' && normalizedPath.includes('/static/chunks/app/');

  const match = matchVendorRule(trimmed, options.declaredDependencies, {
    allowNextFrameworkRule: !isPageOrLayout,
  });
  if (match) {
    if (match.pkg === 'jose' && hasAuthOrSqlPkg) {
      return { isVendor: false, skipCategory: null, matchedVendorPackage: null, reason: null };
    }
    if (isStaticAppChunk && !['react-dom', 'scheduler', 'swr'].includes(match.pkg)) {
      return { isVendor: false, skipCategory: null, matchedVendorPackage: null, reason: null };
    }
    if (isStaticAppChunk && /\buse client\b/.test(trimmed) && !match.strongHit) {
      return { isVendor: false, skipCategory: null, matchedVendorPackage: null, reason: null };
    }
    return {
      isVendor: true,
      skipCategory: 'vendor_dependency',
      matchedVendorPackage: match.pkg,
      reason: `Libreria vendor detectada (${match.pkg}, ${match.hits} firmas)`,
    };
  }

  // Filtro intra-ruta para modulos internos de SDKs embebidos (ej. square/charge/route.js)
  if (options.embeddedSdkPackage) {
    let sdkHits = 0;
    for (const marker of EMBEDDED_SDK_INTERNAL_MARKERS) {
      if (trimmed.includes(marker)) sdkHits += 1;
    }
    const isLargeDtoClass =
      trimmed.length >= 600 &&
      /\b(?:class\s+\w+(?:Error|Client|Serializer|Schema|Request|Response)?\b|extends\s+\w*Error\b|object\s*\(\s*\{|serialization)/.test(
        trimmed
      );
    const hasSdkName =
      trimmed.toLowerCase().includes(options.embeddedSdkPackage) ||
      sdkHits >= 2 ||
      isLargeDtoClass;

    if (hasSdkName && (sdkHits >= 1 || isLargeDtoClass)) {
      return {
        isVendor: true,
        skipCategory: 'vendor_dependency',
        matchedVendorPackage: options.embeddedSdkPackage,
        reason: `Modulo interno de SDK embebido (${options.embeddedSdkPackage}, ${sdkHits} firmas)`,
      };
    }
  }

  return { isVendor: false, skipCategory: null, matchedVendorPackage: null, reason: null };
}

/**
 * Clasificador determinista a nivel de archivo (chunks servidor, polyfills y bundles hash frontend).
 */
export function classifyVendorFile(
  file: Pick<DiscoveredFile, 'relativePath' | 'layer' | 'sizeBytes'> & { fileName?: string },
  rawCode: string,
  declaredDependencies: Set<string>,
  modules: RawWebpackModuleInfo[] = []
): VendorClassification {
  const normalizedPath = file.relativePath.replace(/\\/g, '/');
  const fileName = file.fileName ?? path.basename(normalizedPath);

  // Nunca clasificar paginas reales de App Router (`app/**/page.js|layout.js`) como vendor_dependency: 'next'
  if (isNextAppPageOrLayout(normalizedPath)) {
    return { isVendor: false, skipCategory: null, matchedVendorPackage: null, reason: null };
  }

  const isServerChunk = normalizedPath.includes('/server/chunks/');
  const isFrontendVendorCandidate =
    normalizedPath.includes('/static/chunks/') && !normalizedPath.includes('/static/chunks/app/');
  const isChunkFile = isServerChunk || isFrontendVendorCandidate;

  const hasCustomSp = CUSTOM_SP_RE.test(rawCode) || modules.some((m) => m.hasCustomSql);
  const hasSharedBusinessSignal = SHARED_BUSINESS_PROTECT_RE.test(rawCode) || hasCustomSp;
  const hasApiRoute =
    normalizedPath.includes('/app/api/') ||
    modules.some((m) => m.httpMethods.length > 0 && !isServerChunk) ||
    /\bNextResponse\b/.test(rawCode);

  if (hasCustomSp || hasApiRoute || (isServerChunk && hasSharedBusinessSignal)) {
    return { isVendor: false, skipCategory: null, matchedVendorPackage: null, reason: null };
  }

  // Reglas definitivas v2.1.2 para shared/chunks/*.js sin NextResponse/usp_*/.execute(/pool.request(/getServerSession
  if (isServerChunk && !hasSharedBusinessSignal) {
    // 1. Zod (3128.js, 4395.js): ignora menciones sueltas `api/` en strings/comentarios de zod
    const zodHits = (rawCode.match(ZOD_SIGNATURE_RE) ?? []).length;
    if (zodHits >= 10) {
      return {
        isVendor: true,
        skipCategory: 'vendor_dependency',
        matchedVendorPackage: 'zod',
        reason: `Chunk vendor zod (${Math.round(file.sizeBytes / 1024)} KB, ${zodHits} firmas zod)`,
      };
    }

    // 2. next/dist (9543.js) -> framework_runtime (no vendor_dependency)
    const nextDistHits = (rawCode.match(NEXT_DIST_RE) ?? []).length;
    if (nextDistHits >= 5) {
      return {
        isVendor: true,
        skipCategory: 'framework_runtime',
        matchedVendorPackage: 'next',
        reason: `Chunk runtime Next.js (${Math.round(file.sizeBytes / 1024)} KB, ${nextDistHits} refs next/dist)`,
      };
    }

    // 3. No descartar archivos mixtos con mssql/next-auth (ej. 7025.js): filtrar por submodulo
    if (JOSE_SUBMODULE_PROTECT_RE.test(rawCode)) {
      return { isVendor: false, skipCategory: null, matchedVendorPackage: null, reason: null };
    }
  }

  if (isChunkFile) {
    const fileVendor = matchVendorRule(rawCode, declaredDependencies, {
      allowNextFrameworkRule: true,
    });
    if (fileVendor) {
      if (file.sizeBytes > VENDOR_LARGE_FILE_BYTES) {
        return {
          isVendor: true,
          skipCategory: 'vendor_dependency',
          matchedVendorPackage: fileVendor.pkg,
          reason: `Chunk vendor grande (${Math.round(file.sizeBytes / 1024)} KB, ${fileVendor.pkg}, ${fileVendor.hits} firmas)`,
        };
      }

      const realMods = modules.filter((m) => !m.isStub && !m.isShim && !m.reexportTargetId);
      if (realMods.length === 0) {
        return {
          isVendor: true,
          skipCategory: 'vendor_dependency',
          matchedVendorPackage: fileVendor.pkg,
          reason: `Chunk vendor (${fileVendor.pkg}, ${fileVendor.hits} firmas)`,
        };
      }

      const vendorModsCount = realMods.filter((m) =>
        classifyVendorModule(m.bodyCode, {
          filePath: normalizedPath,
          layer: file.layer,
          declaredDependencies,
          storedProcedures: m.storedProcedures,
          httpMethods: m.httpMethods,
        }).isVendor
      ).length;

      if (
        vendorModsCount === realMods.length ||
        (fileVendor.strongHit && vendorModsCount >= Math.ceil(realMods.length * 0.6)) ||
        (fileVendor.pkg === 'readable-stream' && fileVendor.hits >= 3)
      ) {
        return {
          isVendor: true,
          skipCategory: 'vendor_dependency',
          matchedVendorPackage: fileVendor.pkg,
          reason: `Chunk vendor (${fileVendor.pkg}, ${vendorModsCount}/${realMods.length} modulos vendor, ${fileVendor.hits} firmas)`,
        };
      }
    }

    // Bundles hash grandes de terceros en frontend_react/chunks/ (> 100 KB) sin /api/ ni logica propia
    if (
      isThirdPartyFrontendHashChunk(normalizedPath, fileName) &&
      file.sizeBytes > FRONTEND_VENDOR_HASH_BYTES
    ) {
      const hasAppHints = FRONTEND_APP_HINT_RE.test(rawCode);
      if (fileVendor || !hasAppHints) {
        return {
          isVendor: true,
          skipCategory: 'vendor_dependency',
          matchedVendorPackage: fileVendor?.pkg ?? 'frontend-vendor',
          reason: `Bundle hash frontend vendor (${Math.round(file.sizeBytes / 1024)} KB, ${fileVendor?.pkg ?? 'sin rutas /api/ ni SPs'})`,
        };
      }
    }
  }

  return { isVendor: false, skipCategory: null, matchedVendorPackage: null, reason: null };
}

/**
 * Desminificacion determinista via Babel AST:
 * `!0` -> `true`, `!1` -> `false`, `void 0` -> `undefined`,
 * `(0, f.d_)()` -> `f.d_()`, y separacion segura de SequenceExpression.
 */
export async function deminifyCodeDeterministic(rawCode: string): Promise<string> {
  let ast: ParsedAst;
  try {
    ast = parser.parse(rawCode, {
      sourceType: 'unambiguous',
      plugins: ['jsx', 'typescript', 'decorators-legacy'],
    });
  } catch {
    return rawCode.trim();
  }

  traverse(ast, {
    UnaryExpression(nodePath) {
      const node = nodePath.node;
      if (
        node.operator === '!' &&
        node.argument.type === 'NumericLiteral' &&
        (node.argument.value === 0 || node.argument.value === 1)
      ) {
        nodePath.replaceWith({
          type: 'BooleanLiteral',
          value: node.argument.value === 0,
        } as never);
        return;
      }

      if (
        node.operator === 'void' &&
        node.argument.type === 'NumericLiteral' &&
        node.argument.value === 0
      ) {
        nodePath.replaceWith({
          type: 'Identifier',
          name: 'undefined',
        } as never);
      }
    },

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

    ExpressionStatement(nodePath) {
      const expr = nodePath.node.expression;
      if (expr.type === 'SequenceExpression' && expr.expressions.length > 1) {
        const statements = expr.expressions.map((subExpr) => ({
          type: 'ExpressionStatement' as const,
          expression: subExpr,
        }));
        nodePath.replaceWithMultiple(statements as never[]);
      }
    },

    ReturnStatement(nodePath) {
      const arg = nodePath.node.argument;
      if (!arg || arg.type !== 'SequenceExpression' || arg.expressions.length <= 1) {
        return;
      }
      const leading = arg.expressions.slice(0, -1).map((subExpr) => ({
        type: 'ExpressionStatement' as const,
        expression: subExpr,
      }));
      const lastExpr = arg.expressions[arg.expressions.length - 1];
      if (!lastExpr) return;
      const returnNode = {
        type: 'ReturnStatement' as const,
        argument: lastExpr,
      };
      if (nodePath.parentPath.isBlockStatement() || nodePath.parentPath.isProgram()) {
        nodePath.replaceWithMultiple([...leading, returnNode] as never[]);
      } else {
        nodePath.replaceWith({
          type: 'BlockStatement' as const,
          body: [...leading, returnNode],
        } as never);
      }
    },
  });

  const generated = generate(ast.program).code;
  try {
    return (await prettier.format(generated, { parser: 'babel' })).trim();
  } catch {
    return generated.trim();
  }
}

function isRuntimeFilename(fileName: string, layer: AppLayer, relativePrefix: string): boolean {
  if (relativePrefix === '.next/server/pages' && NEXT_PAGES_RUNTIME_BASENAMES.has(fileName.toLowerCase())) {
    return true;
  }
  const patterns = layer === 'frontend_react' ? STATIC_RUNTIME_FILENAMES : SERVER_RUNTIME_FILENAMES;
  return patterns.some((re) => re.test(fileName));
}

function deriveRouteFromPath(relativePath: string): string | null {
  const normalized = relativePath.replace(/\\/g, '/');
  const match = normalized.match(
    /(?:^|\/)\.next\/server\/(?:app|pages)\/(.*?)(?:\/(?:route|page|layout|loading|error))?\.[cm]?[jt]sx?$/i
  );
  if (!match || match[1] === undefined) return null;
  const clean = match[1]
    .replace(/\/\([^/]+\)/g, '')
    .replace(/^\([^/]+\)\/?/, '')
    .replace(/\/+/g, '/')
    .replace(/^\/|\/$/g, '');
  return clean ? `/${clean}` : '/';
}

function resolveBackendFileKind(relativePath: string): BackendFileKind {
  const normalized = relativePath.replace(/\\/g, '/');
  if (/\/route\.[cm]?[jt]sx?$/i.test(normalized) || normalized.includes('/app/api/')) {
    return 'api_route';
  }
  return 'page_server';
}

function collectAssignmentExpressionsFromStatements(stmts: BabelNode[]): Array<{
  left: { type: string; property?: { type: string; name?: string } };
  right: BabelNode;
}> {
  const found: Array<{
    left: { type: string; property?: { type: string; name?: string } };
    right: BabelNode;
  }> = [];

  const pushExpr = (expr: unknown): void => {
    if (!expr || typeof expr !== 'object') return;
    const node = expr as {
      type?: string;
      expressions?: unknown[];
      left?: { type: string; property?: { type: string; name?: string } };
      right?: BabelNode;
    };
    if (node.type === 'SequenceExpression' && Array.isArray(node.expressions)) {
      for (const sub of node.expressions) pushExpr(sub);
      return;
    }
    if (node.type === 'AssignmentExpression' && node.left && node.right) {
      found.push({ left: node.left, right: node.right });
    }
  };

  for (const stmt of stmts) {
    if (stmt?.type === 'ExpressionStatement') {
      pushExpr(stmt.expression);
    }
  }
  return found;
}

function extractWebpackModulesFromObject(
  modulesObj: { properties: Array<{ type: string; key?: unknown; value?: unknown }> },
  meta: {
    sourceFile: string;
    mirrorPath: string;
    layer: AppLayer;
    bundleKind: 'server' | 'client';
    webpackChunkId: number | string | null;
    entryModuleId: number | string | null;
    externalChunkIds: number[];
  }
): RawWebpackModuleInfo[] {
  const result: RawWebpackModuleInfo[] = [];

  for (const prop of modulesObj.properties) {
    if (prop.type !== 'ObjectProperty') continue;
    const moduleId = getLiteralModuleId(
      prop.key as { type: string; value?: unknown; name?: string }
    );
    if (moduleId === null) continue;

    const value = prop.value as {
      type: string;
      params?: Array<{ type: string; name?: string }>;
      body?: { type: string; body?: BabelNode[] };
    };
    if (value.type !== 'ArrowFunctionExpression' && value.type !== 'FunctionExpression') {
      continue;
    }

    const reqParam = value.params?.[2];
    const requireParamName = reqParam?.type === 'Identifier' ? reqParam.name ?? null : null;

    if (isEmptyStub(value)) {
      result.push({
        moduleId,
        ...meta,
        requireParamName,
        isStub: true,
        isShim: false,
        requiredPackage: null,
        reexportTargetId: null,
        bodyCode: '',
        exports: [],
        httpMethods: [],
        hasCustomSql: false,
        storedProcedures: [],
        envVars: [],
        referencedModuleIds: [],
      });
      continue;
    }

    const shimPkg = extractRequireShim(value);
    if (shimPkg !== null) {
      result.push({
        moduleId,
        ...meta,
        requireParamName,
        isStub: false,
        isShim: true,
        requiredPackage: shimPkg,
        reexportTargetId: null,
        bodyCode: `module.exports = require(${JSON.stringify(shimPkg)});`,
        exports: [],
        httpMethods: [],
        hasCustomSql: false,
        storedProcedures: [],
        envVars: [],
        referencedModuleIds: [],
      });
      continue;
    }

    const reexportTargetId = extractReexportTargetId(value);
    const bodyNodes: BabelNode[] =
      value.body?.type === 'BlockStatement' && Array.isArray(value.body.body)
        ? value.body.body
        : value.body
          ? [value.body as unknown as BabelNode]
          : [];
    const bodyCode = bodyNodes.map((n) => generate(n).code).join('\n');
    const facts = extractModuleQuickFacts(bodyCode, requireParamName);

    result.push({
      moduleId,
      ...meta,
      requireParamName,
      isStub: false,
      isShim: false,
      requiredPackage: null,
      reexportTargetId,
      bodyCode,
      exports: facts.exports,
      httpMethods: facts.httpMethods,
      hasCustomSql: facts.hasCustomSql,
      storedProcedures: facts.storedProcedures,
      envVars: facts.envVars,
      referencedModuleIds: reexportTargetId
        ? [...new Set([...facts.referencedModuleIds, reexportTargetId])]
        : facts.referencedModuleIds,
    });
  }

  return result;
}

function extractRawWebpackModules(
  rawCode: string,
  file: DiscoveredFile
): RawWebpackModuleInfo[] {
  let ast: ParsedAst;
  try {
    ast = parser.parse(rawCode, {
      sourceType: 'unambiguous',
      plugins: ['jsx', 'typescript', 'decorators-legacy'],
    });
  } catch {
    return [];
  }

  const collected: RawWebpackModuleInfo[] = [];

  // 1. Bundles server (`<obj>.modules = { ... }`), soportando IIFEs y SequenceExpression minificadas
  let serverStmts: BabelNode[] = ast.program.body;
  if (ast.program.body.length === 1) {
    const first = ast.program.body[0];
    if (first?.type === 'ExpressionStatement') {
      let expr: unknown = first.expression;
      if (expr && typeof expr === 'object' && (expr as { type?: string }).type === 'UnaryExpression') {
        expr = (expr as { argument?: unknown }).argument;
      }
      if (expr && typeof expr === 'object' && (expr as { type?: string }).type === 'CallExpression') {
        const callee = (
          expr as { callee?: { type?: string; body?: { type?: string; body?: BabelNode[] } } }
        ).callee;
        if (
          callee &&
          (callee.type === 'ArrowFunctionExpression' || callee.type === 'FunctionExpression') &&
          callee.body?.type === 'BlockStatement' &&
          Array.isArray(callee.body.body)
        ) {
          serverStmts = callee.body.body;
        }
      }
    }
  }

  interface ModulesObjectShape {
    properties: Array<{ type: string; key?: unknown; value?: unknown }>;
  }
  let serverModulesObj: ModulesObjectShape | null = null;
  let serverChunkId: number | string | null = null;
  let externalChunkIds: number[] = [];
  let entryModuleId: number | string | null = null;

  for (const assign of collectAssignmentExpressionsFromStatements(serverStmts)) {
    if (assign.left.type !== 'MemberExpression') continue;
    const prop = assign.left.property;
    if (
      prop?.type === 'Identifier' &&
      prop.name === 'modules' &&
      assign.right.type === 'ObjectExpression'
    ) {
      serverModulesObj = assign.right as unknown as ModulesObjectShape;
    } else if (prop?.type === 'Identifier' && prop.name === 'id') {
      const id = getLiteralModuleId(
        assign.right as unknown as { type: string; value?: unknown; name?: string }
      );
      if (id !== null) serverChunkId = id;
    }
  }

  if (serverModulesObj) {
    traverse(ast, {
      CallExpression(nodePath) {
        const callee = nodePath.node.callee;
        if (
          callee.type === 'MemberExpression' &&
          callee.property.type === 'Identifier' &&
          callee.property.name === 'X' &&
          nodePath.node.arguments[1]?.type === 'ArrayExpression'
        ) {
          const ids: number[] = [];
          for (const el of nodePath.node.arguments[1].elements) {
            if (el?.type === 'NumericLiteral') ids.push(el.value);
          }
          if (ids.length > 0) externalChunkIds = ids;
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
          entryModuleId = getLiteralModuleId(
            nodePath.node.right as { type: string; value?: unknown; name?: string }
          );
        }
      },
    });

    collected.push(
      ...extractWebpackModulesFromObject(serverModulesObj, {
        sourceFile: file.relativePath,
        mirrorPath: file.mirrorPath,
        layer: file.layer,
        bundleKind: 'server',
        webpackChunkId: serverChunkId,
        entryModuleId,
        externalChunkIds,
      })
    );
    return collected;
  }

  // 2. Bundles cliente `(self.webpackChunk... = ...).push([[ids], { ... }])`
  traverse(ast, {
    CallExpression(nodePath) {
      const callee = nodePath.node.callee;
      if (
        callee.type !== 'MemberExpression' ||
        callee.property.type !== 'Identifier' ||
        callee.property.name !== 'push'
      ) {
        return;
      }
      const objCode = generate(callee.object).code;
      if (!objCode.includes('webpackChunk')) return;

      const arg0 = nodePath.node.arguments[0];
      if (!arg0 || arg0.type !== 'ArrayExpression') return;
      const chunkIdsEl = arg0.elements[0];
      const modulesEl = arg0.elements[1];
      if (!modulesEl || modulesEl.type !== 'ObjectExpression') return;

      let clientChunkId: number | string | null = null;
      if (chunkIdsEl?.type === 'ArrayExpression' && chunkIdsEl.elements[0]) {
        clientChunkId = getLiteralModuleId(
          chunkIdsEl.elements[0] as { type: string; value?: unknown; name?: string }
        );
      }

      collected.push(
        ...extractWebpackModulesFromObject(modulesEl as unknown as ModulesObjectShape, {
          sourceFile: file.relativePath,
          mirrorPath: file.mirrorPath,
          layer: file.layer,
          bundleKind: 'client',
          webpackChunkId: clientChunkId,
          entryModuleId: null,
          externalChunkIds: [],
        })
      );
    },
  });

  return collected;
}

export function resolveModuleTarget(
  moduleId: string,
  moduleMap: GlobalModuleMap,
  visited: Set<string> = new Set()
): ResolvedModuleRef {
  if (visited.has(moduleId)) {
    return { moduleId, target: moduleId, kind: 'unresolved', exports: [] };
  }
  visited.add(moduleId);

  const entry = moduleMap.byId.get(moduleId);
  if (!entry) {
    return { moduleId, target: moduleId, kind: 'unresolved', exports: [] };
  }

  if (entry.requiredPackage) {
    if (isNodeBuiltin(entry.requiredPackage)) {
      return { moduleId, target: entry.requiredPackage, kind: 'builtin', exports: [] };
    }
    return { moduleId, target: entry.requiredPackage, kind: 'package', exports: [] };
  }

  if (entry.reexportTargetId) {
    const resolved = resolveModuleTarget(entry.reexportTargetId, moduleMap, visited);
    if (resolved.kind !== 'unresolved') {
      return {
        moduleId,
        target: resolved.target,
        kind: resolved.kind,
        exports: resolved.exports,
      };
    }
  }

  if (entry.isVendor && entry.matchedVendorPackage) {
    return {
      moduleId,
      target: entry.matchedVendorPackage,
      kind: 'package',
      exports: [],
    };
  }

  return {
    moduleId,
    target: `${entry.layer}/${entry.mirrorPath}`,
    kind: 'cross_file',
    exports: entry.exports,
  };
}

export function formatResolvedDepAnnotation(ref: ResolvedModuleRef): string {
  if (ref.kind === 'cross_file' && ref.exports.length > 0) {
    return `// [dep] ${ref.moduleId} -> ${ref.target} (exports: ${ref.exports.join(', ')})`;
  }
  return `// [dep] ${ref.moduleId} -> ${ref.target}`;
}

async function readDeclaredDependencies(rootDir: string): Promise<{
  packageJsonPath: string | null;
  declaredDependencies: string[];
}> {
  const candidates = [
    path.join(rootDir, 'package.json'),
    path.join(rootDir, '.next', 'standalone', 'package.json'),
  ];
  for (const pkgPath of candidates) {
    if (!(await pathExists(pkgPath))) continue;
    try {
      const raw = JSON.parse(await fs.readFile(pkgPath, 'utf-8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
      };
      const names = new Set<string>([
        ...Object.keys(raw.dependencies ?? {}),
        ...Object.keys(raw.devDependencies ?? {}),
        ...Object.keys(raw.optionalDependencies ?? {}),
      ]);
      return {
        packageJsonPath: pkgPath,
        declaredDependencies: [...names].sort((a, b) => a.localeCompare(b)),
      };
    } catch {
      return { packageJsonPath: pkgPath, declaredDependencies: [] };
    }
  }
  return { packageJsonPath: null, declaredDependencies: [] };
}

async function collectJsFilesRecursive(
  baseDir: string,
  currentDir: string,
  layer: AppLayer,
  mirrorPrefix: string,
  relativePrefix: string,
  outFiles: DiscoveredFile[],
  skippedRuntime: SkippedFileEntry[]
): Promise<void> {
  if (!(await pathExists(currentDir))) return;
  const entries = await fs.readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      await collectJsFilesRecursive(
        baseDir,
        fullPath,
        layer,
        mirrorPrefix,
        relativePrefix,
        outFiles,
        skippedRuntime
      );
      continue;
    }

    if (
      !entry.name.endsWith('.js') &&
      !entry.name.endsWith('.mjs') &&
      !entry.name.endsWith('.cjs')
    ) {
      continue;
    }
    if (entry.name.endsWith('.nft.json') || entry.name.startsWith('.env')) {
      continue;
    }

    const stat = await fs.stat(fullPath);
    const subRel = path.relative(baseDir, fullPath).replace(/\\/g, '/');
    const relativePath = `${relativePrefix}/${subRel}`.replace(/\/+/g, '/');
    const mirrorPath = `${mirrorPrefix}/${subRel}`.replace(/\/+/g, '/');

    if (isRuntimeFilename(entry.name, layer, relativePrefix)) {
      skippedRuntime.push({
        relativePath,
        layer,
        sizeBytes: stat.size,
        skipCategory: 'framework_runtime',
        matchedVendorPackage: 'next',
        reason: `Artefacto runtime/manifiesto Next.js ignorado (${entry.name})`,
      });
      continue;
    }

    outFiles.push({
      absolutePath: fullPath,
      relativePath,
      mirrorPath,
      layer,
      sizeBytes: stat.size,
      fileName: entry.name,
    });
  }
}

export async function resolveProjectRoot(
  targetArg: string,
  inputDir: string,
  cwd: string = process.cwd()
): Promise<string> {
  if (path.isAbsolute(targetArg)) {
    return path.normalize(targetArg);
  }

  const cleanInput = inputDir
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
  const cleanArg = targetArg
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');

  if (cleanInput && (cleanArg === cleanInput || cleanArg.startsWith(`${cleanInput}/`))) {
    return path.resolve(cwd, cleanArg);
  }

  const directCandidate = path.resolve(cwd, cleanArg);
  if (await pathExists(directCandidate)) {
    return directCandidate;
  }

  return path.resolve(cwd, cleanInput || 'input', cleanArg);
}

export async function discoverNextProject(
  rootInput: string,
  options?: { projectName?: string; inputDir?: string; cwd?: string }
): Promise<DiscoveredProject> {
  const cwd = options?.cwd ?? process.cwd();
  const rootDir = await resolveProjectRoot(rootInput, options?.inputDir ?? 'input', cwd);
  const projectName = options?.projectName || path.basename(rootDir) || 'epay';

  const { packageJsonPath, declaredDependencies } = await readDeclaredDependencies(rootDir);

  const nextDir = path.join(rootDir, '.next');
  const standaloneNext = path.join(rootDir, '.next', 'standalone', '.next');
  const rootServerExists = await pathExists(path.join(nextDir, 'server'));
  const standaloneServerExists = await pathExists(path.join(standaloneNext, 'server'));

  const serverNextDir = rootServerExists
    ? nextDir
    : standaloneServerExists
      ? standaloneNext
      : nextDir;
  const staticNextDir = (await pathExists(path.join(nextDir, 'static')))
    ? nextDir
    : standaloneNext;

  const files: DiscoveredFile[] = [];
  const skippedRuntimeFiles: SkippedFileEntry[] = [];

  await collectJsFilesRecursive(
    path.join(serverNextDir, 'server', 'app'),
    path.join(serverNextDir, 'server', 'app'),
    'backend_nextjs',
    'app',
    '.next/server/app',
    files,
    skippedRuntimeFiles
  );
  await collectJsFilesRecursive(
    path.join(serverNextDir, 'server', 'pages'),
    path.join(serverNextDir, 'server', 'pages'),
    'backend_nextjs',
    'pages',
    '.next/server/pages',
    files,
    skippedRuntimeFiles
  );
  await collectJsFilesRecursive(
    path.join(serverNextDir, 'server', 'chunks'),
    path.join(serverNextDir, 'server', 'chunks'),
    'shared',
    'chunks',
    '.next/server/chunks',
    files,
    skippedRuntimeFiles
  );
  await collectJsFilesRecursive(
    path.join(staticNextDir, 'static', 'chunks'),
    path.join(staticNextDir, 'static', 'chunks'),
    'frontend_react',
    'chunks',
    '.next/static/chunks',
    files,
    skippedRuntimeFiles
  );

  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  skippedRuntimeFiles.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  return {
    rootDir,
    nextDir: serverNextDir,
    projectName,
    packageJsonPath,
    declaredDependencies,
    files,
    skippedRuntimeFiles,
  };
}

function computeEtaFromFiles(files: RecoveredFileEntry[], skipDocs: boolean): ProjectEtaEstimate {
  const fastOnlyChunks = files.reduce((acc, f) => acc + f.fastChunksCount, 0);
  const nightlyChunks = files.reduce((acc, f) => acc + f.nightlyChunksCount, 0);
  const docsForFastChunks = skipDocs ? 0 : fastOnlyChunks;
  const docsForNightlyChunks = skipDocs ? 0 : nightlyChunks;
  const docsChunks = docsForFastChunks + docsForNightlyChunks;

  const fastOnlySeconds = Math.round(
    (fastOnlyChunks > 0 ? 3 : 0) +
      fastOnlyChunks * BENCH_EMBED_SEC_PER_CHUNK +
      fastOnlyChunks * BENCH_15B_SEC +
      docsForFastChunks * BENCH_GRANITE_SEC
  );
  const includeNightlySeconds = Math.round(
    (fastOnlyChunks + nightlyChunks > 0 ? 3 : 0) +
      (fastOnlyChunks + nightlyChunks) * BENCH_EMBED_SEC_PER_CHUNK +
      fastOnlyChunks * BENCH_15B_SEC +
      nightlyChunks * BENCH_7B_SEC +
      docsChunks * BENCH_GRANITE_SEC
  );

  return {
    fastOnlyChunks,
    docsForFastChunks,
    nightlyChunks,
    docsForNightlyChunks,
    docsChunks,
    fastOnlySeconds,
    includeNightlySeconds,
  };
}

function classifyChunkSpeed(params: {
  code: string;
  storedProcedures: string[];
  httpMethods: string[];
  hasTryCatch: boolean;
}): { isShortSpWrapper: boolean; isComplexNightly: boolean } {
  const hasSql = params.storedProcedures.length > 0;
  const tokenEst = estimateTokens(params.code);
  const isShortSpWrapper =
    hasSql &&
    params.storedProcedures.length <= 1 &&
    !params.hasTryCatch &&
    params.httpMethods.length < 2 &&
    params.code.trim().length <= SHORT_SP_MAX_CHARS &&
    tokenEst <= SHORT_SP_MAX_TOKENS;

  const isComplexNightly =
    !isShortSpWrapper &&
    (params.storedProcedures.length >= 2 ||
      (hasSql && params.hasTryCatch) ||
      (hasSql && params.code.trim().length > SHORT_SP_MAX_CHARS) ||
      params.httpMethods.length >= 2 ||
      tokenEst >= 350);

  return { isShortSpWrapper, isComplexNightly };
}

export class ProjectScannerService {
  private readonly metadataExtractor: AstMetadataExtractor;

  constructor(metadataExtractor?: AstMetadataExtractor) {
    this.metadataExtractor = metadataExtractor ?? new AstMetadataExtractor();
  }

  buildGlobalModuleMap(
    parsedFiles: Array<{
      file: DiscoveredFile;
      rawCode: string;
      modules: RawWebpackModuleInfo[];
    }>,
    declaredDependencies: Set<string>
  ): GlobalModuleMap {
    const entries = new Map<string, GlobalModuleEntry[]>();
    const byId = new Map<string, GlobalModuleEntry>();

    for (const item of parsedFiles) {
      const fileVendor = classifyVendorFile(
        item.file,
        item.rawCode,
        declaredDependencies,
        item.modules
      );
      const embeddedSdkPackage = detectEmbeddedSdkPackage(
        item.file.relativePath,
        item.rawCode,
        declaredDependencies
      );

      for (const mod of item.modules) {
        let isVendor = false;
        let matchedVendorPackage: string | null = null;
        let skipCategory: SkipCategory | null = null;

        if (mod.isStub) {
          skipCategory = 'trivial_stub';
        } else if (mod.isShim) {
          skipCategory = 'framework_runtime';
        } else if (fileVendor.isVendor) {
          isVendor = fileVendor.skipCategory !== 'framework_runtime';
          matchedVendorPackage = fileVendor.matchedVendorPackage;
          skipCategory = fileVendor.skipCategory ?? 'vendor_dependency';
        } else if (!mod.reexportTargetId) {
          const isEntryModule =
            mod.entryModuleId !== null && mod.moduleId === String(mod.entryModuleId);
          const modClass = classifyVendorModule(mod.bodyCode, {
            filePath: item.file.relativePath,
            layer: item.file.layer,
            declaredDependencies,
            storedProcedures: mod.storedProcedures,
            httpMethods: mod.httpMethods,
            isEntryModule,
            embeddedSdkPackage,
          });
          isVendor = modClass.isVendor;
          matchedVendorPackage = modClass.matchedVendorPackage;
          skipCategory = modClass.skipCategory;
        }

        const entry: GlobalModuleEntry = {
          moduleId: mod.moduleId,
          sourceFile: item.file.relativePath,
          mirrorPath: item.file.mirrorPath,
          layer: item.file.layer,
          reexportTargetId: mod.reexportTargetId,
          requiredPackage: mod.requiredPackage,
          exports: mod.exports,
          hasCustomSql: mod.hasCustomSql,
          storedProcedures: mod.storedProcedures,
          codeLength: mod.bodyCode.length,
          isVendor,
          matchedVendorPackage,
          skipCategory,
        };

        const list = entries.get(mod.moduleId) ?? [];
        list.push(entry);
        entries.set(mod.moduleId, list);

        const prev = byId.get(mod.moduleId);
        if (
          !prev ||
          (!prev.requiredPackage && entry.requiredPackage) ||
          (prev.skipCategory !== null && entry.skipCategory === null)
        ) {
          byId.set(mod.moduleId, entry);
        }
      }
    }

    return { entries, byId, declaredDependencies };
  }

  private referencesBusinessModule(
    referencedModuleIds: string[],
    moduleMap: GlobalModuleMap,
    currentFilePath: string
  ): boolean {
    for (const refId of referencedModuleIds) {
      const target = moduleMap.byId.get(refId);
      if (!target) continue;
      if (target.sourceFile !== currentFilePath && target.skipCategory === null && !target.isVendor) {
        return true;
      }
    }
    return false;
  }

  async scanProject(
    rootInput: string,
    options?: {
      projectName?: string;
      inputDir?: string;
      cwd?: string;
      maxChunkChars?: number;
      skipDocs?: boolean;
    }
  ): Promise<ProjectScanResult> {
    const project = await discoverNextProject(rootInput, options);
    const declaredDepsSet = new Set(project.declaredDependencies);
    const maxChunkChars = options?.maxChunkChars ?? 2000;
    const skipDocs = Boolean(options?.skipDocs);

    const loadedFiles: Array<{
      file: DiscoveredFile;
      rawCode: string;
      modules: RawWebpackModuleInfo[];
    }> = [];

    for (const file of project.files) {
      const rawCode = await fs.readFile(file.absolutePath, 'utf-8');
      const modules = extractRawWebpackModules(rawCode, file);
      loadedFiles.push({ file, rawCode, modules });
    }

    const moduleMap = this.buildGlobalModuleMap(loadedFiles, declaredDepsSet);

    const recoveredFiles: RecoveredFileEntry[] = [];
    const skippedFiles: SkippedFileEntry[] = [...project.skippedRuntimeFiles];
    let skippedVendorModules = 0;
    let skippedStubModules = 0;
    let skippedShimModules = 0;
    let totalBusinessModules = 0;
    let estimatedBusinessChunks = 0;

    for (const item of loadedFiles) {
      const fileVendor = classifyVendorFile(
        item.file,
        item.rawCode,
        declaredDepsSet,
        item.modules
      );

      if (fileVendor.isVendor) {
        // Tambien acumular shims y stubs reales presentes dentro del archivo vendor/runtime
        for (const mod of item.modules) {
          if (mod.isShim || mod.reexportTargetId) skippedShimModules += 1;
          else if (mod.isStub) skippedStubModules += 1;
        }
        skippedFiles.push({
          relativePath: item.file.relativePath,
          layer: item.file.layer,
          sizeBytes: item.file.sizeBytes,
          skipCategory: fileVendor.skipCategory ?? 'vendor_dependency',
          matchedVendorPackage: fileVendor.matchedVendorPackage,
          reason: fileVendor.reason ?? 'Archivo clasificado como vendor',
        });
        continue;
      }

      const embeddedSdkPackage = detectEmbeddedSdkPackage(
        item.file.relativePath,
        item.rawCode,
        declaredDepsSet
      );
      const isPageServer =
        item.file.layer === 'backend_nextjs' &&
        resolveBackendFileKind(item.file.relativePath) === 'page_server';

      if (item.modules.length > 0) {
        const businessSections: RecoveredModuleSection[] = [];
        const fileRefsMap = new Map<string, ResolvedModuleRef>();
        const fileExports = new Set<string>();
        const fileMethods = new Set<string>();
        const fileSps = new Set<string>();
        const fileEnv = new Set<string>();
        const externalChunkIds = new Set<number>();
        let fileSkippedVendorMods = 0;

        // Pre-clasificacion de modulos para poda BFS en rutas con SDK embebido
        const initialVendorIds = new Set<string>();
        const protectedModuleIds = new Set<string>();
        const preClassified = new Map<string, VendorClassification>();

        for (const mod of item.modules) {
          for (const cid of mod.externalChunkIds) externalChunkIds.add(cid);
          if (mod.isStub || mod.isShim || mod.reexportTargetId) continue;

          const isEntry =
            mod.entryModuleId !== null && mod.moduleId === String(mod.entryModuleId);
          const callsBusinessModule = this.referencesBusinessModule(
            mod.referencedModuleIds,
            moduleMap,
            item.file.relativePath
          );
          if (isEntry || callsBusinessModule) {
            protectedModuleIds.add(mod.moduleId);
          }

          const modClass = classifyVendorModule(mod.bodyCode, {
            filePath: item.file.relativePath,
            layer: item.file.layer,
            declaredDependencies: declaredDepsSet,
            storedProcedures: mod.storedProcedures,
            httpMethods: isPageServer ? [] : mod.httpMethods,
            isEntryModule: isEntry,
            callsBusinessModule,
            embeddedSdkPackage,
          });
          preClassified.set(mod.moduleId, modClass);
          if (modClass.isVendor) {
            initialVendorIds.add(mod.moduleId);
          }
        }

        const bfsPrunedIds =
          embeddedSdkPackage && !isPageServer && item.file.layer === 'backend_nextjs'
            ? pruneUnreachableVendorModules(item.modules, initialVendorIds, {
                dominantSdkPackage: embeddedSdkPackage,
                protectedModuleIds,
              })
            : new Set<string>();

        // Reflejar modulos podados por BFS en moduleMap para que auto.ts tampoco los encole
        if (bfsPrunedIds.size > 0 && embeddedSdkPackage) {
          for (const prunedId of bfsPrunedIds) {
            const list = moduleMap.entries.get(prunedId);
            if (list) {
              for (const entry of list) {
                if (entry.sourceFile === item.file.relativePath) {
                  entry.isVendor = true;
                  entry.matchedVendorPackage = embeddedSdkPackage;
                  entry.skipCategory = 'vendor_dependency';
                }
              }
            }
            const byIdEntry = moduleMap.byId.get(prunedId);
            if (byIdEntry && byIdEntry.sourceFile === item.file.relativePath) {
              byIdEntry.isVendor = true;
              byIdEntry.matchedVendorPackage = embeddedSdkPackage;
              byIdEntry.skipCategory = 'vendor_dependency';
            }
          }
        }

        for (const mod of item.modules) {
          if (mod.isStub) {
            skippedStubModules += 1;
            continue;
          }
          if (mod.isShim || mod.reexportTargetId) {
            skippedShimModules += 1;
            continue;
          }

          if (bfsPrunedIds.has(mod.moduleId)) {
            skippedVendorModules += 1;
            fileSkippedVendorMods += 1;
            continue;
          }

          const isEntry =
            mod.entryModuleId !== null && mod.moduleId === String(mod.entryModuleId);
          const modClass =
            preClassified.get(mod.moduleId) ??
            classifyVendorModule(mod.bodyCode, {
              filePath: item.file.relativePath,
              layer: item.file.layer,
              declaredDependencies: declaredDepsSet,
              storedProcedures: mod.storedProcedures,
              httpMethods: isPageServer ? [] : mod.httpMethods,
              isEntryModule: isEntry,
              embeddedSdkPackage,
            });

          if (modClass.skipCategory === 'trivial_stub') {
            skippedStubModules += 1;
            continue;
          }
          if (modClass.isVendor) {
            skippedVendorModules += 1;
            fileSkippedVendorMods += 1;
            continue;
          }
          if (modClass.skipCategory === 'framework_runtime') {
            continue;
          }

          const resolvedRefs = this.resolveModuleRefsForList(
            mod.referencedModuleIds,
            moduleMap,
            item.file.relativePath
          );
          for (const ref of resolvedRefs) {
            fileRefsMap.set(`${ref.moduleId}:${ref.target}`, ref);
          }

          const deminifiedCode = await deminifyCodeDeterministic(mod.bodyCode);
          const effectiveMethods = isPageServer ? [] : mod.httpMethods;
          const secTryCatch = /\btry\s*\{/.test(deminifiedCode);
          const secSpeed = classifyChunkSpeed({
            code: deminifiedCode,
            storedProcedures: mod.storedProcedures,
            httpMethods: effectiveMethods,
            hasTryCatch: secTryCatch,
          });
          const secChunks = Math.max(1, Math.ceil(deminifiedCode.length / maxChunkChars));

          for (const e of mod.exports) fileExports.add(e);
          for (const m of effectiveMethods) fileMethods.add(m);
          for (const sp of mod.storedProcedures) fileSps.add(sp);
          for (const ev of mod.envVars) fileEnv.add(ev);

          businessSections.push({
            moduleId: mod.moduleId,
            isEntry,
            deminifiedCode,
            exports: mod.exports,
            httpMethods: effectiveMethods,
            storedProcedures: mod.storedProcedures,
            envVars: mod.envVars,
            resolvedRefs,
            estimatedChunks: secChunks,
            isShortSpWrapper: secSpeed.isShortSpWrapper,
            isComplexNightly: secSpeed.isComplexNightly,
          });
        }

        if (businessSections.length === 0) {
          skippedFiles.push({
            relativePath: item.file.relativePath,
            layer: item.file.layer,
            sizeBytes: item.file.sizeBytes,
            skipCategory: 'framework_runtime',
            matchedVendorPackage: 'next',
            reason:
              fileSkippedVendorMods > 0
                ? `Solo shims/runtime y ${fileSkippedVendorMods} modulos vendor`
                : 'Solo contiene shims, stubs o boilerplate runtime de Next.js',
          });
          continue;
        }

        totalBusinessModules += businessSections.length;
        const resolvedRefs = [...fileRefsMap.values()].sort((a, b) =>
          a.moduleId.localeCompare(b.moduleId, undefined, { numeric: true })
        );
        const route = deriveRouteFromPath(item.file.relativePath);
        const routes = route ? [route] : [];
        const sortedExports = [...fileExports].sort((a, b) => a.localeCompare(b));
        const sortedMethods = [...fileMethods].sort((a, b) => a.localeCompare(b));
        const sortedSps = [...fileSps].sort((a, b) => a.localeCompare(b));
        const sortedEnv = [...fileEnv].sort((a, b) => a.localeCompare(b));
        const sortedExtChunks = [...externalChunkIds].sort((a, b) => a - b);

        const headerLines = buildRecoveredHeaderLines({
          projectName: project.projectName,
          relativePath: item.file.relativePath,
          layer: item.file.layer,
          moduleIds: businessSections.map((s) => s.moduleId),
          httpMethods: sortedMethods,
          storedProcedures: sortedSps,
          exports: sortedExports,
          envVars: sortedEnv,
          externalChunkIds: sortedExtChunks,
          skippedVendorModules: fileSkippedVendorMods,
          resolvedRefs,
        });

        const bodyBlocks = businessSections.map((sec) => {
          const label = sec.isEntry
            ? `// === Modulo entry_${sec.moduleId} ===`
            : `// === Modulo mod_${sec.moduleId} ===`;
          const secDeps = sec.resolvedRefs
            .filter((r) => r.kind === 'package' || r.kind === 'cross_file')
            .map(formatResolvedDepAnnotation);
          return [label, ...secDeps, sec.deminifiedCode].join('\n');
        });

        const recoveredCode = `${headerLines.join('\n')}\n\n${bodyBlocks.join('\n\n')}\n`;
        const nightlyChunksCount = businessSections
          .filter((s) => s.isComplexNightly)
          .reduce((sum, s) => sum + s.estimatedChunks, 0);
        const fastChunksCount = businessSections
          .filter((s) => !s.isComplexNightly)
          .reduce((sum, s) => sum + s.estimatedChunks, 0);
        const estChunks = Math.max(1, fastChunksCount + nightlyChunksCount);
        estimatedBusinessChunks += estChunks;

        const hasTryCatch = businessSections.some((s) => /\btry\s*\{/.test(s.deminifiedCode));
        const isShortSpWrapper = businessSections.some((s) => s.isShortSpWrapper) && nightlyChunksCount === 0;
        const isComplexNightly = nightlyChunksCount > 0;
        const fileKind: RecoveredFileEntry['fileKind'] =
          item.file.layer === 'backend_nextjs'
            ? resolveBackendFileKind(item.file.relativePath)
            : item.file.layer === 'shared'
              ? 'shared_chunk'
              : 'frontend_chunk';

        recoveredFiles.push({
          absolutePath: item.file.absolutePath,
          relativePath: item.file.relativePath,
          mirrorPath: item.file.mirrorPath,
          outputRelativePath: `recovered/${item.file.layer}/${item.file.mirrorPath}`,
          layer: item.file.layer,
          fileKind,
          sizeBytes: item.file.sizeBytes,
          contentSha256: createHash('sha256').update(item.rawCode, 'utf-8').digest('hex'),
          moduleIds: businessSections.map((s) => s.moduleId),
          httpMethods: sortedMethods,
          routes,
          storedProcedures: sortedSps,
          envVars: sortedEnv,
          exports: sortedExports,
          externalChunkIds: sortedExtChunks,
          resolvedRefs,
          recoveredCode,
          sections: businessSections,
          estTokens: estimateTokens(bodyBlocks.join('\n')),
          estimatedBusinessChunks: estChunks,
          fastChunksCount,
          nightlyChunksCount,
          skippedVendorModules: fileSkippedVendorMods,
          hasTryCatch,
          isComplexNightly,
          isShortSpWrapper,
        });
      } else {
        // Archivo JS normal (no Webpack IIFE ni push)
        const fileClass = classifyVendorModule(item.rawCode, {
          filePath: item.file.relativePath,
          layer: item.file.layer,
          declaredDependencies: declaredDepsSet,
        });
        if (fileClass.skipCategory !== null) {
          skippedFiles.push({
            relativePath: item.file.relativePath,
            layer: item.file.layer,
            sizeBytes: item.file.sizeBytes,
            skipCategory: fileClass.skipCategory,
            matchedVendorPackage: fileClass.matchedVendorPackage,
            reason: fileClass.reason ?? 'Archivo omitido',
          });
          continue;
        }

        const facts = this.metadataExtractor.extract(item.rawCode, {
          filePath: item.file.relativePath,
          layer: item.file.layer,
        });
        const deminifiedCode = await deminifyCodeDeterministic(item.rawCode);
        const derivedRoute = deriveRouteFromPath(item.file.relativePath);
        const effectiveMethods = isPageServer ? [] : facts.astHttpMethods;
        const speed = classifyChunkSpeed({
          code: deminifiedCode,
          storedProcedures: facts.astSqlArtifacts.storedProcedures,
          httpMethods: effectiveMethods,
          hasTryCatch: facts.astMetadata.hasTryCatch,
        });
        const headerLines = buildRecoveredHeaderLines({
          projectName: project.projectName,
          relativePath: item.file.relativePath,
          layer: item.file.layer,
          moduleIds: [],
          httpMethods: effectiveMethods,
          storedProcedures: facts.astSqlArtifacts.storedProcedures,
          exports: facts.astExports,
          envVars: facts.astLiterals.envVars,
          externalChunkIds: [],
          skippedVendorModules: 0,
          resolvedRefs: [],
        });
        const recoveredCode = `${headerLines.join('\n')}\n\n${deminifiedCode}\n`;
        const estChunks = Math.max(1, Math.ceil(deminifiedCode.length / maxChunkChars));
        estimatedBusinessChunks += estChunks;
        totalBusinessModules += 1;

        const fileKind: RecoveredFileEntry['fileKind'] =
          item.file.layer === 'backend_nextjs'
            ? resolveBackendFileKind(item.file.relativePath)
            : item.file.layer === 'shared'
              ? 'shared_chunk'
              : 'frontend_chunk';

        recoveredFiles.push({
          absolutePath: item.file.absolutePath,
          relativePath: item.file.relativePath,
          mirrorPath: item.file.mirrorPath,
          outputRelativePath: `recovered/${item.file.layer}/${item.file.mirrorPath}`,
          layer: item.file.layer,
          fileKind,
          sizeBytes: item.file.sizeBytes,
          contentSha256: createHash('sha256').update(item.rawCode, 'utf-8').digest('hex'),
          moduleIds: [],
          httpMethods: effectiveMethods,
          routes: derivedRoute ? [derivedRoute] : [],
          storedProcedures: facts.astSqlArtifacts.storedProcedures,
          envVars: facts.astLiterals.envVars,
          exports: facts.astExports,
          externalChunkIds: [],
          resolvedRefs: [],
          recoveredCode,
          sections: [
            {
              moduleId: 'full_module',
              isEntry: true,
              deminifiedCode,
              exports: facts.astExports,
              httpMethods: effectiveMethods,
              storedProcedures: facts.astSqlArtifacts.storedProcedures,
              envVars: facts.astLiterals.envVars,
              resolvedRefs: [],
              estimatedChunks: estChunks,
              isShortSpWrapper: speed.isShortSpWrapper,
              isComplexNightly: speed.isComplexNightly,
            },
          ],
          estTokens: facts.astMetadata.tokenEstimate,
          estimatedBusinessChunks: estChunks,
          fastChunksCount: speed.isComplexNightly ? 0 : estChunks,
          nightlyChunksCount: speed.isComplexNightly ? estChunks : 0,
          skippedVendorModules: 0,
          hasTryCatch: facts.astMetadata.hasTryCatch,
          isComplexNightly: speed.isComplexNightly,
          isShortSpWrapper: speed.isShortSpWrapper,
        });
      }
    }

    const allSps = new Set<string>();
    const allEnv = new Set<string>();
    for (const rf of recoveredFiles) {
      for (const sp of rf.storedProcedures) allSps.add(sp);
      for (const ev of rf.envVars) allEnv.add(ev);
    }

    const skippedVendorFiles = skippedFiles.filter(
      (s) => s.skipCategory === 'vendor_dependency'
    ).length;
    const skippedRuntimeFilesCount = skippedFiles.filter(
      (s) => s.skipCategory === 'framework_runtime'
    ).length;
    const apiRoutesCount = recoveredFiles.filter((f) => f.fileKind === 'api_route').length;
    const serverPagesCount = recoveredFiles.filter((f) => f.fileKind === 'page_server').length;
    const sharedChunksCount = recoveredFiles.filter((f) => f.layer === 'shared').length;
    const frontendChunksCount = recoveredFiles.filter((f) => f.layer === 'frontend_react').length;

    const coreFiles = recoveredFiles.filter(isCoreBusinessFile);
    const coreEstimatedChunks = coreFiles.reduce((acc, f) => acc + f.estimatedBusinessChunks, 0);

    const summary: ProjectScanSummary = {
      totalFilesDiscovered: project.files.length + project.skippedRuntimeFiles.length,
      businessFiles: recoveredFiles.length,
      skippedVendorFiles,
      skippedRuntimeFiles: skippedRuntimeFilesCount,
      skippedVendorModules,
      skippedStubModules,
      skippedShimModules,
      totalBusinessModules,
      estimatedBusinessChunks,
      apiRoutesCount,
      serverPagesCount,
      sharedChunksCount,
      frontendChunksCount,
      coreBusinessFiles: coreFiles.length,
      coreEstimatedChunks,
      uniqueStoredProcedures: [...allSps].sort((a, b) => a.localeCompare(b)),
      uniqueEnvVars: [...allEnv].sort((a, b) => a.localeCompare(b)),
    };

    const etaEstimate = computeEtaFromFiles(recoveredFiles, skipDocs);
    const coreEtaEstimate = computeEtaFromFiles(coreFiles, skipDocs);

    const projectIndex: ProjectIndexJson = {
      version: '2.1.2',
      projectName: project.projectName,
      generatedAt: new Date().toISOString(),
      rootDir: project.rootDir,
      declaredDependencies: project.declaredDependencies,
      summary,
      etaEstimate,
      coreEtaEstimate,
      apiRoutes: recoveredFiles
        .filter((f) => f.layer === 'backend_nextjs')
        .map((f) => ({
          type: f.fileKind === 'api_route' ? 'api_route' : 'page_server',
          route: f.routes[0] ?? deriveRouteFromPath(f.relativePath) ?? f.mirrorPath,
          relativePath: f.relativePath,
          recoveredFile: f.outputRelativePath,
          httpMethods: f.httpMethods,
          storedProcedures: f.storedProcedures,
          exports: f.exports,
          externalChunkIds: f.externalChunkIds,
          skippedVendorModules: f.skippedVendorModules,
          resolvedRefs: f.resolvedRefs
            .filter((r) => r.kind === 'package' || r.kind === 'cross_file')
            .map((r) => `${r.moduleId} -> ${r.target}`),
        })),
      sharedChunks: recoveredFiles
        .filter((f) => f.layer === 'shared')
        .map((f) => ({
          relativePath: f.relativePath,
          recoveredFile: f.outputRelativePath,
          moduleIds: f.moduleIds,
          storedProcedures: f.storedProcedures,
          exports: f.exports,
          resolvedRefs: f.resolvedRefs
            .filter((r) => r.kind === 'package' || r.kind === 'cross_file')
            .map((r) => `${r.moduleId} -> ${r.target}`),
        })),
      frontendChunks: recoveredFiles
        .filter((f) => f.layer === 'frontend_react')
        .map((f) => ({
          relativePath: f.relativePath,
          recoveredFile: f.outputRelativePath,
          moduleIds: f.moduleIds,
          exports: f.exports,
          resolvedRefs: f.resolvedRefs
            .filter((r) => r.kind === 'package' || r.kind === 'cross_file')
            .map((r) => `${r.moduleId} -> ${r.target}`),
        })),
      skippedFiles,
      moduleMap: [...moduleMap.byId.values()]
        .filter((e) => e.skipCategory !== 'trivial_stub')
        .map((e) => {
          const resolved = resolveModuleTarget(e.moduleId, moduleMap);
          return {
            moduleId: e.moduleId,
            resolvedTarget: resolved.kind === 'unresolved' ? null : resolved.target,
            sourceFile: e.sourceFile,
            layer: e.layer,
            exports: e.exports,
            skipCategory: e.skipCategory,
          };
        })
        .sort((a, b) => a.moduleId.localeCompare(b.moduleId, undefined, { numeric: true })),
    };

    const projectMapMarkdown = buildProjectMapMarkdown(projectIndex);

    return {
      project,
      moduleMap,
      recoveredFiles,
      skippedFiles,
      summary,
      etaEstimate,
      coreEtaEstimate,
      projectIndex,
      projectMapMarkdown,
    };
  }

  resolveModuleRefsForList(
    moduleIds: string[],
    moduleMap: GlobalModuleMap,
    currentFilePath: string
  ): ResolvedModuleRef[] {
    const out: ResolvedModuleRef[] = [];
    for (const id of moduleIds) {
      const entry = moduleMap.byId.get(id);
      if (
        entry &&
        entry.sourceFile === currentFilePath &&
        !entry.requiredPackage &&
        !entry.reexportTargetId
      ) {
        continue;
      }
      const resolved = resolveModuleTarget(id, moduleMap);
      if (
        resolved.kind === 'package' ||
        resolved.kind === 'cross_file' ||
        resolved.kind === 'builtin'
      ) {
        out.push(resolved);
      }
    }
    return out;
  }

  resolveRefsForCodeSnippet(
    code: string,
    moduleMap: GlobalModuleMap,
    currentFilePath: string
  ): string[] {
    const foundIds = new Set<string>();
    for (const m of code.matchAll(/\b[a-zA-Z_$][\w$]*\(\s*['"]?(\d{2,})['"]?\s*\)/g)) {
      if (m[1]) foundIds.add(m[1]);
    }
    return this.resolveModuleRefsForList([...foundIds], moduleMap, currentFilePath)
      .filter((r) => r.kind === 'package' || r.kind === 'cross_file')
      .map((r) =>
        r.kind === 'cross_file' && r.exports.length > 0
          ? `${r.moduleId} -> ${r.target} (exports: ${r.exports.join(', ')})`
          : `${r.moduleId} -> ${r.target}`
      );
  }

  async writeRecoveredArtifacts(
    scanResult: ProjectScanResult,
    outputRoot: string
  ): Promise<{ projectOutDir: string; writtenFiles: number }> {
    const projectOutDir = path.resolve(process.cwd(), outputRoot, scanResult.project.projectName);
    await fs.mkdir(projectOutDir, { recursive: true });

    let writtenFiles = 0;
    for (const rf of scanResult.recoveredFiles) {
      const targetPath = path.join(projectOutDir, rf.outputRelativePath);
      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      await fs.writeFile(targetPath, rf.recoveredCode, 'utf-8');
      writtenFiles += 1;
    }

    await fs.writeFile(
      path.join(projectOutDir, 'PROJECT_MAP.md'),
      scanResult.projectMapMarkdown,
      'utf-8'
    );
    await fs.writeFile(
      path.join(projectOutDir, 'project_index.json'),
      JSON.stringify(scanResult.projectIndex, null, 2),
      'utf-8'
    );

    return { projectOutDir, writtenFiles };
  }
}

function buildRecoveredHeaderLines(params: {
  projectName: string;
  relativePath: string;
  layer: AppLayer;
  moduleIds: string[];
  httpMethods: string[];
  storedProcedures: string[];
  exports: string[];
  envVars: string[];
  externalChunkIds: number[];
  skippedVendorModules: number;
  resolvedRefs: ResolvedModuleRef[];
}): string[] {
  const lines: string[] = [
    `// Recuperado deterministamente (v2.1.2 sin LLM) | proyecto=${params.projectName} | origen=${params.relativePath}`,
    `// Capa=${params.layer} | modulos=[${params.moduleIds.join(', ')}] | externalChunks=[${params.externalChunkIds.join(', ')}]${params.skippedVendorModules > 0 ? ` | vendorModsOmitidos=${params.skippedVendorModules}` : ''}`,
  ];

  const metaParts: string[] = [];
  if (params.httpMethods.length > 0) metaParts.push(`httpMethods=[${params.httpMethods.join(', ')}]`);
  if (params.storedProcedures.length > 0) metaParts.push(`storedProcedures=[${params.storedProcedures.join(', ')}]`);
  if (params.exports.length > 0) metaParts.push(`exports=[${params.exports.join(', ')}]`);
  if (params.envVars.length > 0) metaParts.push(`envVars=[${params.envVars.join(', ')}]`);
  if (metaParts.length > 0) {
    lines.push(`// ${metaParts.join(' | ')}`);
  }

  for (const ref of params.resolvedRefs) {
    if (ref.kind === 'package' || ref.kind === 'cross_file') {
      lines.push(formatResolvedDepAnnotation(ref));
    }
  }

  return lines;
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `~${mins} min`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return `~${hrs}h ${rem}m`;
}

export function buildProjectMapMarkdown(index: ProjectIndexJson): string {
  const s = index.summary;
  const lines: string[] = [
    `# PROJECT_MAP — \`${index.projectName}\` (v${index.version})`,
    '',
    `> Generado deterministamente (sin LLM) el ${index.generatedAt}.`,
    `> Origen: \`${index.rootDir}\``,
    '',
    '## Resumen Ejecutivo',
    '',
    '| Métrica | Valor |',
    '| --- | ---: |',
    `| Archivos JS descubiertos | ${s.totalFilesDiscovered} |`,
    `| Archivos de negocio recuperados (\`recovered/\`) | ${s.businessFiles} |`,
    `| API routes (\`api_route\`) | ${s.apiRoutesCount} |`,
    `| Páginas servidor (\`page_server\`) | ${s.serverPagesCount} |`,
    `| Chunks compartidos propios (\`shared\`) | ${s.sharedChunksCount} |`,
    `| Chunks cliente React (\`frontend_react\`) | ${s.frontendChunksCount} |`,
    `| Omitidos por \`vendor_dependency\` (archivos) | ${s.skippedVendorFiles} |`,
    `| Omitidos por \`vendor_dependency\` (módulos intra-ruta) | ${s.skippedVendorModules} |`,
    `| Omitidos por \`framework_runtime\` | ${s.skippedRuntimeFiles} |`,
    `| Shims omitidos (módulos internos) | ${s.skippedShimModules} |`,
    `| Stubs triviales omitidos (\`trivial_stub\`) | ${s.skippedStubModules} |`,
    `| Chunks de negocio estimados (\`--scope=all\`) | ${s.estimatedBusinessChunks} |`,
    `| Chunks core estimados (\`--scope=core\`: API + shared negocio) | ${s.coreEstimatedChunks} |`,
    `| Stored Procedures únicos (\`usp_*\` + \`.execute()\`) | ${s.uniqueStoredProcedures.length} |`,
    `| Variables \`process.env.*\` descubiertas | ${s.uniqueEnvVars.length} |`,
    '',
    '## Estimación de Tiempo LLM',
    '',
    '*(Benchmarks base: `1.5b` ~45s, `granite4` ~65s, `7b` ~260s, `embed` ~0.2s/chunk.)*',
    '',
    '| Modo / Scope | Chunks `1.5b` | Chunks `7b` | Docs `granite4` | ETA aproximada |',
    '| --- | ---: | ---: | ---: | --- |',
    `| \`--fast-only --scope=all\` | ${index.etaEstimate.fastOnlyChunks} | 0 (pendientes) | ${index.etaEstimate.docsForFastChunks} | ${formatDuration(index.etaEstimate.fastOnlySeconds)} |`,
    `| \`--include-nightly --scope=all\` | ${index.etaEstimate.fastOnlyChunks} | ${index.etaEstimate.nightlyChunks} | ${index.etaEstimate.docsChunks} | ${formatDuration(index.etaEstimate.includeNightlySeconds)} |`,
    `| \`--fast-only --scope=core\` | ${index.coreEtaEstimate.fastOnlyChunks} | 0 (pendientes) | ${index.coreEtaEstimate.docsForFastChunks} | ${formatDuration(index.coreEtaEstimate.fastOnlySeconds)} |`,
    `| \`--include-nightly --scope=core\` | ${index.coreEtaEstimate.fastOnlyChunks} | ${index.coreEtaEstimate.nightlyChunks} | ${index.coreEtaEstimate.docsChunks} | ${formatDuration(index.coreEtaEstimate.includeNightlySeconds)} |`,
    '',
    '## API Routes y Páginas Servidor (`backend_nextjs`)',
    '',
  ];

  if (index.apiRoutes.length === 0) {
    lines.push('_No se detectaron rutas backend._');
  } else {
    lines.push('| Tipo | Ruta | Métodos HTTP | Stored Procedures (`usp_*`) | Vendor mods omitidos | Archivo recuperado |');
    lines.push('| --- | --- | --- | --- | ---: | --- |');
    for (const r of index.apiRoutes) {
      lines.push(
        `| \`${r.type}\` | \`${r.route}\` | ${r.httpMethods.join(', ') || '-'} | ${r.storedProcedures.map((sp) => `\`${sp}\``).join(', ') || '-'} | ${r.skippedVendorModules} | \`${r.recoveredFile}\` |`
      );
    }
  }

  lines.push('', '## Chunks Compartidos Propios (`shared`)', '');
  if (index.sharedChunks.length === 0) {
    lines.push('_No se detectaron chunks compartidos propios._');
  } else {
    lines.push('| Chunk | Módulos | Stored Procedures | Exports | Archivo recuperado |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const c of index.sharedChunks) {
      lines.push(
        `| \`${c.relativePath}\` | ${c.moduleIds.join(', ') || '-'} | ${c.storedProcedures.map((sp) => `\`${sp}\``).join(', ') || '-'} | ${c.exports.join(', ') || '-'} | \`${c.recoveredFile}\` |`
      );
    }
  }

  lines.push('', '## Chunks Cliente React (`frontend_react`)', '');
  if (index.frontendChunks.length === 0) {
    lines.push('_No se detectaron chunks cliente React._');
  } else {
    lines.push('| Chunk | Módulos | Exports | Archivo recuperado |');
    lines.push('| --- | --- | --- | --- |');
    for (const f of index.frontendChunks) {
      lines.push(
        `| \`${f.relativePath}\` | ${f.moduleIds.join(', ') || '-'} | ${f.exports.join(', ') || '-'} | \`${f.recoveredFile}\` |`
      );
    }
  }

  lines.push('', '## Variables de Entorno (`process.env.*`)', '');
  if (index.summary.uniqueEnvVars.length === 0) {
    lines.push('_Ninguna detectada._');
  } else {
    lines.push(index.summary.uniqueEnvVars.map((v) => `- \`${v}\``).join('\n'));
  }

  lines.push('', '## Archivos Omitidos (`vendor_dependency` / `framework_runtime` / `trivial_stub`)', '');
  if (index.skippedFiles.length === 0) {
    lines.push('_Ningún archivo omitido._');
  } else {
    lines.push('| Archivo | Categoría | Paquete | Tamaño (KB) | Motivo |');
    lines.push('| --- | --- | --- | ---: | --- |');
    for (const sk of index.skippedFiles) {
      lines.push(
        `| \`${sk.relativePath}\` | \`${sk.skipCategory}\` | ${sk.matchedVendorPackage ? `\`${sk.matchedVendorPackage}\`` : '-'} | ${(sk.sizeBytes / 1024).toFixed(1)} | ${sk.reason} |`
      );
    }
  }

  lines.push('', '## Mapa Global de `moduleId` → Paquete / Archivo', '');
  const shownMap = index.moduleMap.filter((m) => m.resolvedTarget !== null).slice(0, 120);
  if (shownMap.length === 0) {
    lines.push('_Sin referencias resueltas._');
  } else {
    lines.push('| `moduleId` | Destino resuelto | Origen | Categoría |');
    lines.push('| --- | --- | --- | --- |');
    for (const entry of shownMap) {
      lines.push(
        `| \`${entry.moduleId}\` | \`${entry.resolvedTarget}\` | \`${entry.sourceFile}\` | ${entry.skipCategory ? `\`${entry.skipCategory}\`` : 'business'} |`
      );
    }
    if (index.moduleMap.length > shownMap.length) {
      lines.push(`\n_... y ${index.moduleMap.length - shownMap.length} entradas adicionales en \`project_index.json\`._`);
    }
  }

  return `${lines.join('\n')}\n`;
}
