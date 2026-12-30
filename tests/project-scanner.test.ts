// tests/project-scanner.test.ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ProjectScannerService,
  deminifyCodeDeterministic,
  isCoreBusinessFile,
} from '../src/infrastructure/ast/ProjectScannerService.ts';
import { parseAutoArgs } from '../src/workers/auto.ts';

async function createMiniEpayProject(): Promise<{ rootDir: string; outRoot: string }> {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'df-v211-epay-'));
  const outRoot = path.join(rootDir, '_out');

  await fs.mkdir(path.join(rootDir, '.next', 'server', 'app', 'api', 'ach', 'consent'), {
    recursive: true,
  });
  await fs.mkdir(path.join(rootDir, '.next', 'server', 'app', 'api', 'square', 'charge'), {
    recursive: true,
  });
  await fs.mkdir(path.join(rootDir, '.next', 'server', 'app', '(pages)', 'pagar', '[invoiceId]'), {
    recursive: true,
  });
  await fs.mkdir(path.join(rootDir, '.next', 'server', 'app', '(pages)', 'doc', '[nu_doc]', 'plaid'), {
    recursive: true,
  });
  await fs.mkdir(path.join(rootDir, '.next', 'server', 'pages'), { recursive: true });
  await fs.mkdir(path.join(rootDir, '.next', 'server', 'chunks'), { recursive: true });
  await fs.mkdir(path.join(rootDir, '.next', 'static', 'chunks', 'app'), { recursive: true });

  // package.json
  await fs.writeFile(
    path.join(rootDir, 'package.json'),
    JSON.stringify(
      {
        name: 'epay',
        dependencies: {
          mssql: '^11.0.0',
          swr: '^2.3.0',
          stripe: '^17.0.0',
          square: '^40.0.0',
          next: '^15.5.12',
          react: '^19.1.0',
        },
      },
      null,
      2
    ),
    'utf-8'
  );

  // Runtime conocido + manifiestos + pages/_error.js
  await fs.writeFile(
    path.join(rootDir, '.next', 'server', 'webpack-runtime.js'),
    'module.exports = {};',
    'utf-8'
  );
  await fs.writeFile(
    path.join(rootDir, '.next', 'server', 'app', 'api', 'ach', 'consent', 'route_client-reference-manifest.js'),
    'globalThis.__RSC_MANIFEST={};',
    'utf-8'
  );
  await fs.writeFile(
    path.join(rootDir, '.next', 'server', 'app', '(pages)', 'pagar', '[invoiceId]', 'page_client-reference-manifest.js'),
    'globalThis.__RSC_MANIFEST={};',
    'utf-8'
  );
  await fs.writeFile(
    path.join(rootDir, '.next', 'server', 'pages', '_error.js'),
    'exports.id=1;exports.modules={1:()=>{}};',
    'utf-8'
  );
  await fs.writeFile(
    path.join(rootDir, '.next', 'static', 'chunks', 'framework-abc123.js'),
    'console.log("framework");',
    'utf-8'
  );

  // Frontend vendor hash bundle > 100KB
  await fs.writeFile(
    path.join(rootDir, '.next', 'static', 'chunks', 'aaea2bcf-vendor123.js'),
    `/* react-dom ReactDOM createRootImpl */ ${'const _v = 1;\n'.repeat(8000)}`,
    'utf-8'
  );

  // route.js ach/consent con SequenceExpression, shims, runtime D, handler POST x, y mod_29465 con 2 SPs y refs c(22161)/c(41222)
  const routeCode = `(() => {
    var a = {};
    a.id = 6217, a.ids = [6217], a.modules = {
      261: a => { "use strict"; a.exports = require("next/dist/shared/lib/router/utils/app-paths"); },
      1708: a => { "use strict"; a.exports = require("node:process"); },
      96487: () => {},
      42410: (a, b, c) => {
        "use strict";
        c.d(b, { POST: () => x });
        var v = c(29465);
        async function D(req, res) {
          const entry = previousCacheEntry;
          return y.handleResponse({
            req,
            routeKind: RouteKind.APP_ROUTE,
            minimalMode: !1,
            meta: getRequestMeta(req, "minimalMode")
          });
        }
        async function x(req) {
          const body = await req.json();
          const flag = !0;
          const empty = void 0;
          return v.pq(body.nu_doc, flag, empty);
        }
      },
      29465: (a, b, c) => {
        "use strict";
        c.d(b, { pq: () => g, zp: () => h });
        var db = c(22161);
        var flow = c(41222);
        async function g(doc, active) {
          const req = db.request();
          return req.input("doc", doc), req.input("active", active ? !0 : !1), req.execute("usp_ach_consent_log_create");
        }
        async function h(id) {
          const res = await flow.createFlow(id);
          return db.request().input("id", res).execute("usp_ach_debit_info_tmp_create");
        }
      }
    };
    var r = require("../../../../webpack-runtime.js");
    r.C(a);
    var e = r.X(0, [2161, 390, 6956], () => r(r.s = 42410));
    module.exports = e;
  })();`;
  await fs.writeFile(
    path.join(rootDir, '.next', 'server', 'app', 'api', 'ach', 'consent', 'route.js'),
    routeCode,
    'utf-8'
  );

  // square/charge/route.js con handler POST real (entryModuleId=70001) + 5 modulos internos del SDK de square
  const squareRouteCode = `(() => {
    var a = {};
    a.id = 7001, a.ids = [7001], a.modules = {
      261: a => { "use strict"; a.exports = require("next/dist/shared/lib/router/utils/app-paths"); },
      70001: (a, b, c) => {
        "use strict";
        c.d(b, { POST: () => chargeHandler });
        var db = c(41222);
        var sq = c(70002);
        async function chargeHandler(req) {
          const payload = await req.json();
          const payment = await sq.createPayment(payload);
          await db.createFlow(payment.id);
          return NextResponse.json({ ok: true, id: payment.id }, { status: 200 });
        }
      },
      70002: (a, b, c) => {
        "use strict";
        class SquareClient { constructor(opts) { this.url = "https://connect.squareup.com"; this.opts = opts; } }
        class SquareError extends Error { constructor(msg) { super(msg); this.name = "SquareError"; } }
        const env = { SquareEnvironment: "production", SquareVersion: "2025-01-01" };
        b.SquareClient = SquareClient;
        b.SquareError = SquareError;
        b.env = env;
      },
      70003: (a, b, c) => {
        "use strict";
        // core/schemas serialization DTO
        const paymentSchema = serialization.object({ id: "str", note: "core/schemas", opts: "RequestOptions" });
        b.paymentSchema = paymentSchema;
      },
      70004: (a, b, c) => {
        "use strict";
        // core/fetcher HttpResponsePromise
        async function makeFetcher(req) { return HttpResponsePromise.from(core_fetcher(req), "WithRawResponse", "core/fetcher"); }
        b.makeFetcher = makeFetcher;
      },
      70005: (a, b, c) => {
        "use strict";
        class SquareTimeoutError extends ApiError { constructor(m) { super(m); this.kind = "BearerAuthProvider"; } }
        b.SquareTimeoutError = SquareTimeoutError;
      },
      70006: (a, b, c) => {
        "use strict";
        const largeDto = {
          kind: "openapi",
          parser: "serialization",
          mapper: "objectWithoutOptionalProperties",
          extra: "${'x'.repeat(650)}"
        };
        class CatalogItemSerializer { toJson() { return largeDto; } }
        b.CatalogItemSerializer = CatalogItemSerializer;
      }
    };
    var r = require("../../../../webpack-runtime.js");
    r.C(a);
    var e = r.X(0, [390], () => r(r.s = 70001));
    module.exports = e;
  })();`;
  await fs.writeFile(
    path.join(rootDir, '.next', 'server', 'app', 'api', 'square', 'charge', 'route.js'),
    squareRouteCode,
    'utf-8'
  );

  // app/(pages)/pagar/[invoiceId]/page.js con solo shims next/dist/... -> framework_runtime (NO vendor_dependency)
  const pagarPageCode = `(() => {
    var a = {};
    a.id = 8001, a.ids = [8001], a.modules = {
      111: a => { "use strict"; a.exports = require("next/dist/compiled/react"); },
      112: a => { "use strict"; a.exports = require("next/dist/server/app-render/work-unit-async-storage.external.js"); },
      80010: (a, b, c) => {
        "use strict";
        const mod = new AppPageRouteModule({ page: "/pagar/[invoiceId]", next: "next/dist/shared/lib" });
        b.routeModule = mod;
      }
    };
    var r = require("../../../../../webpack-runtime.js");
    r.C(a);
    module.exports = r.X(0, [], () => r(r.s = 80010));
  })();`;
  await fs.writeFile(
    path.join(rootDir, '.next', 'server', 'app', '(pages)', 'pagar', '[invoiceId]', 'page.js'),
    pagarPageCode,
    'utf-8'
  );

  // app/(pages)/doc/[nu_doc]/plaid/page.js que referencia "/api/ach/consent" y "POST"
  const plaidPageCode = `exports.id = 8002, exports.ids = [8002], exports.modules = {
    113: a => { "use strict"; a.exports = require("next/dist/shared/lib/router/utils/app-paths"); },
    80020: (a, b, c) => {
      "use strict";
      async function PlaidPage() {
        return fetch("/api/ach/consent", { method: "POST" });
      }
      b.default = PlaidPage;
    }
  };`;
  await fs.writeFile(
    path.join(rootDir, '.next', 'server', 'app', '(pages)', 'doc', '[nu_doc]', 'plaid', 'page.js'),
    plaidPageCode,
    'utf-8'
  );

  // 390.js en formato SequenceExpression minificado (incluye usp_*, .execute() no-usp y sp_prepare/sp_execute/sp_unprepare)
  const chunk390Code = `"use strict";exports.id=390,exports.ids=[390],exports.modules={41222:(a,b,c)=>{"use strict";c.d(b,{createFlow:()=>createFlow,addDoc:()=>addDoc,voidInv:()=>voidInv});var db=c(22161);async function createFlow(userId){const enabled=!0;const apiKey=process.env.EPAY_FLOW_KEY;return db.request().input("userId",userId).input("k",apiKey||void 0).execute("usp_flowrequest_create")}async function addDoc(d){return db.request().input("d",d).execute("addConvergeDoc")}async function voidInv(id){await db.request().execute("sp_prepare");await db.request().execute("sp_execute");await db.request().execute("sp_unprepare");return db.request().input("id",id).execute("api_invoice_void")}}};`;
  await fs.writeFile(
    path.join(rootDir, '.next', 'server', 'chunks', '390.js'),
    chunk390Code,
    'utf-8'
  );

  // 2161.js (vendor mssql/tedious con re-export 22161 -> c(51987))
  const chunk2161Code = `exports.id=2161,exports.ids=[2161],exports.modules={22161:(a,b,c)=>{"use strict";a.exports=c(51987)},51987:(a,b,c)=>{"use strict";const driver="tedious",poolLib="tarn",cmds=["sp_prepare","sp_execute","sp_unprepare"];class ConnectionPool{constructor(){this.driver=driver;this.poolLib=poolLib;this.cmds=cmds}}a.exports={ConnectionPool}}};`;
  await fs.writeFile(
    path.join(rootDir, '.next', 'server', 'chunks', '2161.js'),
    chunk2161Code,
    'utf-8'
  );

  // 6956.js (vendor readable-stream polyfill)
  const chunk6956Code = `exports.id=6956,exports.ids=[6956],exports.modules={69560:(a,b,c)=>{"use strict";class AbortError extends Error{}function validateAbortSignal(s){return s}function isReadableNodeStream(s){return Boolean(s&&s.kIsDestroyed)}function pipeline(a,b){return[a,b,validateAbortSignal,isReadableNodeStream,AbortError]}b.pipeline=pipeline}};`;
  await fs.writeFile(
    path.join(rootDir, '.next', 'server', 'chunks', '6956.js'),
    chunk6956Code,
    'utf-8'
  );

  // 6957.js (vendor swr)
  const chunk6957Code = `exports.id=6957,exports.ids=[6957],exports.modules={69570:(a,b,c)=>{"use strict";const SWRGlobalState=new WeakMap(),INFINITE_PREFIX="$inf$";function useSWRConfig(){return{SWRGlobalState,INFINITE_PREFIX,tag:"swr/_internal"}}b.SWRConfig=function SWRConfig(){return useSWRConfig()};b.unstable_serialize=()=>INFINITE_PREFIX}};`;
  await fs.writeFile(
    path.join(rootDir, '.next', 'server', 'chunks', '6957.js'),
    chunk6957Code,
    'utf-8'
  );

  // Client React chunk con self.webpackChunk_N_E.push
  const clientChunkCode = `(self.webpackChunk_N_E = self.webpackChunk_N_E || []).push([[1842], {
    88123: (e, t, n) => {
      "use strict";
      n.d(t, { ConsentBanner: () => ConsentBanner });
      function ConsentBanner(props) {
        const show = !0;
        const hidden = !1;
        return show && !hidden ? props.label : void 0;
      }
    }
  }]);`;
  await fs.writeFile(
    path.join(rootDir, '.next', 'static', 'chunks', 'app', 'page-abc.js'),
    clientChunkCode,
    'utf-8'
  );

  return { rootDir, outRoot };
}

