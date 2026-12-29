// tests/v201-routing-and-cli.test.ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { resolveTargetDir } from '../src/workers/ingest.ts';
import {
  evaluateAstOverride,
  processNightlyMessage,
  processTriageMessage,
  resolveDeterministicRoute,
  shouldSendToArchitectDocs,
} from '../src/workers/runWorker.ts';
import { loadEnv } from '../src/config/env.ts';
import { RABBITMQ_TOPOLOGY } from '../src/config/models.ts';
import { CodeValidatorService } from '../src/infrastructure/validation/CodeValidatorService.ts';
import type { CodeModuleRecordV2, LlmExecutionTelemetry } from '../src/domain/types.ts';

function baseModule() {
  return {
    rawAstCode: 'export function helper(value) { return String(value).trim(); }',
    astRoutes: [] as string[],
    astHttpMethods: [] as string[],
    astSqlArtifacts: {
      usesMssql: false,
      storedProcedures: [] as string[],
      verbs: [] as string[],
      tables: [] as string[],
    },
    astLiterals: {
      envVars: [] as string[],
      queues: [] as string[],
      urls: [] as string[],
      npmPackages: [] as string[],
      httpStatuses: [] as number[],
      headers: [] as string[],
    },
    astMetadata: {
      hasAsync: false,
      hasTryCatch: false,
      isRuntimeBoilerplate: false,
      headerContext: '',
      tokenEstimate: 40,
      isIndivisible: false,
    },
  };
}

describe('ingest resolveTargetDir (sin input/input/)', () => {
  const cwd = path.resolve('/srv/decompiler-factory');

  it('normaliza relativa, prefijada con input/, ./input/ y absoluta', () => {
    const expected = path.resolve(cwd, 'input', 'prueba-api');
    assert.equal(resolveTargetDir('prueba-api', 'input', cwd), expected);
    assert.equal(resolveTargetDir('input/prueba-api', 'input', cwd), expected);
    assert.equal(resolveTargetDir('./input/prueba-api', 'input', cwd), expected);
    assert.equal(resolveTargetDir(expected, 'input', cwd), expected);
  });
});

