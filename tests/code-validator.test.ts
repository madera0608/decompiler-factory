// tests/code-validator.test.ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CodeValidatorService } from '../src/infrastructure/validation/CodeValidatorService.ts';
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
});
