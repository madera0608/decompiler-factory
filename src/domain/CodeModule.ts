// src/domain/CodeModule.ts
export type AppLayer = 'frontend_react' | 'backend_nestjs';
export type ModuleStatus = 'PENDING' | 'INDEXED' | 'QUEUED' | 'COMPLETED' | 'NEEDS_REVIEW' | 'FAILED';

export interface DependencyGraph {
  imports: string[];
  exports: string[];
  internalCalls: string[];
  externalApisOrDb: string[];
}

export interface CodeModule {
  id?: string;
  layer: AppLayer;
  filePath: string;
  chunkName: string;
  rawAstCode: string;
  dependencies?: DependencyGraph;
  embedding?: number[];
  reconstructedTs?: string;
  documentationMd?: string;
  status: ModuleStatus;
}