describe('runWorker enrutamiento hibrido determinista v2.0.1', () => {
  it('omite boilerplate runtime sin encolar', () => {
    const mod = baseModule();
    mod.astMetadata.isRuntimeBoilerplate = true;
    const decision = resolveDeterministicRoute(mod);
    assert.equal(decision.skip, true);
  });

  it('fuerza reconstruct_nightly + needsReconstruction=true aunque qwen3:0.6b diga docs_architect/general/false', () => {
    const mod = baseModule();
    mod.astSqlArtifacts.usesMssql = true;
    mod.astSqlArtifacts.storedProcedures = ['usp_ach_consent_log_create'];
    mod.astHttpMethods = ['POST'];
    mod.astMetadata.hasTryCatch = true;
    mod.astMetadata.tokenEstimate = 420;

    const ambiguousLlm = {
      route: 'docs_architect' as const,
      complexity: 'medium' as const,
      domain: 'general',
      reason: '',
      needsReconstruction: false,
    };

    const decision = resolveDeterministicRoute(mod, ambiguousLlm);
    assert.equal(decision.skip, false);
    if (!decision.skip) {
      assert.equal(decision.triageResult.route, 'reconstruct_nightly');
      assert.equal(decision.triageResult.needsReconstruction, true);
      assert.equal(decision.triageResult.routingSource, 'ast_override');
      assert.ok(decision.triageResult.reason.length > 0);
    }
  });

  it('envia extracto corto con codigo minificado o paquete critico a extract_fast con ast_override', () => {
    const mod = baseModule();
    mod.rawAstCode = 'const f = (a, b, c) => (0, c.d)(a, b);';
    mod.astLiterals.npmPackages = ['zod'];
    mod.astMetadata.tokenEstimate = 60;

    const decision = resolveDeterministicRoute(mod, {
      route: 'docs_architect',
      complexity: 'low',
      domain: 'general',
      reason: '',
      needsReconstruction: false,
    });
    assert.equal(decision.skip, false);
    if (!decision.skip) {
      assert.equal(decision.triageResult.route, 'extract_fast');
      assert.equal(decision.triageResult.needsReconstruction, true);
      assert.equal(decision.triageResult.routingSource, 'ast_override');
    }
  });

  it('respeta llm_triage en helpers simples sin senales criticas', () => {
    const mod = baseModule();
    const decision = resolveDeterministicRoute(mod, {
      route: 'extract_fast',
      complexity: 'low',
      domain: 'formatting',
      reason: 'Funcion pura de string',
      needsReconstruction: false,
    });
    assert.equal(decision.skip, false);
    if (!decision.skip) {
      assert.equal(decision.triageResult.route, 'extract_fast');
      assert.equal(decision.triageResult.routingSource, 'llm_triage');
      assert.equal(decision.triageResult.reason, 'Funcion pura de string');
    }
  });

  it('shouldSendToArchitectDocs aplica regla determinista AST tras extract_fast', () => {
    const simple = baseModule();
    assert.equal(shouldSendToArchitectDocs(simple), false);

    const withSp = baseModule();
    withSp.astSqlArtifacts.storedProcedures = ['usp_ach_debit_info_tmp_create'];
    assert.equal(shouldSendToArchitectDocs(withSp), true);

    const withRoute = baseModule();
    withRoute.astRoutes = ['/api/ach/consent'];
    assert.equal(shouldSendToArchitectDocs(withRoute), true);

    const withCriticalPkg = baseModule();
    withCriticalPkg.astLiterals.npmPackages = ['stripe'];
    assert.equal(shouldSendToArchitectDocs(withCriticalPkg), true);

    const asyncLarge = baseModule();
    asyncLarge.astMetadata.tokenEstimate = 260;
    asyncLarge.astMetadata.hasAsync = true;
    assert.equal(shouldSendToArchitectDocs(asyncLarge), true);
  });

  it('CodeValidatorService persiste rawResponseHead y rawResponseTail en validation_report', () => {
    const validator = new CodeValidatorService();
    const telemetry: LlmExecutionTelemetry = {
      modelName: 'granite4:tiny-h',
      endpoint: '/api/generate',
      taskType: 'docs_architect',
      isRetry: false,
      doneReason: 'length',
      promptEvalCount: 650,
      promptEvalCachedCount: 120,
      evalCount: 800,
      durationMs: 78_750,
      numCtx: 2048,
      numPredict: 800,
      numGpu: 0,
      status: 'VALIDATION_WARNING',
      errorMessage: 'Unterminated string in JSON at position 2996',
    };

    const report = validator.validateStructuredResponse(telemetry, null, {
      rawResponseHead: '{"purpose":"inicio',
      rawResponseTail: 'cola truncada"',
    });
    assert.equal(report.isValid, false);
    assert.equal(report.rawResponseHead, '{"purpose":"inicio');
    assert.equal(report.rawResponseTail, 'cola truncada"');
  });

  it('v2.0.3: triage AST-first NO invoca qwen3:0.6b cuando aplica ast_override', async () => {
    const mod: CodeModuleRecordV2 = {
      id: 'mod-sql',
      projectName: 'epay',
      layer: 'backend_nextjs',
      filePath: '.next/server/app/api/ach/consent/route.js',
      chunkName: 'route::mod_29465',
      parentChunkName: null,
      partIndex: null,
      partTotal: null,
      contentSha256: 'abc',
      rawAstCode: 'export async function pq() { return sql.request().execute("usp_ach_consent_log_create"); }',
      astImports: ['mssql'],
      astExports: ['pq'],
      astRoutes: ['/api/ach/consent'],
      astHttpMethods: [],
      astReactMeta: {
        isClientComponent: false,
        isServerComponent: true,
        hasJsx: false,
        hooks: [],
        components: [],
      },
      astSqlArtifacts: {
        usesMssql: true,
        storedProcedures: ['usp_ach_consent_log_create'],
        verbs: ['EXEC'],
        tables: [],
      },
      astLiterals: {
        envVars: [],
        queues: [],
        urls: [],
        npmPackages: ['mssql'],
        httpStatuses: [],
        headers: [],
      },
      astMetadata: {
        hasAsync: true,
        hasTryCatch: true,
        isRuntimeBoilerplate: false,
        headerContext: '',
        tokenEstimate: 420,
        isIndivisible: false,
      },
      triageResult: null,
      fastExtraction: null,
      documentationJson: null,
      documentationMd: null,
      reconstructedTs: null,
      validationReport: null,
      status: 'INDEXED',
    };

    assert.ok(evaluateAstOverride(mod) !== null);

    let llmCalls = 0;
    const published: Array<{ rk: string; payload: unknown }> = [];
    let savedRoutingSource: string | undefined;

    const result = await processTriageMessage(
      { moduleId: mod.id, projectName: 'epay', enqueuedAt: new Date().toISOString() },
      {
        ollama: {
          triageChunk: async () => {
            llmCalls += 1;
            throw new Error('No debe invocarse qwen3:0.6b');
          },
        },
        repo: {
          getModuleById: async () => mod,
          updateStatus: async () => undefined,
          recordLlmExecution: async () => undefined,
          saveTriageResult: async (_id, triage) => {
            savedRoutingSource = triage.routingSource;
          },
        },
        queue: {
          publish: async (rk, payload) => {
            published.push({ rk, payload });
          },
        },
        validator: new CodeValidatorService(),
      }
    );

    assert.equal(llmCalls, 0);
    assert.equal(result.usedLlm, false);
    assert.equal(result.route, 'reconstruct_nightly');
    assert.equal(savedRoutingSource, 'ast_override');
    assert.equal(published[0]?.rk, RABBITMQ_TOPOLOGY.queues.reconstructNightly.routingKey);
  });

  it('v2.0.3: processNightlyMessage encadena a q.docs.architect sin escribir prosa en documentation_md', async () => {
    const mod: CodeModuleRecordV2 = {
      id: 'mod-29465',
      projectName: 'epay',
      layer: 'backend_nextjs',
      filePath: '.next/server/app/api/ach/consent/route.js',
      chunkName: 'route::mod_29465',
      parentChunkName: null,
      partIndex: null,
      partTotal: null,
      contentSha256: 'def',
      rawAstCode: 'export async function pq() { return sql.request().execute("usp_ach_consent_log_create"); }',
      astImports: ['mssql'],
      astExports: ['pq'],
      astRoutes: ['/api/ach/consent'],
      astHttpMethods: [],
      astReactMeta: {
        isClientComponent: false,
        isServerComponent: true,
        hasJsx: false,
        hooks: [],
        components: [],
      },
      astSqlArtifacts: {
        usesMssql: true,
        storedProcedures: ['usp_ach_consent_log_create'],
        verbs: ['EXEC'],
        tables: [],
      },
      astLiterals: {
        envVars: [],
        queues: [],
        urls: [],
        npmPackages: ['mssql'],
        httpStatuses: [],
        headers: [],
      },
      astMetadata: {
        hasAsync: true,
        hasTryCatch: true,
        isRuntimeBoilerplate: false,
        headerContext: '',
        tokenEstimate: 420,
        isIndivisible: false,
      },
      triageResult: null,
      fastExtraction: null,
      documentationJson: null,
      documentationMd: null,
      reconstructedTs: null,
      validationReport: null,
      status: 'TRIAGED',
    };

    const published: Array<{ rk: string; payload: unknown }> = [];
    let saveNightlyArgs: unknown[] = [];

    const outcome = await processNightlyMessage(
      { moduleId: mod.id, projectName: 'epay', enqueuedAt: new Date().toISOString() },
      {
        env: loadEnv({}),
        writeFiles: false,
        ollama: {
          reconstructHeavyTypeScript: async () => ({
            rawText: 'import sql from "mssql"; export async function pq() { return sql.request().execute("usp_ach_consent_log_create"); }',
            reconstructedTs:
              'import sql from "mssql"; export async function pq() { return sql.request().execute("usp_ach_consent_log_create"); }',
            parsed: {
              typescript:
                'import sql from "mssql"; export async function pq() { return sql.request().execute("usp_ach_consent_log_create"); }',
              summary: '',
              preservedNotes: [],
            },
            parseError: null,
            telemetry: {
              modelName: 'qwen2.5-coder:7b',
              endpoint: '/api/generate',
              taskType: 'reconstruct_nightly',
              isRetry: false,
              doneReason: 'stop',
              promptEvalCount: 400,
              promptEvalCachedCount: 150,
              evalCount: 60,
              durationMs: 12000,
              numCtx: 2048,
              numPredict: 900,
              numGpu: 0,
              status: 'OK',
              errorMessage: null,
            },
            attempts: [],
            retriedWithExtendedCtx: false,
          }),
        },
        repo: {
          getModuleById: async () => mod,
          findSimilarModules: async () => {
            throw new Error('v2.0.4: reconstructHeavyTypeScript no debe consultar vecinos RAG');
          },
          recordLlmExecution: async () => undefined,
          saveNightlyReconstruction: async (...args) => {
            saveNightlyArgs = args;
          },
        },
        queue: {
          publish: async (rk, payload) => {
            published.push({ rk, payload });
          },
        },
        validator: new CodeValidatorService(),
      }
    );

    assert.equal(outcome.valid, true);
    assert.equal(outcome.enqueuedDocs, true);
    assert.equal(saveNightlyArgs.length, 4); // (id, reconstructedTs, validationReport, status) - sin documentation_md
    assert.equal(published.length, 1);
    assert.equal(published[0]?.rk, RABBITMQ_TOPOLOGY.queues.docsArchitect.routingKey);
  });

  it('v2.1.0: wrapper SP corto (<=550 chars, 1 SP, sin try/catch) va a extract_fast; mod_29465 complejo va a reconstruct_nightly', () => {
    const shortSp = baseModule();
    shortSp.rawAstCode =
      'async function createFlow(id) { return db.request().input("id", id).execute("usp_flowrequest_create"); }';
    shortSp.astSqlArtifacts.usesMssql = true;
    shortSp.astSqlArtifacts.storedProcedures = ['usp_flowrequest_create'];
    shortSp.astMetadata.hasTryCatch = false;
    shortSp.astMetadata.tokenEstimate = Math.ceil(shortSp.rawAstCode.length / 3.5);

    const shortDecision = evaluateAstOverride(shortSp);
    assert.ok(shortDecision && !shortDecision.skip);
    assert.equal(shortDecision.triageResult.route, 'extract_fast');
    assert.equal(shortDecision.triageResult.routingSource, 'ast_override');

    const complexSp = baseModule();
    complexSp.rawAstCode = `async function g(d) {\n${'  req.input("k", d);\n'.repeat(55)}  return req.execute("usp_ach_consent_log_create");\n}\nasync function h(i) { return req.execute("usp_ach_debit_info_tmp_create"); }`;
    assert.ok(complexSp.rawAstCode.length > 550);
    complexSp.astSqlArtifacts.usesMssql = true;
    complexSp.astSqlArtifacts.storedProcedures = [
      'usp_ach_consent_log_create',
      'usp_ach_debit_info_tmp_create',
    ];
    complexSp.astMetadata.hasTryCatch = false;
    complexSp.astMetadata.tokenEstimate = Math.ceil(complexSp.rawAstCode.length / 3.5);

    const complexDecision = evaluateAstOverride(complexSp);
    assert.ok(complexDecision && !complexDecision.skip);
    assert.equal(complexDecision.triageResult.route, 'reconstruct_nightly');
    assert.equal(complexDecision.triageResult.routingSource, 'ast_override');
  });
});
