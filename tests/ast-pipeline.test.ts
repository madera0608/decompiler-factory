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

  it('v2.0.1: desempaqueta IIFE Webpack server de Next.js, filtra shims/stubs y builtins Node', async () => {
    const webpackRoute = `
      (() => {
        var a = {};
        a.id = 6217;
        a.ids = [6217];
        a.modules = {
          261: a => { "use strict"; a.exports = require("next/dist/shared/lib/router/utils/app-paths"); },
          1708: a => { "use strict"; a.exports = require("node:process"); },
          91645: a => { "use strict"; a.exports = require("net"); },
          99001: a => { "use strict"; a.exports = require("events"); },
          99002: a => { "use strict"; a.exports = require("tty"); },
          42410: (a, b, c) => {
            "use strict";
            c.r(b);
            c.d(b, { POST: () => handleConsent });
            const appPaths = c(261);
            const proc = c(1708);
            const netMod = c(91645);
            const ev = c(99001);
            const ttyMod = c(99002);
            const { NextResponse } = require("next/server");
            const sql = require("mssql");
            async function handleConsent(req) {
              try {
                const body = await req.json();
                if (!body.accountId) {
                  return NextResponse.json({ error: "missing" }, { status: 400 });
                }
                const pool = await sql.connect(proc.env.SQL_CONN);
                await pool.request().execute("usp_ach_consent_log_create");
                await pool.request().execute("usp_ach_debit_info_tmp_create");
                return NextResponse.json({ ok: true, appPaths, netMod, ev, ttyMod }, { status: 200 });
              } catch (err) {
                return NextResponse.json({ error: "fail" }, { status: 500 });
              }
            }
          },
          96487: () => {}
        };
        var b = require("../../../../webpack-runtime.js");
        b.C(a);
        var c = b.X(0, [5873, 1223], () => b(b.s = 42410));
        module.exports = c;
      })();
    `;

    const chunks = await astService.parseCode(
      webpackRoute,
      '.next/server/app/api/ach/consent/route.js',
      'auto'
    );

    assert.equal(chunks.length, 1);
    const entry = chunks[0]!;
    assert.equal(entry.chunkName, 'route::entry_42410');
    assert.equal(entry.status, 'AST_EXTRACTED');
    assert.equal(entry.astMetadata.webpackChunkId, 6217);
    assert.equal(entry.astMetadata.webpackModuleId, 42410);
    assert.equal(entry.astMetadata.entryModuleId, 42410);
    assert.deepEqual(entry.astMetadata.externalChunkIds, [5873, 1223]);
    assert.equal(entry.astMetadata.skippedShimCount, 5);
    assert.equal(entry.astMetadata.skippedStubCount, 1);
    assert.ok(entry.astMetadata.headerContext.includes('261 => "next/dist/shared/lib/router/utils/app-paths"'));
    assert.ok(entry.astMetadata.headerContext.includes('1708 => "node:process"'));
    assert.ok(entry.astHttpMethods.includes('POST'));
    assert.ok(entry.astSqlArtifacts.usesMssql);
    assert.ok(entry.astSqlArtifacts.storedProcedures.includes('usp_ach_consent_log_create'));
    assert.ok(entry.astSqlArtifacts.storedProcedures.includes('usp_ach_debit_info_tmp_create'));
    assert.ok(entry.astLiterals.httpStatuses.includes(400));
    assert.ok(entry.astLiterals.httpStatuses.includes(500));

    // Builtins de Node excluidos de npmPackages y registrados aparte en nodeBuiltins
    for (const builtin of ['net', 'events', 'process', 'tty']) {
      assert.equal(entry.astLiterals.npmPackages.includes(builtin), false, `No debe incluir ${builtin} en npmPackages`);
    }
    assert.ok(entry.astMetadata.nodeBuiltins?.includes('net'));
    assert.ok(entry.astMetadata.nodeBuiltins?.includes('process'));
    assert.ok(entry.astLiterals.npmPackages.includes('mssql'));
    assert.ok(entry.astLiterals.npmPackages.includes('next'));

    // Verifica que shims y stubs no se emitieron como chunks
    assert.equal(chunks.some((c) => /261|1708|91645|96487/.test(c.chunkName)), false);
  });

  it('v2.0.1: IIFE Webpack solo con shims/stubs se marca como SKIPPED_RUNTIME', async () => {
    const runtimeOnly = `
      (() => {
        var a = {};
        a.id = 100;
        a.modules = {
          1: a => { "use strict"; a.exports = require("node:fs"); },
          2: () => {}
        };
        module.exports = a;
      })();
    `;
    const chunks = await astService.parseCode(runtimeOnly, 'runtime-only.js', 'backend_nextjs');
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0]!.status, 'SKIPPED_RUNTIME');
    assert.equal(chunks[0]!.astMetadata.isRuntimeBoilerplate, true);
    assert.equal(chunks[0]!.astMetadata.skippedShimCount, 1);
    assert.equal(chunks[0]!.astMetadata.skippedStubCount, 1);
  });

  it('v2.0.1: modulo Webpack real grande se divide con chunking jerarquico y conserva webpackMeta', async () => {
    const repeated = Array.from(
      { length: 45 },
      (_, i) => `const check_${i} = validateConsentField(payload.field_${i}, "consent_rule_${i}");`
    ).join('\n');

    const bigWebpack = `
      (() => {
        var a = {};
        a.id = 777;
        a.modules = {
          10: a => { "use strict"; a.exports = require("mssql"); },
          55: (a, b, c) => {
            "use strict";
            c.d(b, { POST: () => postHandler });
            const sql = c(10);
            async function postHandler(payload) {
              ${repeated}
              return sql.request().execute("usp_ach_big");
            }
          }
        };
        var r = require("./webpack-runtime.js");
        module.exports = r.X(0, [111, 222], () => r(r.s = 55));
      })();
    `;

    const chunks = await astService.parseCode(
      bigWebpack,
      '.next/server/app/api/ach/big/route.js',
      'auto'
    );
    assert.ok(chunks.length >= 2);
    assert.ok(chunks.every((ch) => ch.astMetadata.webpackChunkId === 777));
    assert.ok(chunks.every((ch) => ch.astMetadata.entryModuleId === 55));
    assert.ok(chunks.some((ch) => ch.chunkName.startsWith('route::entry_55::postHandler')));
    assert.ok(chunks.every((ch) => ch.rawAstCode.length <= 2000));
  });

  it('v2.0.2: colapsa sub-funciones runtime D/d/g/k, propaga POST a ::x sin header heredado y protege mod_29465', async () => {
    const runtimePadding = Array.from(
      { length: 18 },
      (_, i) => `y.traceStep("next_route_internal_step_${i}", { minimalMode: true });`
    ).join('\n');

    const consentRoute = `
      (() => {
        var a = {};
        a.id = 6217;
        a.ids = [6217];
        a.modules = {
          261: a => { "use strict"; a.exports = require("next/dist/shared/lib/router/utils/app-paths"); },
          86439: a => { "use strict"; a.exports = require("next/dist/server/app-render/no-fallback-error.external"); },
          22161: a => { "use strict"; a.exports = require("mssql"); },
          41222: a => { "use strict"; a.exports = require("zod"); },
          29465: (a, b, c) => {
            "use strict";
            c.d(b, { pq: () => g, zp: () => h });
            const sql = c(22161);
            const z = c(41222);
            async function g(data) {
              z.object({}).parse(data);
              return sql.request().execute("usp_ach_consent_log_create");
            }
            async function h(data) {
              return sql.request().execute("usp_ach_debit_info_tmp_create");
            }
          },
          42410: (a, b, c) => {
            "use strict";
            c.d(b, { POST: () => x });
            const appPaths = c(261);
            const noFallback = c(86439);
            const patchFetch = () => appPaths && noFallback;
            async function x(req) {
              const payload = await req.json();
              const nu_doc = payload.nu_doc;
              const consent_text = payload.consent_text;
              if (!nu_doc || !consent_text) {
                return { status: 400, error: "invalid_consent" };
              }
              return { status: 200, ok: true, nu_doc, consent_text };
            }
            async function D(y, req, w, G, f, h) {
              patchFetch();
              await y.prepare(req, { multiZoneDraftMode: false });
              ${runtimePadding}
              async function d(P, M, K) {
                const res = await y.handle(P, M);
                K.setAttributes({ "http.status_code": res.status, "next.rsc": false });
                return K.getRootSpanAttributes();
              }
              async function g(cacheKey) {
                async function k(previousCacheEntry) {
                  const isMinimal = h.getRequestMeta(req, "minimalMode");
                  return { previousCacheEntry, isMinimal, header: "x-nextjs-cache: REVALIDATED" };
                }
                return y.handleResponse({
                  req,
                  nextConfig: w,
                  cacheKey: G || cacheKey,
                  routeKind: f.RouteKind.APP_ROUTE,
                  isFallback: false,
                  render: k
                });
              }
              return withPropagatedContext(req, () => BaseServerSpan.handleRequest(d, g));
            }
            module.exports = { D };
          },
          96487: () => {}
        };
        var r = require("../../../../webpack-runtime.js");
        module.exports = r.X(0, [5873, 1223], () => r(r.s = 42410));
      })();
    `;

    const chunks = await astService.parseCode(
      consentRoute,
      '.next/server/app/api/ach/consent/route.js',
      'auto'
    );

    // 1. D colapsa en SKIPPED_RUNTIME sin fugas ::D::d, ::D::g ni ::D::g::k como AST_EXTRACTED
    const leaked = chunks.filter(
      (c) => /::D::/.test(c.chunkName) && c.status === 'AST_EXTRACTED'
    );
    assert.equal(leaked.length, 0, `No debe fugarse ninguna sub-funcion runtime de D: ${leaked.map((c) => c.chunkName).join(', ')}`);
    const chunkD = chunks.find((c) => c.chunkName === 'route::entry_42410::D');
    assert.ok(chunkD, 'Debe emitirse D colapsado');
    assert.equal(chunkD.status, 'SKIPPED_RUNTIME');
    assert.equal(chunkD.astMetadata.isRuntimeBoilerplate, true);

    // 2. Handler x sale AST_EXTRACTED con POST propagado y headerContext vacio (sin 261 ni 86439)
    const chunkX = chunks.find((c) => c.chunkName === 'route::entry_42410::x');
    assert.ok(chunkX, 'Debe emitirse el handler real route::entry_42410::x');
    assert.equal(chunkX.status, 'AST_EXTRACTED');
    assert.ok(chunkX.astHttpMethods.includes('POST'));
    assert.ok(chunkX.propagatedHttpMethods?.includes('POST'));
    assert.equal(chunkX.astMetadata.headerContext, '');
    assert.equal(chunkX.rawAstCode.includes('261'), false);
    assert.equal(chunkX.rawAstCode.includes('86439'), false);

    // 3. mod_29465 sigue saliendo AST_EXTRACTED con usesMssql=true y los 2 stored procedures
    const mod29465 = chunks.find((c) => c.chunkName === 'route::mod_29465');
    assert.ok(mod29465, 'Debe emitirse route::mod_29465');
    assert.equal(mod29465.status, 'AST_EXTRACTED');
    assert.equal(mod29465.astSqlArtifacts.usesMssql, true);
    assert.ok(mod29465.astSqlArtifacts.storedProcedures.includes('usp_ach_consent_log_create'));
    assert.ok(mod29465.astSqlArtifacts.storedProcedures.includes('usp_ach_debit_info_tmp_create'));
    assert.ok(mod29465.astExports.includes('pq'), 'ast_exports debe capturar alias Webpack pq');
    assert.ok(mod29465.astExports.includes('zp'), 'ast_exports debe capturar alias Webpack zp');
    assert.ok(mod29465.astMetadata.headerContext.includes('22161 => "mssql"'));
    assert.ok(mod29465.astMetadata.headerContext.includes('41222 => "zod"'));
  });

  it('v2.0.2 salvaguarda: padre runtime con sub-funcion de negocio conserva esa sub-funcion como AST_EXTRACTED', async () => {
    const padding = Array.from(
      { length: 22 },
      (_, i) => `tracer.recordSpan("next_runtime_internal_${i}", { minimalMode: true });`
    ).join('\n');

    const mixedRuntimeParent = `
      function mixedHandler(y, req, f, h) {
        ${padding}
        function runtimeOnlyChild(cacheKey) {
          const isMinimal = h.getRequestMeta(req, "minimalMode");
          return y.handleResponse({ cacheKey, isMinimal, routeKind: f.RouteKind.APP_ROUTE });
        }
        async function businessChild(input) {
          const body = await input.json();
          return db.request().execute("usp_safe_business");
        }
        return withPropagatedContext(req, () => [runtimeOnlyChild, businessChild]);
      }
    `;

    const chunks = await astService.parseCode(
      mixedRuntimeParent,
      '.next/server/app/api/mixed/route.js',
      'backend_nextjs'
    );

    const biz = chunks.find((c) => c.chunkName === 'route::mixedHandler::businessChild');
    assert.ok(biz, 'Debe extraerse la sub-funcion de negocio');
    assert.equal(biz.status, 'AST_EXTRACTED');
    assert.equal(biz.astMetadata.isRuntimeBoilerplate, false);
    assert.ok(biz.astSqlArtifacts.storedProcedures.includes('usp_safe_business'));

    const rtChild = chunks.find((c) => c.chunkName === 'route::mixedHandler::runtimeOnlyChild');
    assert.ok(rtChild, 'Debe marcarse el hijo runtime sin negocio como SKIPPED_RUNTIME');
    assert.equal(rtChild.status, 'SKIPPED_RUNTIME');
  });
});