describe('ProjectScannerService v2.1.1', () => {
  it('filtra manifiestos, _error.js, readable-stream, swr, vendor frontend y SDK square intra-ruta; rescata paginas y corrige reportes/ETA', async () => {
    const { rootDir, outRoot } = await createMiniEpayProject();
    try {
      const scanner = new ProjectScannerService();
      const result = await scanner.scanProject(rootDir, {
        projectName: 'epay',
        maxChunkChars: 2000,
      });

      // 1. Manifiestos *_client-reference-manifest.js y pages/_error.js -> framework_runtime
      const skipManifestRoute = result.skippedFiles.find((s) =>
        s.relativePath.endsWith('route_client-reference-manifest.js')
      );
      const skipManifestPage = result.skippedFiles.find((s) =>
        s.relativePath.endsWith('page_client-reference-manifest.js')
      );
      const skipErrorPage = result.skippedFiles.find((s) =>
        s.relativePath.endsWith('pages/_error.js')
      );
      assert.equal(skipManifestRoute?.skipCategory, 'framework_runtime');
      assert.equal(skipManifestPage?.skipCategory, 'framework_runtime');
      assert.equal(skipErrorPage?.skipCategory, 'framework_runtime');

      // 2. 2161.js (mssql), 6956.js (readable-stream), 6957.js (swr) y aaea2bcf-vendor123.js -> vendor_dependency
      const skip2161 = result.skippedFiles.find((s) => s.relativePath.endsWith('/2161.js'));
      const skip6956 = result.skippedFiles.find((s) => s.relativePath.endsWith('/6956.js'));
      const skip6957 = result.skippedFiles.find((s) => s.relativePath.endsWith('/6957.js'));
      const skipFeVendor = result.skippedFiles.find((s) =>
        s.relativePath.endsWith('aaea2bcf-vendor123.js')
      );
      assert.equal(skip2161?.skipCategory, 'vendor_dependency');
      assert.equal(skip2161?.matchedVendorPackage, 'mssql');
      assert.equal(skip6956?.skipCategory, 'vendor_dependency');
      assert.equal(skip6956?.matchedVendorPackage, 'readable-stream');
      assert.equal(skip6957?.skipCategory, 'vendor_dependency');
      assert.equal(skip6957?.matchedVendorPackage, 'swr');
      assert.equal(skipFeVendor?.skipCategory, 'vendor_dependency');

      // 3. square/charge/route.js: 5 modulos SDK omitidos intra-ruta, handler POST preservado
      const recSquare = result.recoveredFiles.find((f) =>
        f.relativePath.endsWith('/api/square/charge/route.js')
      );
      assert.ok(recSquare, 'square/charge/route.js debe recuperarse');
      assert.ok(
        recSquare.skippedVendorModules >= 5,
        `Debe omitir >=5 modulos SDK square, omitio ${recSquare.skippedVendorModules}`
      );
      assert.ok(recSquare.moduleIds.includes('70001'));
      assert.equal(recSquare.moduleIds.includes('70002'), false);
      assert.equal(recSquare.moduleIds.includes('70006'), false);
      assert.ok(recSquare.httpMethods.includes('POST'));
      assert.ok(recSquare.recoveredCode.includes('chargeHandler'));
      assert.equal(recSquare.recoveredCode.includes('CatalogItemSerializer'), false);

      // 4. app/(pages)/pagar/[invoiceId]/page.js NO debe ser vendor_dependency: 'next'
      const skipPagar = result.skippedFiles.find((s) =>
        s.relativePath.endsWith('pagar/[invoiceId]/page.js')
      );
      const recPagar = result.recoveredFiles.find((f) =>
        f.relativePath.endsWith('pagar/[invoiceId]/page.js')
      );
      assert.equal(skipPagar?.skipCategory === 'vendor_dependency', false);
      assert.ok(
        skipPagar?.skipCategory === 'framework_runtime' || recPagar !== undefined,
        'pagar/page.js debe ser framework_runtime o recovered, nunca vendor_dependency'
      );

      // 5. sharedChunks[390.js].moduleIds poblado, shimsSkipped > 1, plaid/page.js ruta correcta
      const recRoute = result.recoveredFiles.find((f) =>
        f.relativePath.endsWith('/api/ach/consent/route.js')
      );
      const rec390 = result.recoveredFiles.find((f) => f.relativePath.endsWith('/chunks/390.js'));
      const recClient = result.recoveredFiles.find((f) =>
        f.relativePath.endsWith('/chunks/app/page-abc.js')
      );
      assert.ok(recRoute && rec390 && recClient);
      assert.ok(rec390.moduleIds.includes('41222'));
      assert.ok(rec390.storedProcedures.includes('usp_flowrequest_create'));
      assert.ok(result.summary.skippedShimModules > 1, `shims_omitidos=${result.summary.skippedShimModules}`);
      assert.ok(recRoute.recoveredCode.includes('// [dep] 22161 -> mssql'));
      assert.ok(recRoute.recoveredCode.includes('// [dep] 41222 -> shared/chunks/390.js'));
      assert.equal(recRoute.recoveredCode.includes('!0'), false);
      assert.equal(recRoute.recoveredCode.includes('!1'), false);
      assert.equal(recRoute.recoveredCode.includes('void 0'), false);

      const plaidEntry = result.projectIndex.apiRoutes.find((r) =>
        r.relativePath.endsWith('plaid/page.js')
      );
      assert.ok(plaidEntry, 'plaid/page.js debe aparecer en apiRoutes como page_server');
      assert.equal(plaidEntry.type, 'page_server');
      assert.equal(plaidEntry.route, '/doc/[nu_doc]/plaid');
      assert.deepEqual(plaidEntry.httpMethods, []);

      const shared390 = result.projectIndex.sharedChunks.find((c) =>
        c.relativePath.endsWith('/390.js')
      );
      assert.deepEqual(shared390?.moduleIds, ['41222']);

      // 6. ETA coherente (--fast-only no suma granite4 para chunks de 7b) y --scope=core filtra correctamente
      assert.equal(result.etaEstimate.docsForFastChunks, result.etaEstimate.fastOnlyChunks);
      assert.equal(result.etaEstimate.docsForNightlyChunks, result.etaEstimate.nightlyChunks);
      assert.equal(
        result.etaEstimate.docsChunks,
        result.etaEstimate.docsForFastChunks + result.etaEstimate.docsForNightlyChunks
      );
      assert.ok(result.coreEtaEstimate.fastOnlyChunks + result.coreEtaEstimate.nightlyChunks <= result.etaEstimate.fastOnlyChunks + result.etaEstimate.nightlyChunks);
      assert.equal(isCoreBusinessFile(recRoute), true);
      assert.equal(isCoreBusinessFile(rec390), true);
      assert.equal(isCoreBusinessFile(recClient), false);

      // 7. PROJECT_MAP.md y project_index.json consistentes
      const written = await scanner.writeRecoveredArtifacts(result, outRoot);
      const mapMd = await fs.readFile(path.join(written.projectOutDir, 'PROJECT_MAP.md'), 'utf-8');
      const indexJson = JSON.parse(
        await fs.readFile(path.join(written.projectOutDir, 'project_index.json'), 'utf-8')
      ) as { version: string; summary: { skippedVendorModules: number; uniqueStoredProcedures: string[] } };

      assert.equal(indexJson.version, '2.1.2');
      assert.ok(indexJson.summary.skippedVendorModules >= 5);
      assert.deepEqual(indexJson.summary.uniqueStoredProcedures, [
        'addConvergeDoc',
        'api_invoice_void',
        'usp_ach_consent_log_create',
        'usp_ach_debit_info_tmp_create',
        'usp_flowrequest_create',
      ]);
      assert.ok(mapMd.includes('--scope=core'));
      assert.ok(mapMd.includes('readable-stream'));
      assert.ok(mapMd.includes('/doc/[nu_doc]/plaid'));
    } finally {
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  });

  it('v2.1.2: BFS intra-ruta poda mod_48 -> mod_147 alcanzables solo via SDK y preserva entry/helper', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'df-v212-bfs-'));
    try {
      await fs.mkdir(path.join(rootDir, '.next', 'server', 'app', 'api', 'square', 'charge'), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(rootDir, 'package.json'),
        JSON.stringify({ dependencies: { square: '^40.0.0', next: '^15.5.12' } }),
        'utf-8'
      );
      const code = `(() => {
        var a = {};
        a.id = 7100, a.ids = [7100], a.modules = {
          90001: (a, b, c) => {
            "use strict";
            c.d(b, { POST: () => postCharge });
            var helper = c(90010);
            var sdk = c(90020);
            async function postCharge(req) {
              const body = await req.json();
              const res = await sdk.pay(body);
              return helper.ok(res);
            }
          },
          90010: (a, b, c) => {
            "use strict";
            function ok(data) { return NextResponse.json({ ok: true, data }); }
            b.ok = ok;
          },
          90020: (a, b, c) => {
            "use strict";
            var low = c(48);
            class SquareClient { constructor() { this.url = "https://connect.squareup.com"; } }
            class SquareError extends Error {}
            b.pay = (x) => low.run(new SquareClient(), x, SquareError);
          },
          90021: (a, b, c) => {
            "use strict";
            const schema = serialization.object({ a: "core/schemas", b: "RequestOptions" });
            b.schema = schema;
          },
          48: (a, b, c) => {
            "use strict";
            var deeper = c(147);
            b.run = (client, x) => deeper.transform(client, x);
          },
          147: (a, b, c) => {
            "use strict";
            b.transform = (client, x) => ({ c: client, x, tag: "internal-node" });
          }
        };
        var r = require("../../../../webpack-runtime.js");
        r.C(a);
        module.exports = r.X(0, [], () => r(r.s = 90001));
      })();`;
      await fs.writeFile(
        path.join(rootDir, '.next', 'server', 'app', 'api', 'square', 'charge', 'route.js'),
        code,
        'utf-8'
      );

      const scanner = new ProjectScannerService();
      const result = await scanner.scanProject(rootDir, { projectName: 'epay' });
      const sq = result.recoveredFiles.find((f) => f.relativePath.includes('square/charge/route.js'));
      assert.ok(sq, 'square/charge/route.js debe recuperarse');
      assert.deepEqual(sq.moduleIds, ['90001', '90010']);
      assert.equal(sq.skippedVendorModules, 4); // 90020, 90021 (semillas) + 48, 147 (podados BFS)
      assert.equal(sq.recoveredCode.includes('internal-node'), false);
      assert.ok(sq.recoveredCode.includes('postCharge'));
      assert.ok(sq.recoveredCode.includes('function ok('));
    } finally {
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  });

  it('v2.1.2: clasifica zod (3128/4395), next/dist (9543), jose mixto (7025) y preserva 8511', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'df-v212-shared-'));
    try {
      await fs.mkdir(path.join(rootDir, '.next', 'server', 'chunks'), { recursive: true });
      await fs.writeFile(
        path.join(rootDir, 'package.json'),
        JSON.stringify({ dependencies: { zod: '^3.24.0', jose: '^5.0.0', mssql: '^11.0.0', 'next-auth': '^4.24.0', next: '^15.5.12' } }),
        'utf-8'
      );

      // 3128.js (zod puro)
      await fs.writeFile(
        path.join(rootDir, '.next', 'server', 'chunks', '3128.js'),
        `exports.id=3128,exports.ids=[3128],exports.modules={31280:(a,b)=>{const z={${'ZodIssueCode,"zod",ZodParsedType,'.repeat(5)}};b.z=z}};`,
        'utf-8'
      );
      // 4395.js (zod con falsos positivos `api/` en strings, 0 NextResponse, 0 SQL)
      await fs.writeFile(
        path.join(rootDir, '.next', 'server', 'chunks', '4395.js'),
        `exports.id=4395,exports.ids=[4395],exports.modules={43950:(a,b)=>{const docs=["api/v1/schema","api/v2/ref",${'ZodError,addIssueToContext,"zod",'.repeat(5)}];b.docs=docs}};`,
        'utf-8'
      );
      // 9543.js (>= 5 next/dist, 0 NextResponse, 0 .execute)
      await fs.writeFile(
        path.join(rootDir, '.next', 'server', 'chunks', '9543.js'),
        `exports.id=9543,exports.ids=[9543],exports.modules={95430:(a,b)=>{const refs=["next/dist/a","next/dist/b","next/dist/c","next/dist/d","next/dist/e"];b.refs=refs}};`,
        'utf-8'
      );
      // 7025.js mixto: submodulo jose puro + submodulo mssql/next-auth
      await fs.writeFile(
        path.join(rootDir, '.next', 'server', 'chunks', '7025.js'),
        `exports.id=7025,exports.ids=[7025],exports.modules={70251:(a,b)=>{const joseInfo={err:"JOSEError",hdr:"decodeProtectedHeader",ver:"JWSSignatureVerificationFailed",fn:"CompactSign"};b.joseInfo=joseInfo},70252:(a,b)=>{const authCfg={provider:"next-auth",db:"mssql",note:"decodeProtectedHeader JOSEError JWSSignatureVerificationFailed"};b.authCfg=authCfg}};`,
        'utf-8'
      );
      // 8511.js ambiguo (crypto) -> debe conservarse intacto
      await fs.writeFile(
        path.join(rootDir, '.next', 'server', 'chunks', '8511.js'),
        `exports.id=8511,exports.ids=[8511],exports.modules={85110:(a,b)=>{const cryptoHelper={alg:"aes-256-gcm",name:"epayCrypto",len:32};b.cryptoHelper=cryptoHelper}};`,
        'utf-8'
      );

      const scanner = new ProjectScannerService();
      const result = await scanner.scanProject(rootDir, { projectName: 'epay' });

      const s3128 = result.skippedFiles.find((s) => s.relativePath.endsWith('/3128.js'));
      const s4395 = result.skippedFiles.find((s) => s.relativePath.endsWith('/4395.js'));
      const s9543 = result.skippedFiles.find((s) => s.relativePath.endsWith('/9543.js'));
      assert.equal(s3128?.skipCategory, 'vendor_dependency');
      assert.equal(s3128?.matchedVendorPackage, 'zod');
      assert.equal(s4395?.skipCategory, 'vendor_dependency');
      assert.equal(s4395?.matchedVendorPackage, 'zod');
      assert.equal(s9543?.skipCategory, 'framework_runtime');
      assert.equal(s9543?.matchedVendorPackage, 'next');

      const r7025 = result.recoveredFiles.find((f) => f.relativePath.endsWith('/7025.js'));
      assert.ok(r7025, '7025.js debe recuperarse conservando el submodulo mssql/next-auth');
      assert.deepEqual(r7025.moduleIds, ['70252']);
      assert.equal(r7025.recoveredCode.includes('CompactSign'), false);
      assert.ok(r7025.recoveredCode.includes('next-auth'));

      const r8511 = result.recoveredFiles.find((f) => f.relativePath.endsWith('/8511.js'));
      assert.ok(r8511, '8511.js ambiguo (crypto) debe conservarse en recovered/');
      assert.deepEqual(r8511.moduleIds, ['85110']);
    } finally {
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  });

  it('deminifyCodeDeterministic normaliza !0, !1, void 0, (0, fn) y SequenceExpression', async () => {
    const raw = `function f(a, b) { const x = !0; const y = !1; const z = void 0; (0, a.run)(x), b.log(y); return b.save(z), x; }`;
    const out = await deminifyCodeDeterministic(raw);
    assert.ok(out.includes('const x = true;'));
    assert.ok(out.includes('const y = false;'));
    assert.ok(out.includes('const z = undefined;'));
    assert.ok(out.includes('a.run(x);'));
    assert.ok(out.includes('b.log(y);'));
    assert.ok(out.includes('b.save(z);'));
    assert.ok(out.includes('return x;'));
    assert.equal(out.includes('(0,'), false);
  });

  it('parseAutoArgs soporta todos los flags CLI v2.1.1 incluido --scope=all|core', () => {
    assert.equal(parseAutoArgs(['--help']).help, true);
    const det = parseAutoArgs(['/srv/epay']);
    assert.equal(det.deterministicOnly, true);
    assert.equal(det.scope, 'all');

    const core = parseAutoArgs([
      '/srv/epay',
      '--project=epay',
      '--scope=core',
      '--fast-only',
      '--skip-docs',
      '--max-llm-chunks=25',
      '--reset',
    ]);
    assert.equal(core.projectName, 'epay');
    assert.equal(core.scope, 'core');
    assert.equal(core.fastOnly, true);
    assert.equal(core.skipDocs, true);
    assert.equal(core.maxLlmChunks, 25);
    assert.equal(core.reset, true);

    assert.throws(() => parseAutoArgs(['/srv/epay', '--scope=invalid']), /--scope/);

    const only = parseAutoArgs(['/srv/epay', '--fast-only', '--only=390.js, ach/consent']);
    assert.deepEqual(only.onlyPatterns, ['390.js', 'ach/consent']);
    assert.throws(() => parseAutoArgs(['/srv/epay', '--only=  ,  ']), /--only/);
  });
});
