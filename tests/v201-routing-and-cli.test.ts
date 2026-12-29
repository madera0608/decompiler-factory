// tests/v201-routing-and-cli.test.ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { resolveTargetDir } from '../src/workers/ingest.ts';
import {
  resolveDeterministicRoute,
  shouldSendToArchitectDocs,
} from '../src/workers/runWorker.ts';
import { CodeValidatorService } from '../src/infrastructure/validation/CodeValidatorService.ts';
import type { LlmExecutionTelemetry } from '../src/domain/types.ts';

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
});
