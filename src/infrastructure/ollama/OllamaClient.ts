// src/infrastructure/ollama/OllamaClient.ts
import type { DependencyGraph } from '../../domain/CodeModule.ts';
import http from 'node:http';
export class OllamaClient {
  private readonly baseUrl: string;
  private readonly numThread: number;
  private readonly fastModel: string;
  private readonly architectModel: string;
  private readonly embedModel: string;

  constructor() {
    this.baseUrl = process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434';
    this.numThread = Number(process.env.OLLAMA_NUM_THREAD || 4);
    this.fastModel = process.env.MODEL_FAST_JSON || 'qwen2.5-coder:1.5b';
    this.architectModel = process.env.MODEL_ARCHITECT || 'qwen2:7b';
    this.embedModel = process.env.MODEL_EMBED || 'nomic-embed-text';
  }

  /**
   * Genera embeddings de 768 dimensiones usando nomic-embed-text
   */
  async generateEmbedding(text: string): Promise<number[]> {
    const response = await fetch(`${this.baseUrl}/api/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: this.embedModel,
        prompt: text.slice(0, 2800), // Evitar desbordar ventana de contexto
      }),
    });

    if (!response.ok) {
      throw new Error(`Error en embeddings Ollama: ${response.statusText}`);
    }

    const data = (await response.json()) as { embedding: number[] };
    return data.embedding;
  }

  /**
   * Extrae el mapa de dependencias en JSON estricto usando qwen2.5-coder:1.5b (11.10 tok/s)
   */
  async extractDependenciesJson(codeChunk: string): Promise<DependencyGraph> {

    const safeChunk = codeChunk.slice(0, 3500);

    const prompt = `Analiza el siguiente fragmento de código JavaScript transpilado/desempaquetado y extrae sus dependencias.
Responde ÚNICAMENTE con un objeto JSON válido con esta estructura exacta, sin texto adicional ni bloques markdown:
{
  "imports": ["lista de módulos o rutas importadas"],
  "exports": ["lista de funciones, clases o variables exportadas"],
  "internalCalls": ["nombres de funciones internas invocadas"],
  "externalApisOrDb": ["llamadas a fetch, axios, sql, stripe, auth, etc."]
}

Código a analizar:
${safeChunk}`;

 /*   const response = await fetch(`${this.baseUrl}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: this.fastModel,
        prompt,
        format: 'json', // Fuerza salida JSON pura en Ollama
        stream: false,
        options: {
          num_thread: this.numThread,
          temperature: 0.1,
        },
      }),
    });

    if (!response.ok) {
      throw new Error(`Error en qwen2.5-coder: ${response.statusText}`);
    }

    const data = (await response.json()) as { response: string };*/

    const payload = JSON.stringify({
      model: this.fastModel, // tu modelo 1.5B
      prompt,
      format: 'json',
      stream: false,
      options: {
        num_thread: this.numThread,
        temperature: 0.1,
        num_ctx: 4096,
      },
    });

    const data = await this.postJsonRequest(`${this.baseUrl}/api/generate`, payload);
    try {
      return JSON.parse(data) as DependencyGraph;
    } catch {
      return { imports: [], exports: [], internalCalls: [], externalApisOrDb: [] };
    }
  }

  /**
   * Reconstruye TypeScript y genera Documentación Markdown usando qwen2:7b (1.87 tok/s)
   * Sin timeout corto para soportar generación lenta en CPU.
   */
  async reconstructAndDocument(
    codeChunk: string,
    ragContext: string,
    layer: string
  ): Promise<{ typescript: string; markdown: string }> {
    const prompt = `Actúa como un Arquitecto de Software Forense. Estás reconstruyendo código perdido de un proyecto Next.js (${layer}).
A partir del siguiente código JavaScript compilado/ofuscado y del contexto de módulos relacionados (RAG):
1. Reescribe el código COMPLETO en TypeScript limpio, moderno y bien tipado.
2. REGLAS ESTRICTAS DE FIDELIDAD:
   - NO resumas ni omitas ninguna línea de lógica, validación, sentencia SQL ni bloque try/catch.
   - Mantén intactos los nombres de columnas SQL, propiedades JSON, rutas, códigos de estado HTTP (400, 401, 404, 500) y el uso de NextResponse.
   - Renombra únicamente variables locales ofuscadas (a, b, e) por nombres descriptivos.
3. Redacta documentación técnica en Markdown explicando: propósito del módulo, reglas de negocio detectadas, entradas/salidas y puntos seguros para modificar.

Separa estrictamente ambas respuestas usando exactamente estas etiquetas:
===TYPESCRIPT_START===
(aquí el código TypeScript completo)
===TYPESCRIPT_END===

===MARKDOWN_START===
(aquí la documentación Markdown)
===MARKDOWN_END===

Contexto de módulos relacionados (RAG):
${ragContext}

Código fuente compilado a reconstruir:
${codeChunk}`;

    const payload = JSON.stringify({
      model: this.architectModel,
      prompt,
      stream: true,
      options: {
        num_thread: this.numThread,
        temperature: 0.2,
        num_ctx: 3072,     // Acelera la evaluación inicial del prompt en CPU
        num_predict: 3500, // Suficiente para código largo + documentación
      },
    });

    const fullResponse = await this.postStreamRequest(`${this.baseUrl}/api/generate`, payload);
    return this.parseArchitectOutput(fullResponse);
  }

  private postStreamRequest(endpointUrl: string, bodyPayload: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const url = new URL(endpointUrl);
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port || 11434,
          path: url.pathname,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(bodyPayload),
          },
          timeout: 30 * 60 * 1000, // 30 minutos sin límite de 5 min de undici
        },
        (res) => {
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(`Error en qwen2:7b: HTTP ${res.statusCode}`));
            res.resume();
            return;
          }

          let fullResponse = '';
          let buffer = '';
          let tokenCount = 0;

          res.on('data', (chunk: Buffer) => {
            buffer += chunk.toString('utf-8');
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';

            for (const line of lines) {
              if (!line.trim()) continue;
              try {
                const parsed = JSON.parse(line) as { response?: string };
                if (parsed.response) {
                  fullResponse += parsed.response;
                  tokenCount++;
                  if (tokenCount % 50 === 0) {
                    process.stdout.write('.');
                  }
                }
              } catch {
                // Ignorar líneas incompletas
              }
            }
          });

          res.on('end', () => {
            console.log(`\n[Ollama] Generación finalizada (${tokenCount} tokens).`);
            resolve(fullResponse);
          });

          res.on('error', reject);
        }
      );

      req.on('timeout', () => {
        req.destroy(new Error('Timeout de 30 minutos excedido esperando a Ollama'));
      });

      req.on('error', reject);
      req.write(bodyPayload);
      req.end();
    });
  }

  /**
     * Paso 1: Reconstruye ÚNICAMENTE el código fuente en TypeScript limpio
     */
  async reconstructCode(
    codeChunk: string,
    ragContext: string,
    layer: string
  ): Promise<string> {
    const prompt = `Contexto de módulos relacionados (RAG):
${ragContext}

Código JavaScript compilado (${layer}):
${codeChunk}

---
TAREA ÚNICA:
Reescribe el código JavaScript anterior a TypeScript limpio, moderno y bien tipado para Next.js.
REGLAS ESTRICTAS:
- Devuelve ÚNICAMENTE código TypeScript válido. No escribas explicaciones, saludos ni resumen en texto plano.
- NO omitas ni resumas ninguna validación, consulta SQL, llamada a pasarelas (Stripe, Plaid, Square) ni bloques try/catch.
- Mantén intactos los nombres de columnas SQL, propiedades JSON, rutas y códigos de estado HTTP (400, 401, 404, 500).
- Renombra únicamente variables locales minificadas (a, b, e) por nombres descriptivos.`;

    const payload = JSON.stringify({
      model: this.architectModel,
      prompt,
      stream: true,
      options: {
        num_thread: this.numThread,
        temperature: 0.1,
        num_ctx: 4096,
        num_predict: 2500,
      },
    });

    const rawOutput = await this.postStreamRequest(`${this.baseUrl}/api/generate`, payload);
    return this.extractCleanCode(rawOutput);
  }

  /**
   * Paso 2: Genera la documentación en español leyendo el TypeScript ya reconstruido
   */
  async generateDocumentation(
    reconstructedTs: string,
    ragContext: string,
    layer: string
  ): Promise<string> {
    const prompt = `Contexto de módulos relacionados (RAG):
${ragContext}

Código TypeScript reconstruido (${layer}):
${reconstructedTs.slice(0, 4500)}

---
TAREA ÚNICA:
Redacta documentación técnica clara en español y en formato Markdown sobre el código TypeScript anterior.
Incluye exactamente estas secciones:
### Propósito del Módulo
### Reglas de Negocio Detectadas
### Entradas y Salidas (Parámetros, SQL y Respuestas HTTP)
### Puntos Seguros para Modificar`;

    const payload = JSON.stringify({
      model: this.architectModel,
      prompt,
      stream: true,
      options: {
        num_thread: this.numThread,
        temperature: 0.2,
        num_ctx: 4096,
        num_predict: 1200,
      },
    });

    const rawDoc = await this.postStreamRequest(`${this.baseUrl}/api/generate`, payload);
    return rawDoc.trim();
  }

  private extractCleanCode(raw: string): string {
    // Si el modelo envolvió el código en bloques markdown ```ts ... ```, extraer su interior
    const codeBlockMatch = raw.match(/```(?:typescript|ts|tsx|javascript|js)?\s*\n([\s\S]*?)```/);
    if (codeBlockMatch?.[1]) {
      return codeBlockMatch[1].trim();
    }
    return raw
      .replace(/^```(typescript|ts|tsx)?\n/gm, '')
      .replace(/```$/gm, '')
      .trim();
  }

  private parseArchitectOutput(raw: string): { typescript: string; markdown: string } {
    const tsMatch = raw.match(/===TYPESCRIPT_START===([\s\S]*?)===TYPESCRIPT_END===/);
    const mdMatch = raw.match(/===MARKDOWN_START===([\s\S]*?)===MARKDOWN_END===/);

    if (tsMatch?.[1]) {
      const cleanTs = tsMatch[1]
        .replace(/^```(typescript|ts|tsx)?\n/gm, '')
        .replace(/```$/gm, '')
        .trim();
      const cleanMd = (mdMatch?.[1] ?? 'Documentación no generada en formato estándar.').trim();
      return { typescript: cleanTs, markdown: cleanMd };
    }

    // Respaldo si el modelo respondió con bloques markdown estándar ```ts ... ``` sin etiquetas
    const codeBlockMatch = raw.match(/```(?:typescript|ts|tsx)?\n([\s\S]*?)```/);
    if (codeBlockMatch?.[1]) {
      const cleanTs = codeBlockMatch[1].trim();
      const remainingText = raw.replace(codeBlockMatch[0], '').trim();
      return {
        typescript: cleanTs,
        markdown: remainingText || 'Documentación extraída sin etiquetas estándar.',
      };
    }

    return {
      typescript: raw.trim(),
      markdown: 'Documentación no generada en formato estándar.',
    };
  }

  private postJsonRequest(endpointUrl: string, bodyPayload: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const url = new URL(endpointUrl);
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port || 11434,
          path: url.pathname,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(bodyPayload),
          },
          timeout: 30 * 60 * 1000, // 30 minutos
        },
        (res) => {
          let data = '';
          res.on('data', (chunk: Buffer) => {
            data += chunk.toString('utf-8');
          });
          res.on('end', () => {
            if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
              reject(new Error(`Error HTTP ${res.statusCode} en Ollama: ${data}`));
              return;
            }
            try {
              const parsed = JSON.parse(data) as { response?: string };
              resolve(parsed.response ?? '');
            } catch (err) {
              reject(err);
            }
          });
          res.on('error', reject);
        }
      );

      req.on('timeout', () => {
        req.destroy(new Error('Timeout de 30 minutos excedido en Ollama'));
      });
      req.on('error', reject);
      req.write(bodyPayload);
      req.end();
    });
  }

}
