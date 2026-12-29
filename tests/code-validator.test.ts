// tests/code-validator.test.ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CodeValidatorService } from '../src/infrastructure/validation/CodeValidatorService.ts';
import { assembleRowsDeterministically } from '../src/workers/assemble.ts';
import type { DeterministicAstFacts, LlmExecutionTelemetry } from '../src/domain/types.ts';

function okTelemetry(overrides?: Partial<LlmExecutionTelemetry>): LlmExecutionTelemetry {
  return {
    modelName: 'granite4:tiny-h',
    endpoint: '/api/generate',
    taskType: 'docs_architect',
    isRetry: false,
    doneReason: 'stop',
    promptEvalCount: 300,
    promptEvalCachedCount: 100,
    evalCount: 200,
    durationMs: 5000,
    numCtx: 2048,
    numPredict: 800,
    numGpu: 0,
    status: 'OK',
    errorMessage: null,
    ...overrides,
  };
}

function sqlAstFacts(): DeterministicAstFacts {
  return {
    astImports: ['mssql', 'next/server'],
    astExports: ['POST'],
    astRoutes: ['/api/payments'],
    astHttpMethods: ['POST'],
    astReactMeta: {
      isClientComponent: false,
      isServerComponent: true,
      hasJsx: false,
      hooks: [],
      components: [],
    },
    astSqlArtifacts: {
      usesMssql: true,
      storedProcedures: ['usp_InsertTransaction'],
      verbs: ['EXEC'],
      tables: ['dbo.Transactions'],
    },
    astLiterals: {
      envVars: [],
      queues: [],
      urls: ['/api/payments'],
      npmPackages: ['mssql', 'next', 'stripe'],
      httpStatuses: [400, 500],
      headers: [],
    },
    astMetadata: {
      hasAsync: true,
      hasTryCatch: true,
      isRuntimeBoilerplate: false,
      headerContext: '',
      tokenEstimate: 100,
      isIndivisible: false,
    },
  };
}

