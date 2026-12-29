// tests/project-scanner.test.ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ProjectScannerService,
  deminifyCodeDeterministic,
} from '../src/infrastructure/ast/ProjectScannerService.ts';
import { parseAutoArgs } from '../src/workers/auto.ts';

async function createMiniEpayProject(): Promise<{ rootDir: string; outRoot: string }> {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'df-v210-epay-'));
  const outRoot = path.join(rootDir, '_out');

  await fs.mkdir(path.join(rootDir, '.next', 'server', 'app', 'api', 'ach', 'consent'), {
    recursive: true,
  });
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
          next: '^15.5.12',
          react: '^19.1.0',
        },
      },
      null,
      2
    ),
    'utf-8'
  );

  // Runtime conocido a ignorar
  await fs.writeFile(
    path.join(rootDir, '.next', 'server', 'webpack-runtime.js'),
    'module.exports = {};',
    'utf-8'
  );
  await fs.writeFile(
    path.join(rootDir, '.next', 'static', 'chunks', 'framework-abc123.js'),
    'console.log("framework");',
    'utf-8'
  );

  // route.js con IIFE Webpack, shims, runtime D, handler POST x, y mod_29465 con 2 SPs y refs c(22161)/c(41222)
  const routeCode = `(() => {
    var a = {};
    a.id = 6217;
    a.ids = [6217];
    a.modules = {
      261: a => { "use strict"; a.exports = require("next/dist/shared/lib/router/utils/app-paths"); },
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

  // 390.js (chunk propio con SP usp_flowrequest_create)
  const chunk390Code = `exports.id = 390;
  exports.ids = [390];
  exports.modules = {
    41222: (a, b, c) => {
      "use strict";
      c.d(b, { createFlow: () => createFlow });
      var db = c(22161);
      async function createFlow(userId) {
        const enabled = !0;
        const apiKey = process.env.EPAY_FLOW_KEY;
        return db.request().input("userId", userId).input("k", apiKey || void 0).execute("usp_flowrequest_create");
      }
    }
  };`;
  await fs.writeFile(
    path.join(rootDir, '.next', 'server', 'chunks', '390.js'),
    chunk390Code,
    'utf-8'
  );

  // 2161.js (vendor mssql/tedious con re-export 22161 -> c(51987))
  const chunk2161Code = `exports.id = 2161;
  exports.ids = [2161];
  exports.modules = {
    22161: (a, b, c) => {
      "use strict";
      a.exports = c(51987);
    },
    51987: (a, b, c) => {
      "use strict";
      const driver = "tedious";
      const poolLib = "tarn";
      const cmds = ["sp_prepare", "sp_execute", "sp_unprepare"];
      class ConnectionPool {
        constructor() { this.driver = driver; this.poolLib = poolLib; this.cmds = cmds; }
      }
      a.exports = { ConnectionPool };
    }
  };`;
  await fs.writeFile(
    path.join(rootDir, '.next', 'server', 'chunks', '2161.js'),
    chunk2161Code,
    'utf-8'
  );

  // 6956.js (vendor swr)
  const chunk6956Code = `exports.id = 6956;
  exports.ids = [6956];
  exports.modules = {
    69560: (a, b, c) => {
      "use strict";
      const SWRGlobalState = new WeakMap();
      const INFINITE_PREFIX = "$inf$";
      function useSWRConfig() { return { SWRGlobalState, INFINITE_PREFIX, tag: "swr/_internal" }; }
      b.SWRConfig = function SWRConfig() { return useSWRConfig(); };
      b.unstable_serialize = () => INFINITE_PREFIX;
    }
  };`;
  await fs.writeFile(
    path.join(rootDir, '.next', 'server', 'chunks', '6956.js'),
    chunk6956Code,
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

describe('ProjectScannerService v2.1.0', () => {
  it('clasifica 2161.js y 6956.js como vendor, recupera 390.js + route.js + client chunk y resuelve refs cruzadas', async () => {
    const { rootDir, outRoot } = await createMiniEpayProject();
    try {
      const scanner = new ProjectScannerService();
      const result = await scanner.scanProject(rootDir, {
        projectName: 'epay',
        maxChunkChars: 2000,
      });

      // 1. 2161.js y 6956.js omitidos como vendor_dependency
      const skip2161 = result.skippedFiles.find((s) => s.relativePath.endsWith('/2161.js'));
      const skip6956 = result.skippedFiles.find((s) => s.relativePath.endsWith('/6956.js'));
      assert.ok(skip2161, '2161.js debe clasificarse como omitido');
      assert.equal(skip2161.skipCategory, 'vendor_dependency');
      assert.equal(skip2161.matchedVendorPackage, 'mssql');
      assert.ok(skip6956, '6956.js debe clasificarse como omitido');
      assert.equal(skip6956.skipCategory, 'vendor_dependency');
      assert.equal(skip6956.matchedVendorPackage, 'swr');

      assert.equal(
        result.recoveredFiles.some((f) => f.relativePath.endsWith('/2161.js')),
        false
      );
      assert.equal(
        result.recoveredFiles.some((f) => f.relativePath.endsWith('/6956.js')),
        false
      );

      // 2. 390.js (41222), route.js (42410 + 29465) y page-abc.js (88123) si se recuperan
      const recRoute = result.recoveredFiles.find((f) =>
        f.relativePath.endsWith('/api/ach/consent/route.js')
      );
      const rec390 = result.recoveredFiles.find((f) => f.relativePath.endsWith('/chunks/390.js'));
      const recClient = result.recoveredFiles.find((f) =>
        f.relativePath.endsWith('/chunks/app/page-abc.js')
      );
      assert.ok(recRoute, 'route.js debe recuperarse');
      assert.ok(rec390, '390.js debe recuperarse');
      assert.ok(recClient, 'page-abc.js cliente debe recuperarse');
      assert.equal(recClient.layer, 'frontend_react');
      assert.ok(recClient.moduleIds.includes('88123'));

      assert.ok(rec390.moduleIds.includes('41222'));
      assert.ok(rec390.storedProcedures.includes('usp_flowrequest_create'));
      assert.ok(rec390.envVars.includes('EPAY_FLOW_KEY'));

      assert.ok(recRoute.moduleIds.includes('42410'));
      assert.ok(recRoute.moduleIds.includes('29465'));
      assert.ok(recRoute.httpMethods.includes('POST'));
      assert.ok(recRoute.storedProcedures.includes('usp_ach_consent_log_create'));
      assert.ok(recRoute.storedProcedures.includes('usp_ach_debit_info_tmp_create'));

      // 3. Resolucion global en cabeceras de recovered/: 22161 -> mssql y 41222 -> shared/chunks/390.js
      assert.ok(
        recRoute.recoveredCode.includes('// [dep] 22161 -> mssql'),
        `Cabecera de route.js debe resolver 22161 -> mssql:\n${recRoute.recoveredCode.slice(0, 600)}`
      );
      assert.ok(
        recRoute.recoveredCode.includes('// [dep] 41222 -> shared/chunks/390.js'),
        `Cabecera de route.js debe resolver 41222 -> shared/chunks/390.js:\n${recRoute.recoveredCode.slice(0, 600)}`
      );
      assert.ok(rec390.recoveredCode.includes('// [dep] 22161 -> mssql'));

      // 4. Desminificacion !0/!1/void 0 y SequenceExpression
      assert.equal(recRoute.recoveredCode.includes('!0'), false);
      assert.equal(recRoute.recoveredCode.includes('!1'), false);
      assert.equal(recRoute.recoveredCode.includes('void 0'), false);
      assert.ok(recRoute.recoveredCode.includes('true'));
      assert.ok(recRoute.recoveredCode.includes('false'));
      assert.ok(recRoute.recoveredCode.includes('undefined'));
      assert.ok(recRoute.recoveredCode.includes('req.input("doc", doc);'));

      // 5. Escribir artefactos y validar PROJECT_MAP.md + project_index.json
      const written = await scanner.writeRecoveredArtifacts(result, outRoot);
      assert.equal(written.writtenFiles, 3);

      const mapMd = await fs.readFile(path.join(written.projectOutDir, 'PROJECT_MAP.md'), 'utf-8');
      const indexJson = JSON.parse(
        await fs.readFile(path.join(written.projectOutDir, 'project_index.json'), 'utf-8')
      ) as { version: string; summary: { businessFiles: number; skippedVendorFiles: number; uniqueStoredProcedures: string[] } };

      assert.equal(indexJson.version, '2.1.0');
      assert.equal(indexJson.summary.businessFiles, 3);
      assert.equal(indexJson.summary.skippedVendorFiles, 2);
      assert.deepEqual(indexJson.summary.uniqueStoredProcedures, [
        'usp_ach_consent_log_create',
        'usp_ach_debit_info_tmp_create',
        'usp_flowrequest_create',
      ]);
      assert.ok(mapMd.includes('usp_flowrequest_create'));
      assert.ok(mapMd.includes('usp_ach_consent_log_create'));
      assert.ok(mapMd.includes('EPAY_FLOW_KEY'));
      assert.ok(mapMd.includes('vendor_dependency'));
      assert.ok(mapMd.includes('2161.js'));
      assert.ok(mapMd.includes('6956.js'));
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

  it('parseAutoArgs soporta todos los flags CLI v2.1.0', () => {
    assert.equal(parseAutoArgs(['--help']).help, true);
    const det = parseAutoArgs(['/srv/epay']);
    assert.equal(det.deterministicOnly, true);
    assert.equal(det.fastOnly, false);

    const fast = parseAutoArgs([
      '/srv/epay',
      '--project=epay',
      '--fast-only',
      '--skip-docs',
      '--max-llm-chunks=25',
      '--reset',
    ]);
    assert.equal(fast.projectName, 'epay');
    assert.equal(fast.fastOnly, true);
    assert.equal(fast.deterministicOnly, false);
    assert.equal(fast.skipDocs, true);
    assert.equal(fast.maxLlmChunks, 25);
    assert.equal(fast.reset, true);

    const nightly = parseAutoArgs(['/srv/epay', '--fast-only', '--include-nightly']);
    assert.equal(nightly.includeNightly, true);
    assert.equal(nightly.fastOnly, false);
  });
});
