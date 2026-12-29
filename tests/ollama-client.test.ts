// tests/ollama-client.test.ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  OllamaClient,
  stripCodeFences,
  type OllamaTransportRequest,
} from '../src/infrastructure/ollama/OllamaClient.ts';
import { ARCHITECT_DOCS_SCHEMA, FIXED_SYSTEM_PROMPTS } from '../src/config/models.ts';
import type { DeterministicAstFacts } from '../src/domain/types.ts';

function sampleAstFacts(overrides?: Partial<DeterministicAstFacts>): DeterministicAstFacts {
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
      storedProcedures: ['usp_ProcessPayment'],
      verbs: ['EXEC'],
      tables: [],
    },
    astLiterals: {
      envVars: ['SQL_SERVER'],
      queues: [],
      urls: ['/api/payments'],
      npmPackages: ['mssql', 'next'],
      httpStatuses: [200, 500],
      headers: ['x-forwarded-for'],
    },
    astMetadata: {
      hasAsync: true,
      hasTryCatch: true,
      isRuntimeBoilerplate: false,
      headerContext: '',
      tokenEstimate: 120,
      isIndivisible: false,
    },
    ...overrides,
  };
}

describe('OllamaClient payloads (Ollama 0.40.26)', () => {
  it('usa /api/embed (nunca /api/embeddings) con num_ctx: 2048 y keep_alive configurable', async () => {
    const captured: OllamaTransportRequest[] = [];
    const client = new OllamaClient({
      transport: async (req) => {
        captured.push(req);
        return {
          embeddings: [Array.from({ length: 1024 }, () => 0.01)],
          done_reason: 'stop',
          prompt_eval_count: 50,
          total_duration: 140_000_000,
        };
      },
    });

    const out = await client.embedBatch(['texto de prueba'], '1m');
    assert.equal(captured.length, 1);
    const req = captured[0]!;
    assert.ok(req.url.endsWith('/api/embed'));
    assert.equal(req.url.includes('/api/embeddings'), false);
    assert.equal(req.payload.model, 'qwen3-embedding:0.6b');
    assert.equal(req.payload.keep_alive, '1m');
    assert.deepEqual(req.payload.options, { num_ctx: 2048 });
    assert.equal(out.embeddings[0]?.length, 1024);
    assert.equal(out.telemetry.durationMs, 140);
  });

  it('envia "think": false en la raiz (no en options) para qwen3:0.6b', async () => {
    const captured: OllamaTransportRequest[] = [];
    const client = new OllamaClient({
      transport: async (req) => {
        captured.push(req);
        return {
          response: JSON.stringify({
            route: 'reconstruct_nightly',
            complexity: 'high',
            domain: 'payments',
            reason: 'usa mssql y usp_ProcessPayment',
            needsReconstruction: true,
          }),
          done_reason: 'stop',
          prompt_eval_count: 200,
          prompt_eval_cached_count: 90,
          eval_count: 45,
          total_duration: 18_900_000_000,
        };
      },
    });

    const out = await client.triageChunk({
      filePath: '.next/server/app/api/payments/route.js',
      chunkName: 'route::POST',
      layer: 'backend_nextjs',
      code: 'export async function POST() { return NextResponse.json({ ok: true }); }',
      astFacts: sampleAstFacts(),
    });

    const req = captured[0]!;
    const options = req.payload.options as Record<string, unknown>;
    assert.equal(req.payload.model, 'qwen3:0.6b');
    assert.equal(req.payload.think, false);
    assert.equal('think' in options, false);
    assert.equal(req.payload.format, 'json');
    assert.equal(options.temperature, 0);
    assert.equal(options.num_ctx, 2048);
    assert.equal('num_gpu' in options, false);
    assert.equal(out.parsed?.route, 'reconstruct_nightly');
    assert.equal(out.telemetry.promptEvalCachedCount, 90);
  });

  it('envia "think": false en raiz y num_gpu: 0 para qwen3.5:2b-q4_K_M (vision)', async () => {
    const captured: OllamaTransportRequest[] = [];
    const client = new OllamaClient({
      transport: async (req) => {
        captured.push(req);
        return {
          response: JSON.stringify({
            visibleTitle: 'Pagos',
            visibleTexts: ['Monto', 'Enviar'],
            interactiveElements: ['Boton Enviar'],
            dataColumns: ['Fecha', 'Estado'],
            routeOrSectionHint: '/payments',
          }),
          done_reason: 'stop',
        };
      },
    });

    await client.describeUiScreenshot({
      imageBase64: 'ZmFrZQ==',
      routeHint: '/payments',
    });

    const req = captured[0]!;
    const options = req.payload.options as Record<string, unknown>;
    assert.equal(req.payload.model, 'qwen3.5:2b-q4_K_M');
    assert.equal(req.payload.think, false);
    assert.equal('think' in options, false);
    assert.equal(options.num_gpu, 0);
    assert.equal(options.num_thread, 4);
    assert.equal(options.num_predict, 250);
    assert.equal(options.temperature, 0);
    assert.deepEqual(req.payload.images, ['ZmFrZQ==']);
  });

  it('granite4:tiny-h envia schema SOLO en format y ausente de system/prompt, con num_gpu: 0', async () => {
    const captured: OllamaTransportRequest[] = [];
    const client = new OllamaClient({
      transport: async (req) => {
        captured.push(req);
        return {
          response: JSON.stringify({
            purpose: 'Procesa pagos via SQL Server.',
            businessRules: ['Ejecuta usp_ProcessPayment'],
            inputs: ['POST /api/payments'],
            outputs: ['HTTP 200', 'HTTP 500'],
            dependencies: ['mssql', 'next'],
            safeEditPoints: ['Validacion de payload'],
            risks: ['Manejo de excepciones SQL'],
          }),
          done_reason: 'stop',
        };
      },
    });

    await client.analyzeAndDocumentArchitect({
      filePath: '.next/server/app/api/payments/route.js',
      chunkName: 'route::POST',
      layer: 'backend_nextjs',
      code: 'export async function POST() { return NextResponse.json({ ok: true }); }',
      astFacts: sampleAstFacts(),
    });

    const req = captured[0]!;
    const options = req.payload.options as Record<string, unknown>;
    const promptText = String(req.payload.prompt);
    const systemText = String(req.payload.system);
    const combinedPrompt = `${systemText}\n${promptText}`;

    assert.equal(req.payload.model, 'granite4:tiny-h');
    assert.deepEqual(req.payload.format, ARCHITECT_DOCS_SCHEMA);
    const props = (req.payload.format as { properties: Record<string, { maxItems?: number }> }).properties;
    assert.equal(props.businessRules?.maxItems, 8);
    assert.equal(props.inputs?.maxItems, 6);
    assert.equal(props.outputs?.maxItems, 6);
    assert.equal(props.dependencies?.maxItems, 8);
    assert.equal(props.safeEditPoints?.maxItems, 6);
    assert.equal(props.risks?.maxItems, 6);
    assert.equal(options.num_gpu, 0);
    assert.equal(options.num_thread, 4);
    assert.ok(Number(options.num_predict) >= 500 && Number(options.num_predict) <= 950);
    assert.equal(options.temperature, 0);

    // Ninguna clave ni palabra de JSON Schema debe duplicarse en prompt/system
    for (const forbidden of [
      'additionalProperties',
      '"properties"',
      '"required"',
      'businessRules',
      'safeEditPoints',
      'json schema',
    ]) {
      assert.equal(
        combinedPrompt.toLowerCase().includes(forbidden.toLowerCase()),
        false,
        `No debe aparecer "${forbidden}" dentro de system/prompt de granite4:tiny-h`
      );
    }

    // Reglas v2.0.3 reforzadas en system prompt fijo
    assert.ok(systemText.includes('"description"'));
    assert.ok(systemText.includes('SQL injection'));
    assert.ok(systemText.includes('verificar validacion/parametrizacion'));

    // Hechos AST verificados si deben inyectarse
    assert.ok(promptText.includes('usp_ProcessPayment'));
    assert.ok(promptText.includes('/api/payments'));
  });

  it('v2.0.3: analyzeAndDocumentArchitect incluye reconstructedTs como apoyo cuando se provee', async () => {
    const captured: OllamaTransportRequest[] = [];
    const client = new OllamaClient({
      transport: async (req) => {
        captured.push(req);
        return {
          response: JSON.stringify({
            purpose: 'Ejecuta consentimiento ACH.',
            businessRules: ['Valida payload'],
            inputs: ['POST'],
            outputs: ['HTTP 200'],
            dependencies: ['mssql'],
            safeEditPoints: ['Validacion'],
            risks: ['Verificar parametrizacion SQL'],
          }),
          done_reason: 'stop',
        };
      },
    });

    await client.analyzeAndDocumentArchitect({
      filePath: 'route.js',
      chunkName: 'route::entry_42410::x',
      layer: 'backend_nextjs',
      code: 'async function x(a) { return a.json(); }',
      reconstructedTs: 'export async function handleConsent(req: Request) { return req.json(); }',
      astFacts: sampleAstFacts(),
    });

    const promptText = String(captured[0]!.payload.prompt);
    assert.ok(promptText.includes('TypeScript reconstruido'));
    assert.ok(promptText.includes('handleConsent'));
  });

  it('qwen2.5-coder:1.5b fuerza num_gpu: 0, num_thread: 4, temperature: 0', async () => {
    const captured: OllamaTransportRequest[] = [];
    const client = new OllamaClient({
      transport: async (req) => {
        captured.push(req);
        return {
          response: JSON.stringify({
            summary: 'Helper de formato',
            renamedSymbols: [],
            keyBehaviors: ['Formatea moneda'],
            needsArchitectDocs: false,
          }),
          done_reason: 'stop',
        };
      },
    });

    await client.extractFastDeobfuscation({
      filePath: 'utils/money.js',
      chunkName: 'money::fmt',
      layer: 'shared',
      code: 'function fmt(a) { return Number(a).toFixed(2); }',
      astFacts: sampleAstFacts(),
    });

    const options = captured[0]!.payload.options as Record<string, unknown>;
    assert.equal(captured[0]!.payload.model, 'qwen2.5-coder:1.5b');
    assert.equal(options.num_gpu, 0);
    assert.equal(options.num_thread, 4);
    assert.equal(options.temperature, 0);
  });

  it('v2.0.3: reconstructHeavyTypeScript usa raw_code sin format, con num_gpu:0, num_thread:4 y temperature:0', async () => {
    const captured: OllamaTransportRequest[] = [];
    const client = new OllamaClient({
      transport: async (req) => {
        captured.push(req);
        return {
          response:
            'Aqui tienes el codigo:\n```ts\nexport async function pq(pool: unknown) {\n  return pool;\n}\n```',
          done_reason: 'stop',
          eval_count: 120,
        };
      },
    });

    const out = await client.reconstructHeavyTypeScript({
      filePath: '.next/server/app/api/ach/consent/route.js',
      chunkName: 'route::mod_29465',
      layer: 'backend_nextjs',
      code: 'c.d(b, { pq: () => g });',
      astFacts: sampleAstFacts(),
    });

    const req = captured[0]!;
    const options = req.payload.options as Record<string, unknown>;
    assert.equal(req.payload.model, 'qwen2.5-coder:7b');
    assert.equal('format' in req.payload, false);
    assert.equal(options.num_gpu, 0);
    assert.equal(options.num_thread, 4);
    assert.equal(options.temperature, 0);
    assert.equal(out.reconstructedTs, 'export async function pq(pool: unknown) {\n  return pool;\n}');
    assert.equal(out.parsed?.summary, '');
    assert.deepEqual(out.parsed?.preservedNotes, []);
  });

  it('v2.0.3: reconstructFastTypeScript (1.5b) usa raw_code sin format con num_gpu:0 y num_predict<=700', async () => {
    const captured: OllamaTransportRequest[] = [];
    const client = new OllamaClient({
      transport: async (req) => {
        captured.push(req);
        return {
          response: '```typescript\nexport async function handlePost(req: Request) { return req.json(); }\n```',
          done_reason: 'stop',
        };
      },
    });

    const out = await client.reconstructFastTypeScript({
      filePath: 'route.js',
      chunkName: 'route::entry_42410::x',
      layer: 'backend_nextjs',
      code: 'async function x(a) { return a.json(); }',
      astFacts: sampleAstFacts(),
    });

    const req = captured[0]!;
    const options = req.payload.options as Record<string, unknown>;
    assert.equal(req.payload.model, 'qwen2.5-coder:1.5b');
    assert.equal('format' in req.payload, false);
    assert.equal(options.num_gpu, 0);
    assert.equal(options.num_thread, 4);
    assert.equal(options.temperature, 0);
    assert.ok(Number(options.num_predict) <= 700);
    assert.ok(out.reconstructedTs.includes('export async function handlePost'));
  });

  it('v2.0.3: stripCodeFences limpia bloques markdown y preambulo minimo', () => {
    assert.equal(
      stripCodeFences('Codigo reconstruido:\n```ts\nexport const ok = true;\n```\n'),
      'export const ok = true;'
    );
    assert.equal(
      stripCodeFences('Resultado:\nexport function sum(a: number, b: number) { return a + b; }'),
      'export function sum(a: number, b: number) { return a + b; }'
    );
    assert.equal(
      stripCodeFences('```typescript\nexport async function partial() {\n  return 1;'),
      'export async function partial() {\n  return 1;'
    );
  });

  it('qwen2.5-coder:7b reintenta UNA vez con contexto extendido si done_reason==="length" y es indivisible', async () => {
    const captured: OllamaTransportRequest[] = [];
    let call = 0;
    const client = new OllamaClient({
      defaultNumCtx: 2048,
      nightlyExtendedCtx: 3072,
      nightlyExtendedPredict: 1200,
      transport: async (req) => {
        captured.push(req);
        call += 1;
        if (call === 1) {
          return {
            response: 'export const amount: number =',
            done_reason: 'length',
          };
        }
        return {
          response: '```ts\nexport const amount: number = 1;\n```',
          done_reason: 'stop',
        };
      },
    });

    const out = await client.reconstructHeavyTypeScript({
      filePath: '.next/server/app/api/payments/route.js',
      chunkName: 'route::POST',
      layer: 'backend_nextjs',
      code: 'export async function POST() { return NextResponse.json({ ok: true }); }',
      astFacts: sampleAstFacts({ astMetadata: { ...sampleAstFacts().astMetadata, isIndivisible: true } }),
      isIndivisible: true,
    });

    assert.equal(captured.length, 2);
    assert.equal(out.attempts.length, 2);
    assert.equal(out.retriedWithExtendedCtx, true);
    const firstOpts = captured[0]!.payload.options as Record<string, unknown>;
    const secondOpts = captured[1]!.payload.options as Record<string, unknown>;
    assert.equal(firstOpts.num_gpu, 0);
    assert.equal(firstOpts.num_ctx, 2048);
    assert.equal(secondOpts.num_ctx, 3072);
    assert.ok(Number(secondOpts.num_predict) <= 1200);
    assert.ok(Number(secondOpts.num_predict) >= 400);
    assert.equal(out.telemetry.doneReason, 'stop');
    assert.equal(out.reconstructedTs, 'export const amount: number = 1;');
  });

  it('qwen2.5-coder:7b NO reintenta si el bloque NO es indivisible', async () => {
    const captured: OllamaTransportRequest[] = [];
    const client = new OllamaClient({
      transport: async (req) => {
        captured.push(req);
        return { response: '', done_reason: 'length' };
      },
    });

    const out = await client.reconstructHeavyTypeScript({
      filePath: 'route.js',
      chunkName: 'route::POST',
      layer: 'backend_nextjs',
      code: 'export async function POST() {}',
      astFacts: sampleAstFacts(),
      isIndivisible: false,
    });

    assert.equal(captured.length, 1);
    assert.equal(out.retriedWithExtendedCtx, false);
  });

  it('v2.0.1: adjunta rawResponseHead/rawResponseTail en fallo de JSON.parse y done_reason==="length"', async () => {
    const truncated = '{"purpose":"inicio-' + 'x'.repeat(700) + '-cola-final';
    const client = new OllamaClient({
      transport: async () => ({
        response: truncated,
        done_reason: 'length',
        eval_count: 800,
      }),
    });

    const out = await client.analyzeAndDocumentArchitect({
      filePath: '.next/server/app/api/ach/consent/route.js',
      chunkName: 'route::entry_42410',
      layer: 'backend_nextjs',
      code: 'export async function POST() {}',
      astFacts: sampleAstFacts(),
    });

    assert.ok(out.parseError !== null);
    assert.equal(out.telemetry.doneReason, 'length');
    assert.equal(out.rawResponseHead?.length, 300);
    assert.ok(out.rawResponseHead?.startsWith('{"purpose":"inicio-'));
    assert.equal(out.rawResponseTail?.length, 500);
    assert.ok(out.rawResponseTail?.endsWith('-cola-final'));
  });

  it('v2.0.1: unloadModel("embed") envia { model, keep_alive: 0 } a /api/generate sin prompt', async () => {
    const captured: OllamaTransportRequest[] = [];
    const client = new OllamaClient({
      transport: async (req) => {
        captured.push(req);
        return { done: true };
      },
    });

    await client.unloadModel('embed');
    assert.equal(captured.length, 1);
    const req = captured[0]!;
    assert.ok(req.url.endsWith('/api/generate'));
    assert.deepEqual(req.payload, {
      model: 'qwen3-embedding:0.6b',
      keep_alive: 0,
    });
    assert.equal('prompt' in req.payload, false);
  });

  it('v2.0.1: triageChunk exige reason no vacio y uso de hechos AST verificados', async () => {
    const captured: OllamaTransportRequest[] = [];
    const client = new OllamaClient({
      transport: async (req) => {
        captured.push(req);
        return {
          response: JSON.stringify({
            route: 'reconstruct_nightly',
            complexity: 'high',
            domain: 'payments',
            reason: 'Contiene usp_ProcessPayment y POST.',
            needsReconstruction: true,
          }),
          done_reason: 'stop',
        };
      },
    });

    await client.triageChunk({
      filePath: 'route.js',
      chunkName: 'route::entry_42410',
      layer: 'backend_nextjs',
      code: 'async function post() {}',
      astFacts: sampleAstFacts(),
    });

    const promptText = String(captured[0]!.payload.prompt);
    assert.ok(promptText.includes('reason'));
    assert.ok(promptText.includes('nunca vacio'));
    assert.ok(promptText.includes('usp_ProcessPayment'));
  });

  it('v2.0.4: system prompts fijos no contienen literales especificos pq, zp ni f.d_()', () => {
    const allPrompts = Object.values(FIXED_SYSTEM_PROMPTS).join('\n');
    for (const specific of ['pq', 'zp', 'f.d_()']) {
      const regex =
        specific === 'f.d_()'
          ? /f\.d_\(\)/
          : new RegExp(`\\b${specific}\\b`);
      assert.equal(
        regex.test(allPrompts),
        false,
        `FIXED_SYSTEM_PROMPTS no debe contener el literal especifico "${specific}"`
      );
    }
  });

  it('v2.0.4: reconstructFast y reconstructHeavy aislan RAG (no incluyen codigo de otros chunks)', async () => {
    const captured: OllamaTransportRequest[] = [];
    const client = new OllamaClient({
      transport: async (req) => {
        captured.push(req);
        return {
          response: 'export async function ok() { return 1; }',
          done_reason: 'stop',
        };
      },
    });

    const poisonNeighbor = [
      {
        id: 'neighbor-1',
        chunkName: 'route::entry_42410::x',
        filePath: 'route.js',
        layer: 'backend_nextjs' as const,
        excerpt: 'SECRET_NEIGHBOR_HANDLER_CODE_DO_NOT_LEAK',
        distance: 0.1,
        astExports: ['POST'],
        usesMssql: false,
        storedProcedures: [],
      },
    ];

    await client.reconstructFastTypeScript({
      filePath: 'route.js',
      chunkName: 'route::mod_29465',
      layer: 'backend_nextjs',
      code: 'export async function helper() { return 1; }',
      astFacts: sampleAstFacts(),
      ragContext: poisonNeighbor,
    });

    await client.reconstructHeavyTypeScript({
      filePath: 'route.js',
      chunkName: 'route::mod_29465',
      layer: 'backend_nextjs',
      code: 'export async function helper() { return 1; }',
      astFacts: sampleAstFacts(),
      ragContext: poisonNeighbor,
    });

    assert.equal(captured.length, 2);
    for (const req of captured) {
      const prompt = String(req.payload.prompt);
      assert.equal(prompt.includes('SECRET_NEIGHBOR_HANDLER_CODE_DO_NOT_LEAK'), false);
      assert.equal(prompt.includes('entry_42410::x'), false);
    }
  });

  it('v2.0.4: granite4:tiny-h recorta reconstructedTs largo y usa resumen compacto de vecinos RAG', async () => {
    const captured: OllamaTransportRequest[] = [];
    const client = new OllamaClient({
      defaultNumCtx: 2048,
      transport: async (req) => {
        captured.push(req);
        return {
          response: JSON.stringify({
            purpose: 'ok',
            businessRules: [],
            inputs: [],
            outputs: [],
            dependencies: [],
            safeEditPoints: [],
            risks: [],
          }),
          done_reason: 'stop',
        };
      },
    });

    const hugeTs = `export async function huge() {\n${'  const row = await db.query();\n'.repeat(120)}\n}`;
    await client.analyzeAndDocumentArchitect({
      filePath: 'route.js',
      chunkName: 'route::entry_42410::x',
      layer: 'backend_nextjs',
      code: 'export async function x(req) { return req.json(); }',
      reconstructedTs: hugeTs,
      astFacts: sampleAstFacts(),
      ragContext: [
        {
          id: 'n-29465',
          chunkName: 'route::mod_29465',
          filePath: 'route.js',
          layer: 'backend_nextjs',
          excerpt: 'NEIGHBOR_RAW_BODY_MUST_NOT_APPEAR',
          distance: 0.2,
          astExports: ['pq', 'zp'],
          usesMssql: true,
          storedProcedures: ['usp_ach_consent_log_create', 'usp_ach_debit_info_tmp_create'],
        },
      ],
    });

    const req = captured[0]!;
    const options = req.payload.options as Record<string, unknown>;
    const prompt = String(req.payload.prompt);
    assert.ok(Number(options.num_predict) >= 700, `num_predict debe ser >= 700, fue ${String(options.num_predict)}`);
    assert.ok(prompt.includes('route::mod_29465'));
    assert.ok(prompt.includes('usp_ach_consent_log_create'));
    assert.ok(prompt.includes('usesMssql=true'));
    assert.equal(prompt.includes('NEIGHBOR_RAW_BODY_MUST_NOT_APPEAR'), false);
    assert.equal(prompt.includes(hugeTs), false);
  });

  it('v2.1.0: prompts de reconstruccion inyectan hints de sql / NextRequest solo de forma condicional', async () => {
    const captured: OllamaTransportRequest[] = [];
    const client = new OllamaClient({
      transport: async (req) => {
        captured.push(req);
        return { response: 'export function clean(x: string) { return x.trim(); }', done_reason: 'stop' };
      },
    });

    // System prompts fijos ya no deben exigir imports incondicionalmente
    assert.equal(FIXED_SYSTEM_PROMPTS.fastReconstruct.includes('import sql from "mssql"'), false);
    assert.equal(FIXED_SYSTEM_PROMPTS.nightly.includes('import sql from "mssql"'), false);
    assert.equal(FIXED_SYSTEM_PROMPTS.fastReconstruct.includes('NextRequest'), false);
    assert.equal(FIXED_SYSTEM_PROMPTS.nightly.includes('NextRequest'), false);

    // 1. Chunk puro sin SQL ni HTTP -> sin hints de mssql ni NextRequest
    const plainFacts = sampleAstFacts({
      astHttpMethods: [],
      astSqlArtifacts: { usesMssql: false, storedProcedures: [], verbs: [], tables: [] },
    });
    await client.reconstructFastTypeScript({
      filePath: 'utils/str.js',
      chunkName: 'str::clean',
      layer: 'shared',
      code: 'export function clean(x) { return x.trim(); }',
      astFacts: plainFacts,
    });
    const plainPrompt = String(captured[0]!.payload.prompt);
    assert.equal(plainPrompt.includes('import sql from "mssql"'), false);
    assert.equal(plainPrompt.includes('NextRequest'), false);

    // 2. Chunk SQL puro sin HTTP -> hint sql SI, NextRequest NO
    const sqlOnlyFacts = sampleAstFacts({
      astHttpMethods: [],
      astSqlArtifacts: { usesMssql: true, storedProcedures: ['usp_flowrequest_create'], verbs: ['EXEC'], tables: [] },
    });
    await client.reconstructHeavyTypeScript({
      filePath: '.next/server/chunks/390.js',
      chunkName: '390::mod_41222',
      layer: 'shared',
      code: 'function f(id) { return sql.request().execute("usp_flowrequest_create"); }',
      astFacts: sqlOnlyFacts,
    });
    const sqlPrompt = String(captured[1]!.payload.prompt);
    assert.ok(sqlPrompt.includes('import sql from "mssql"'));
    assert.equal(sqlPrompt.includes('NextRequest'), false);

    // 3. Handler HTTP sin SQL -> hint NextRequest SI, sql NO
    const httpOnlyFacts = sampleAstFacts({
      astHttpMethods: ['POST'],
      astSqlArtifacts: { usesMssql: false, storedProcedures: [], verbs: [], tables: [] },
    });
    await client.reconstructFastTypeScript({
      filePath: '.next/server/app/api/ping/route.js',
      chunkName: 'route::entry::POST',
      layer: 'backend_nextjs',
      code: 'async function POST(req) { return Response.json({ ok: true }); }',
      astFacts: httpOnlyFacts,
    });
    const httpPrompt = String(captured[2]!.payload.prompt);
    assert.equal(httpPrompt.includes('import sql from "mssql"'), false);
    assert.ok(httpPrompt.includes('import type { NextRequest } from "next/server"'));
  });
});