describe('CodeValidatorService', () => {
  const validator = new CodeValidatorService();

  it('marca error si done_reason !== "stop"', () => {
    const report = validator.validateStructuredResponse(
      okTelemetry({ doneReason: 'length' }),
      { purpose: 'ok' }
    );
    assert.equal(report.isValid, false);
    assert.ok(report.llmErrors.some((e) => e.includes('done_reason="length"')));
  });

  it('detecta bucles de elementos repetidos en arrays JSON (consecutivos y densidad)', () => {
    const consecutiveLoop = {
      businessRules: [
        'Validar token JWT de sesion',
        'Validar token JWT de sesion',
        'Validar token JWT de sesion',
      ],
    };
    const r1 = validator.validateStructuredResponse(okTelemetry(), consecutiveLoop);
    assert.equal(r1.isValid, false);
    assert.ok(r1.repeatedArrayPaths.length > 0);

    const densityLoop = {
      risks: [
        'Fallo de red temporal',
        'Timeout SQL',
        'Fallo de red temporal',
        'Excepcion no controlada',
        'Fallo de red temporal',
      ],
    };
    const r2 = validator.validateStructuredResponse(okTelemetry(), densityLoop);
    assert.equal(r2.isValid, false);
    assert.ok(r2.repeatedArrayPaths.length > 0);
  });

  it('no produce falsos positivos en arrays JSON legitimos', () => {
    const legit = {
      httpStatuses: [400, 401, 404, 500],
      methods: ['GET', 'POST'],
      roles: [{ role: 'user' }, { role: 'admin' }],
      tags: ['ok', 'ok'],
      businessRules: [
        'Requiere sesion autenticada',
        'Valida esquema con Zod',
        'Ejecuta procedimiento usp_InsertTransaction',
        'Devuelve 500 ante error de SQL Server',
      ],
    };
    const report = validator.validateStructuredResponse(okTelemetry(), legit);
    assert.equal(report.isValid, true);
    assert.equal(report.repeatedArrayPaths.length, 0);
  });

  it('detecta artefactos SQL, paquetes core y codigos HTTP omitidos', () => {
    const rawCode = `
      import sql from 'mssql';
      import Stripe from 'stripe';
      import { NextResponse } from 'next/server';
      export async function POST() {
        await sql.request().execute('usp_InsertTransaction');
        return NextResponse.json({ error: 'fail' }, { status: 500 });
      }
    `;
    const incompleteTs = `
      export async function POST(): Promise<Response> {
        return new Response('ok', { status: 400 });
      }
    `;
    const report = validator.validateReconstruction({
      rawAstCode: rawCode,
      reconstructedTs: incompleteTs,
      isReact: false,
      astFacts: sqlAstFacts(),
      telemetry: okTelemetry({ modelName: 'qwen2.5-coder:7b' }),
      parsedJson: { typescript: incompleteTs },
    });

    assert.equal(report.isValid, false);
    assert.ok(report.missingArtifacts.some((m) => m.includes('mssql')));
    assert.ok(report.missingArtifacts.some((m) => m.includes('stripe')));
    assert.ok(report.missingArtifacts.some((m) => m.includes('NextResponse')));
    assert.ok(report.missingArtifacts.some((m) => m.includes('usp_InsertTransaction')));
    assert.ok(report.missingArtifacts.some((m) => m.includes('500')));
  });

  it('detecta sintaxis rota TS/TSX via @babel/parser y acepta TSX valido', () => {
    const broken = `export function Broken(props: { name: string ) { return <div>{props.name}</div>; }`;
    const brokenErrors = validator.checkTypeScriptSyntax(broken, true);
    assert.ok(brokenErrors.length > 0);

    const validTsx = `
      export interface CardProps { title: string }
      export function Card({ title }: CardProps) {
        return <section><h2>{title}</h2></section>;
      }
    `;
    const validErrors = validator.checkTypeScriptSyntax(validTsx, true);
    assert.equal(validErrors.length, 0);
  });

  it('detecta rastros minificados (0, y parametros de una letra : any', () => {
    const ts = `export function process(a: any, b: any) { return (0, fn)(a, b); }`;
    const traces = validator.detectMinifiedTraces(ts);
    assert.ok(traces.some((t) => t.includes('(0,')));
    assert.ok(traces.some((t) => t.includes('any')));
  });

  it('v2.0.3: rechaza reconstructedTs trivial ("typescript")', () => {
    const report = validator.validateReconstruction({
      rawAstCode: 'export async function pq(a) { return a; }',
      reconstructedTs: 'typescript',
      isReact: false,
      telemetry: okTelemetry({ modelName: 'qwen2.5-coder:7b', taskType: 'reconstruct_nightly' }),
    });
    assert.equal(report.isValid, false);
    assert.ok(report.syntaxErrors.some((e) => e.toLowerCase().includes('trivial')));
  });

  it('v2.0.3: rechaza reconstructedTs demasiado corto (<15%) cuando origen > 200 chars', () => {
    const longRaw = `export async function bigHandler(req) {\n${'  const step = validateField(req);\n'.repeat(12)}\n  return step;\n}`;
    const shortTs = 'export const x = 1;';
    const report = validator.validateReconstruction({
      rawAstCode: longRaw,
      reconstructedTs: shortTs,
      isReact: false,
      telemetry: okTelemetry({ modelName: 'qwen2.5-coder:7b', taskType: 'reconstruct_nightly' }),
    });
    assert.equal(report.isValid, false);
    assert.ok(report.syntaxErrors.some((e) => e.includes('demasiado corta')));
  });

  it('v2.0.3: acepta reconstruccion real con usp_ach_consent_log_create y usp_ach_debit_info_tmp_create', () => {
    const rawCode = `
      const sql = require('mssql');
      export async function pq(data) {
        return sql.request().execute('usp_ach_consent_log_create');
      }
      export async function zp(data) {
        return sql.request().execute('usp_ach_debit_info_tmp_create');
      }
    `;
    const reconstructedTs = `
      import sql from 'mssql';
      export async function pq(data: Record<string, unknown>) {
        return sql.request().execute('usp_ach_consent_log_create');
      }
      export async function zp(data: Record<string, unknown>) {
        return sql.request().execute('usp_ach_debit_info_tmp_create');
      }
    `;
    const facts = sqlAstFacts();
    facts.astExports = ['pq', 'zp'];
    facts.astHttpMethods = [];
    facts.astSqlArtifacts.storedProcedures = [
      'usp_ach_consent_log_create',
      'usp_ach_debit_info_tmp_create',
    ];
    facts.astLiterals.npmPackages = ['mssql'];
    facts.astLiterals.httpStatuses = [];

    const report = validator.validateReconstruction({
      rawAstCode: rawCode,
      reconstructedTs,
      isReact: false,
      astFacts: facts,
      telemetry: okTelemetry({ modelName: 'qwen2.5-coder:7b', taskType: 'reconstruct_nightly' }),
    });
    assert.equal(report.isValid, true);
    assert.equal(report.syntaxErrors.length, 0);
    assert.equal(report.missingArtifacts.length, 0);
  });

  it('v2.0.3: assembleRowsDeterministically descarta "typescript" trivial y cae a raw_ast_code preservando docs', () => {
    const units = assembleRowsDeterministically(
      [
        {
          id: 'mod-1',
          projectName: 'epay',
          layer: 'backend_nextjs',
          filePath: '.next/server/app/api/ach/consent/route.js',
          chunkName: 'route::mod_29465',
          parentChunkName: null,
          partIndex: null,
          partTotal: null,
          rawAstCode: 'export async function pq() { return 1; }',
          reconstructedTs: 'typescript',
          documentationMd: '# route::mod_29465\nDocumentacion real de granite4.',
          status: 'NEEDS_REVIEW',
        },
      ],
      validator
    );
    assert.equal(units.length, 1);
    assert.equal(units[0]!.sourceKind, 'raw_ast');
    assert.ok(units[0]!.code.includes('export async function pq()'));
    assert.ok(units[0]!.code.includes('Fallback a raw_ast_code'));
    assert.ok(units[0]!.documentationMd?.includes('Documentacion real de granite4.'));
  });

  it('v2.0.4: rechaza salida que pierde exports reales (pq, zp)', () => {
    const rawCode = `
      const sql = require('mssql');
      c.d(b, { pq: () => g, zp: () => h });
      async function g() { return sql.request().execute('usp_ach_consent_log_create'); }
      async function h() { return sql.request().execute('usp_ach_debit_info_tmp_create'); }
    `;
    const reconstructedMissingExports = `
      import sql from 'mssql';
      export async function x() {
        await sql.request().execute('usp_ach_consent_log_create');
        return sql.request().execute('usp_ach_debit_info_tmp_create');
      }
      export { x };
    `;
    const facts = sqlAstFacts();
    facts.astExports = ['pq', 'zp'];
    facts.astHttpMethods = [];
    facts.astSqlArtifacts.storedProcedures = [
      'usp_ach_consent_log_create',
      'usp_ach_debit_info_tmp_create',
    ];
    facts.astLiterals.npmPackages = ['mssql'];
    facts.astLiterals.httpStatuses = [];

    const report = validator.validateReconstruction({
      rawAstCode: rawCode,
      reconstructedTs: reconstructedMissingExports,
      isReact: false,
      astFacts: facts,
      telemetry: okTelemetry({ modelName: 'qwen2.5-coder:7b', taskType: 'reconstruct_nightly' }),
    });
    assert.equal(report.isValid, false);
    assert.ok(report.missingArtifacts.some((m) => m.includes('pq')));
    assert.ok(report.missingArtifacts.some((m) => m.includes('zp')));
  });

  it('v2.0.4: rechaza placeholders inventados ausentes del origen', () => {
    const rawCode = `
      import sql from 'mssql';
      export async function pq(accountId) {
        return sql.request().input('accountId', accountId).execute('usp_InsertTransaction');
      }
    `;
    const hallucinatedTs = `
      import sql from 'mssql';
      export async function pq() {
        const accountId = 'some_account_id';
        const bank = 'Some Bank';
        const routing = '123456789';
        return sql.request().input('accountId', accountId).input('bank', bank).input('routing', routing).execute('usp_InsertTransaction');
      }
    `;
    const report = validator.validateReconstruction({
      rawAstCode: rawCode,
      reconstructedTs: hallucinatedTs,
      isReact: false,
      telemetry: okTelemetry({ modelName: 'qwen2.5-coder:7b', taskType: 'reconstruct_nightly' }),
    });
    assert.equal(report.isValid, false);
    assert.ok(report.llmErrors.some((e) => e.includes('some_account_id')));
    assert.ok(report.llmErrors.some((e) => e.includes('some bank')));
    assert.ok(report.llmErrors.some((e) => e.includes('123456789')));
  });

  it('v2.0.4: detecta uso de sql.* sin import sql from "mssql" en warnings', () => {
    const rawCode = `
      export async function pq(id) {
        return pool.request().input('id', sql.BigInt, id).execute('usp_InsertTransaction');
      }
    `;
    const missingImportTs = `
      export async function pq(id: string) {
        return getDbPool().request().input('id', sql.BigInt, id).execute('usp_InsertTransaction');
      }
    `;
    const warnings = validator.checkRequiredImports(missingImportTs, false);
    assert.ok(warnings.some((w) => w.includes('sql.*') && w.includes('mssql')));

    const report = validator.validateReconstruction({
      rawAstCode: rawCode,
      reconstructedTs: missingImportTs,
      isReact: false,
      telemetry: okTelemetry({ modelName: 'qwen2.5-coder:7b', taskType: 'reconstruct_nightly' }),
    });
    assert.ok(report.warnings.some((w) => w.includes('mssql')));
  });

  it('v2.0.4: rechaza funcion extra inventada no presente en el origen', () => {
    const rawCode = `
      import sql from 'mssql';
      async function g(id) { return sql.request().execute('usp_InsertTransaction'); }
      async function h(id) { return sql.request().execute('usp_InsertTransaction'); }
      export { g as pq, h as zp };
    `;
    const withInventedFn = `
      import sql from 'mssql';
      async function g(id: string) { return sql.request().execute('usp_InsertTransaction'); }
      async function h(id: string) { return sql.request().execute('usp_InsertTransaction'); }
      async function x(req: unknown) { return req; }
      export { g as pq, h as zp, x };
    `;
    const report = validator.validateReconstruction({
      rawAstCode: rawCode,
      reconstructedTs: withInventedFn,
      isReact: false,
      telemetry: okTelemetry({ modelName: 'qwen2.5-coder:7b', taskType: 'reconstruct_nightly' }),
    });
    assert.equal(report.isValid, false);
    assert.ok(report.llmErrors.some((e) => e.includes('Funciones extra inventadas')));
  });
});
