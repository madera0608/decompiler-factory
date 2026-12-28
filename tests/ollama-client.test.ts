// tests/ollama-client.test.ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  OllamaClient,
  type OllamaTransportRequest,
} from '../src/infrastructure/ollama/OllamaClient.ts';
import { ARCHITECT_DOCS_SCHEMA } from '../src/config/models.ts';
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
    assert.equal(options.num_gpu, 0);
    assert.equal(options.num_thread, 4);
    assert.equal(options.num_predict, 800);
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

    // Hechos AST verificados si deben inyectarse
    assert.ok(promptText.includes('usp_ProcessPayment'));
    assert.ok(promptText.includes('/api/payments'));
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
            response: '{"typescript":"export const a = 1;"',
            done_reason: 'length',
          };
        }
        return {
          response: JSON.stringify({
            typescript: 'export const amount: number = 1;',
            summary: 'Bloque reconstruido',
            preservedNotes: ['OK'],
          }),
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
});
