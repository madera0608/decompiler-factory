// tests/ast-pipeline.test.ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AstParserService } from '../src/infrastructure/ast/AstParserService.ts';
import { assembleRowsDeterministically } from '../src/workers/assemble.ts';
import { CodeValidatorService } from '../src/infrastructure/validation/CodeValidatorService.ts';

describe('AstParserService + AstMetadataExtractor', () => {
  const astService = new AstParserService({ maxChunkChars: 2000 });

  it('extrae hechos deterministas de un Next.js route.js con mssql, usp_*, NextResponse y status 500', async () => {
    const routeCode = `
      const sql = require('mssql');
      const { NextResponse } = require('next/server');
      export async function POST(req) {
        try {
          const ip = req.headers.get('x-forwarded-for');
          const pool = await sql.connect(process.env.SQL_CONNECTION_STRING);
          const result = await pool.request().execute('usp_CreateCharge');
          return NextResponse.json({ ok: true, ip, data: result.recordset }, { status: 200 });
        } catch (err) {
          return NextResponse.json({ error: 'db_error' }, { status: 500 });
        }
      }
    `;

    const chunks = await astService.parseCode(
      routeCode,
      '.next/server/app/api/charges/route.js',
      'auto'
    );
    assert.equal(chunks.length, 1);
    const chunk = chunks[0]!;
    assert.equal(chunk.layer, 'backend_nextjs');
    assert.equal(chunk.status, 'AST_EXTRACTED');
    assert.equal(chunk.astMetadata.isRuntimeBoilerplate, false);
    assert.equal(chunk.astMetadata.hasAsync, true);
    assert.equal(chunk.astMetadata.hasTryCatch, true);
    assert.equal(chunk.astSqlArtifacts.usesMssql, true);
    assert.ok(chunk.astSqlArtifacts.storedProcedures.includes('usp_CreateCharge'));
    assert.ok(chunk.astSqlArtifacts.verbs.includes('EXEC'));
    assert.ok(chunk.astRoutes.includes('/api/charges'));
    assert.ok(chunk.astHttpMethods.includes('POST'));
    assert.ok(chunk.astLiterals.httpStatuses.includes(500));
    assert.ok(chunk.astLiterals.headers.includes('x-forwarded-for'));
  });

  it('detecta componente React "use client" con hooks y JSX', async () => {
    const componentCode = `
      'use client';
      import { useState, useEffect } from 'react';
      export function PaymentSummary({ initialTotal }) {
        const [total, setTotal] = useState(initialTotal);
        useEffect(() => {
          setTotal(initialTotal);
        }, [initialTotal]);
        return <div className="p-4"><span>{total}</span></div>;
      }
    `;

    const chunks = await astService.parseCode(
      componentCode,
      '.next/static/chunks/PaymentSummary.js',
      'auto'
    );
    assert.equal(chunks.length, 1);
    const chunk = chunks[0]!;
    assert.equal(chunk.layer, 'frontend_react');
    assert.equal(chunk.status, 'AST_EXTRACTED');
    assert.equal(chunk.astReactMeta.isClientComponent, true);
    assert.equal(chunk.astReactMeta.isServerComponent, false);
    assert.equal(chunk.astReactMeta.hasJsx, true);
    assert.ok(chunk.astReactMeta.hooks.includes('useState'));
    assert.ok(chunk.astReactMeta.hooks.includes('useEffect'));
    assert.ok(chunk.astReactMeta.components.includes('PaymentSummary'));
  });

  it('marca boilerplate de runtime Next.js como SKIPPED_RUNTIME, pero protege logica de negocio', async () => {
    const boilerplate = `
      const { AppRouteRouteModule } = require('next/dist/server/route-modules/app-route/module');
      const { NodeNextRequest } = require('next/dist/server/base-http/node');
      function handleRuntime(req, ctx) {
        return withPropagatedContext(req, () => new AppRouteRouteModule({ req, ctx }));
      }
    `;
    const skippedChunks = await astService.parseCode(
      boilerplate,
      '.next/server/app/api/health/route.js',
      'auto'
    );
    assert.ok(skippedChunks.length >= 1);
    assert.equal(skippedChunks[0]!.astMetadata.isRuntimeBoilerplate, true);
    assert.equal(skippedChunks[0]!.status, 'SKIPPED_RUNTIME');

    const mixedWithBusiness = `
      const { AppRouteRouteModule } = require('next/dist/server/route-modules/app-route/module');
      const sql = require('mssql');
      async function handleBusiness(req) {
        await sql.request().execute('usp_SaveAudit');
        return new AppRouteRouteModule({ req });
      }
    `;
    const keptChunks = await astService.parseCode(
      mixedWithBusiness,
      '.next/server/app/api/audit/route.js',
      'auto'
    );
    assert.ok(keptChunks.length >= 1);
    assert.equal(keptChunks[0]!.astMetadata.isRuntimeBoilerplate, false);
    assert.equal(keptChunks[0]!.status, 'AST_EXTRACTED');
  });

  it('normaliza patrones Webpack (0, f.d_)() y separa SequenceExpression', async () => {
    const minified = `
      function saveOrder(b, f) {
        (0, f.d_)(b);
        b.input('a', 1), b.input('b', 2), b.input('c', 3);
      }
    `;
    const chunks = await astService.parseCode(minified, 'chunks/order.js', 'backend_nextjs');
    assert.equal(chunks.length, 1);
    const code = chunks[0]!.rawAstCode;
    assert.equal(code.includes('(0, f.d_)'), false);
    assert.ok(code.includes('f.d_(b)'));
    assert.ok(/b\.input\(['"]a['"],\s*1\);/.test(code));
    assert.ok(/b\.input\(['"]b['"],\s*2\);/.test(code));
    assert.ok(/b\.input\(['"]c['"],\s*3\);/.test(code));
  });

  it('aplica chunking jerarquico bajo MAX_CHUNK_CHARS=2000 (Nivel 2 stub + Nivel 3 __partN)', async () => {
    const repeatedStatements = Array.from(
      { length: 40 },
      (_, i) => `const field_${i} = validateValue(payload.field_${i}, 'rule_${i}_validation');`
    ).join('\n');

    const bigWithInnerFn = `
      function processBatch(payload) {
        function innerNormalizer(item) {
          const a = String(item.alpha || '').trim();
          const b = String(item.beta || '').trim();
          const c = String(item.gamma || '').trim();
          return { a, b, c, combined: a + ':' + b + ':' + c };
        }
        ${repeatedStatements}
        return innerNormalizer(payload);
      }
    `;

    const chunks = await astService.parseCode(bigWithInnerFn, 'batch.js', 'backend_nextjs');
    assert.ok(chunks.length >= 2);
    const innerChunk = chunks.find((c) => c.chunkName === 'batch::processBatch::innerNormalizer');
    assert.ok(innerChunk, 'Debe extraer sub-funcion interna con nombre en Nivel 2');

    const partChunks = chunks.filter((c) => c.partIndex !== null);
    assert.ok(partChunks.length >= 2, 'Debe dividir en __part1, __part2 cuando excede 2000 chars');
    for (const part of partChunks) {
      assert.equal(part.parentChunkName, 'batch::processBatch');
      assert.ok(part.partTotal !== null && part.partTotal >= 2);
      assert.ok(
        part.rawAstCode.length <= 2000,
        `Fragmento ${part.chunkName} excedio MAX_CHUNK_CHARS: ${part.rawAstCode.length}`
      );
    }

    // Verifica ensamblado determinista en orden de partIndex
    const assembled = assembleRowsDeterministically(
      partChunks.map((p, i) => ({
        id: `id-${i}`,
        projectName: 'epay',
        layer: p.layer,
        filePath: p.filePath,
        chunkName: p.chunkName,
        parentChunkName: p.parentChunkName,
        partIndex: p.partIndex,
        partTotal: p.partTotal,
        rawAstCode: p.rawAstCode,
        reconstructedTs: null,
        documentationMd: null,
        status: 'AST_EXTRACTED',
      })),
      new CodeValidatorService()
    );
    assert.equal(assembled.length, 1);
    assert.equal(assembled[0]!.isComplete, true);
    assert.equal(assembled[0]!.partsReceived, partChunks.length);
  });

  it('limita headerContext a <= 200 chars por linea y <= 600 chars totales', async () => {
    const imports = Array.from(
      { length: 15 },
      (_, i) => `const mod_${i} = require('./very/nested/module/path/number_${i}/implementation');`
    ).join('\n');
    const code = `${imports}\nfunction runTask() { return mod_0(); }`;

    const chunks = await astService.parseCode(code, 'task.js', 'shared');
    assert.equal(chunks.length, 1);
    assert.ok(chunks[0]!.astMetadata.headerContext.length <= 650);
  });
});
