// src/domain/types.ts

export type AppLayer = 'backend_nextjs' | 'frontend_react' | 'shared';

export type ModuleStatus =
  | 'AST_EXTRACTED'
  | 'SKIPPED_RUNTIME'
  | 'INDEXED'
  | 'TRIAGED'
  | 'EXTRACT_FAST_DONE'
  | 'DOCS_DONE'
  | 'COMPLETED'
  | 'NEEDS_REVIEW'
  | 'FAILED';

export type VisualArtifactStatus = 'PENDING' | 'COMPLETED' | 'NEEDS_REVIEW' | 'FAILED';

export type LockName = 'gpu-slot' | 'cpu-slot';

export type WorkerMode = 'embed' | 'triage' | 'day' | 'vision' | 'nightly';

export type TriageRoute = 'extract_fast' | 'docs_architect' | 'reconstruct_nightly';

export interface AstReactMeta {
  isClientComponent: boolean;
  isServerComponent: boolean;
  hasJsx: boolean;
  hooks: string[];
  components: string[];
}

export interface AstSqlArtifacts {
  usesMssql: boolean;
  storedProcedures: string[];
  verbs: string[];
  tables: string[];
}

export interface AstLiterals {
  envVars: string[];
  queues: string[];
  urls: string[];
  npmPackages: string[];
  httpStatuses: number[];
  headers: string[];
}

export type SkipCategory = 'vendor_dependency' | 'framework_runtime' | 'trivial_stub';

export interface AstMetadata {
  hasAsync: boolean;
  hasTryCatch: boolean;
  isRuntimeBoilerplate: boolean;
  headerContext: string;
  tokenEstimate: number;
  isIndivisible: boolean;
  nodeBuiltins?: string[];
  webpackChunkId?: number | string | null;
  webpackModuleId?: number | string | null;
  entryModuleId?: number | string | null;
  externalChunkIds?: number[];
  skippedShimCount?: number;
  skippedStubCount?: number;
  skipCategory?: SkipCategory;
  matchedVendorPackage?: string | null;
  resolvedModuleRefs?: string[];
}

export interface DeterministicAstFacts {
  astImports: string[];
  astExports: string[];
  astRoutes: string[];
  astHttpMethods: string[];
  astReactMeta: AstReactMeta;
  astSqlArtifacts: AstSqlArtifacts;
  astLiterals: AstLiterals;
  astMetadata: AstMetadata;
}

export interface ParsedChunkV2 extends DeterministicAstFacts {
  layer: AppLayer;
  filePath: string;
  chunkName: string;
  parentChunkName: string | null;
  partIndex: number | null;
  partTotal: number | null;
  contentSha256: string;
  rawAstCode: string;
  propagatedHttpMethods?: string[];
  status: 'AST_EXTRACTED' | 'SKIPPED_RUNTIME';
}

export interface TriageResult {
  route: TriageRoute;
  complexity: 'low' | 'medium' | 'high';
  domain: string;
  reason: string;
  needsReconstruction: boolean;
  routingSource?: 'ast_override' | 'llm_triage';
}

export interface FastExtractionResult {
  summary: string;
  renamedSymbols: Array<{ from: string; to: string }>;
  keyBehaviors: string[];
  needsArchitectDocs: boolean;
}

export interface ArchitectDocsResult {
  purpose: string;
  businessRules: string[];
  inputs: string[];
  outputs: string[];
  dependencies: string[];
  safeEditPoints: string[];
  risks: string[];
}

export interface NightlyReconstructionResult {
  typescript: string;
  summary: string;
  preservedNotes: string[];
}

export interface VisionOcrResult {
  visibleTitle: string;
  visibleTexts: string[];
  interactiveElements: string[];
  dataColumns: string[];
  routeOrSectionHint: string;
}

export interface ValidationReportV2 {
  isValid: boolean;
  syntaxErrors: string[];
  missingArtifacts: string[];
  minifiedTraces: string[];
  llmErrors: string[];
  repeatedArrayPaths: string[];
  warnings: string[];
  rawResponseHead?: string;
  rawResponseTail?: string;
}

export interface LlmExecutionTelemetry {
  modelName: string;
  endpoint: string;
  taskType: string;
  isRetry: boolean;
  doneReason: string | null;
  promptEvalCount: number | null;
  promptEvalCachedCount: number | null;
  evalCount: number | null;
  durationMs: number;
  numCtx: number | null;
  numPredict: number | null;
  numGpu: number | null;
  status: 'OK' | 'VALIDATION_WARNING' | 'ERROR';
  errorMessage: string | null;
}

export interface CodeModuleRecordV2 extends DeterministicAstFacts {
  id: string;
  projectName: string;
  layer: AppLayer;
  filePath: string;
  chunkName: string;
  parentChunkName: string | null;
  partIndex: number | null;
  partTotal: number | null;
  contentSha256: string;
  rawAstCode: string;
  triageResult: TriageResult | null;
  fastExtraction: FastExtractionResult | null;
  documentationJson: ArchitectDocsResult | null;
  documentationMd: string | null;
  reconstructedTs: string | null;
  validationReport: ValidationReportV2 | null;
  status: ModuleStatus;
}

export interface RagContextSnippet {
  id: string;
  chunkName: string;
  filePath: string;
  layer: AppLayer;
  excerpt: string;
  distance: number;
  astExports?: string[];
  usesMssql?: boolean;
  storedProcedures?: string[];
}

export interface RuntimeLockRecord {
  lockName: LockName;
  ownerId: string;
  workerMode: string;
  acquiredAt: string;
  expiresAt: string;
}

export interface QueueTaskBase {
  projectName: string;
  attempt?: number;
  enqueuedAt: string;
}

export interface EmbedTaskMessage extends QueueTaskBase {
  moduleId: string;
}

export interface TriageTaskMessage extends QueueTaskBase {
  moduleId: string;
}

export interface ExtractFastTaskMessage extends QueueTaskBase {
  moduleId: string;
  triageReason?: string;
}

export interface DocsArchitectTaskMessage extends QueueTaskBase {
  moduleId: string;
  triageReason?: string;
}

export interface ReconstructNightlyTaskMessage extends QueueTaskBase {
  moduleId: string;
  triageReason?: string;
}

export interface VisionOcrTaskMessage extends QueueTaskBase {
  artifactId: string;
  imagePath: string;
  routeHint?: string;
}

export interface DlqMessage {
  originalQueue: string;
  originalRoutingKey: string;
  errorReason: string;
  retryCount: number;
  failedAt: string;
  payload: unknown;
}
