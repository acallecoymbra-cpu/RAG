import { ConfigError, ExternalServiceError, ProjectConfigSchema } from '@qakb/core';
import { FakeEmbedder } from '@qakb/core/testing';
import { describe, expect, it } from 'vitest';

import { makeBatches } from './batching.js';
import { createOpenAiCompatibleEmbedder, createVoyageEmbedder } from './embedders.js';
import { createEmbedder } from './factory.js';
import { backoffMs, createJsonClient, createLimiter, createRateLimiter } from './http.js';

interface Call {
  url: string;
  body: Record<string, unknown>;
  headers: Headers;
}

type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | Error;

/** fetch falso: responde en orden y registra las peticiones. Sin red. */
function fakeFetch(replies: Reply[] | ((call: Call, n: number) => Reply)) {
  const calls: Call[] = [];
  const fn = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const call: Call = {
      url: String(input),
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      headers: new Headers(init?.headers),
    };
    calls.push(call);
    const reply =
      typeof replies === 'function'
        ? replies(call, calls.length)
        : replies[Math.min(calls.length - 1, replies.length - 1)];
    if (!reply) return Promise.reject(new Error('sin respuesta'));
    if (reply instanceof Error) return Promise.reject(reply);
    return Promise.resolve(
      new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
        status: reply.status,
        headers: { 'content-type': 'application/json', ...reply.headers },
      }),
    );
  };
  return { fn: fn as typeof fetch, calls };
}

/** Respuesta /embeddings con vectores de la dimensión pedida, en orden inverso (para probar `index`). */
function embeddingsReply(call: Call, dims: number): Reply {
  const input = call.body['input'] as string[];
  const data = input.map((text, index) => ({
    object: 'embedding',
    index,
    embedding: Array.from({ length: dims }, (_, d) => (text.length + d) / 100),
  }));
  return {
    status: 200,
    body: {
      object: 'list',
      data: data.reverse(),
      model: 'm',
      usage: { total_tokens: input.length * 7 },
    },
  };
}

const noWait = { sleep: () => Promise.resolve(), random: () => 0 };

describe('http: reintentos, backoff, ritmo y concurrencia', () => {
  it('backoff exponencial con jitter y retry-after', () => {
    expect(backoffMs(0, null, () => 0)).toBe(500);
    expect(backoffMs(3, null, () => 0)).toBe(4000);
    expect(backoffMs(10, null, () => 0)).toBe(8000);
    expect(backoffMs(0, null, () => 1)).toBe(375);
    expect(backoffMs(0, '2', () => 0)).toBe(2000);
    expect(backoffMs(0, new Date(Date.now() - 1000).toUTCString(), () => 0)).toBe(0);
  });

  it('reintenta 429 y 5xx respetando retry-after y luego tiene éxito', async () => {
    const waits: number[] = [];
    const f = fakeFetch([
      { status: 429, body: {}, headers: { 'retry-after': '1' } },
      { status: 503, body: {}, headers: { 'retry-after-ms': '5' } },
      { status: 500, body: {} },
      { status: 200, body: { ok: true } },
    ]);
    const client = createJsonClient(
      'p',
      'https://x/v1/',
      {},
      { fetch: f.fn, sleep: (ms) => (waits.push(ms), Promise.resolve()), random: () => 0 },
    );
    expect(await client.post('/embeddings', { a: 1 })).toEqual({ ok: true });
    expect(f.calls).toHaveLength(4);
    expect(f.calls[0]?.url).toBe('https://x/v1/embeddings');
    expect(waits).toEqual([1000, 5, 2000]);
  });

  it('no reintenta errores no reintentables y no incluye el cuerpo en el error', async () => {
    const f = fakeFetch([{ status: 400, body: { error: 'texto secreto' } }]);
    const client = createJsonClient('voyage', 'https://x', {}, { fetch: f.fn, ...noWait });
    const error = await client
      .post('/embeddings', { input: ['texto secreto'] })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ExternalServiceError);
    expect(error).toMatchObject({
      provider: 'voyage',
      status: 400,
      retryable: false,
      message: 'voyage: error HTTP 400',
    });
    expect(f.calls).toHaveLength(1);
  });

  it('agota los reintentos ante errores de red y de servidor', async () => {
    const network = fakeFetch([new TypeError('fetch failed')]);
    await expect(
      createJsonClient('p', 'https://x', {}, { fetch: network.fn, maxRetries: 2, ...noWait }).post(
        '/e',
        {},
      ),
    ).rejects.toMatchObject({ retryable: true, message: 'p: error de conexión' });
    expect(network.calls).toHaveLength(3);
    const server = fakeFetch([{ status: 502, body: {} }]);
    await expect(
      createJsonClient('p', 'https://x', {}, { fetch: server.fn, maxRetries: 1, ...noWait }).post(
        '/e',
        {},
      ),
    ).rejects.toMatchObject({ status: 502, retryable: true });
  });

  it('timeout por intento', async () => {
    const slow = ((_: unknown, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    await expect(
      createJsonClient(
        'p',
        'https://x',
        {},
        { fetch: slow, timeoutMs: 20, maxRetries: 0, ...noWait },
      ).post('/e', {}),
    ).rejects.toMatchObject({ message: 'p: timeout', retryable: true });
  });

  it('una respuesta 200 que no es JSON es un error no reintentable', async () => {
    const f = (() =>
      Promise.resolve(new Response('<html>', { status: 200 }))) as unknown as typeof fetch;
    await expect(
      createJsonClient('p', 'https://x', {}, { fetch: f, ...noWait }).post('/e', {}),
    ).rejects.toMatchObject({
      retryable: false,
      message: 'p: respuesta que no es JSON',
    });
  });

  it('la cancelación no se reintenta', async () => {
    const controller = new AbortController();
    controller.abort();
    const f = fakeFetch([{ status: 200, body: {} }]);
    await expect(
      createJsonClient('p', 'https://x', {}, { fetch: f.fn, ...noWait }).post(
        '/e',
        {},
        controller.signal,
      ),
    ).rejects.toThrow();
    expect(f.calls).toHaveLength(0);
  });

  it('el limitador de ritmo espaciará las peticiones', async () => {
    const waits: number[] = [];
    const pace = createRateLimiter(600, (ms) => (waits.push(ms), Promise.resolve()));
    await pace();
    await pace();
    await pace();
    expect(waits.length).toBe(2);
    for (const w of waits) expect(w).toBeGreaterThan(0);
    await createRateLimiter(undefined, () => Promise.reject(new Error('no debe esperar')))();
  });

  it('el limitador de concurrencia nunca supera el máximo', async () => {
    const limit = createLimiter(2);
    let active = 0;
    let max = 0;
    await Promise.all(
      Array.from({ length: 6 }, () =>
        limit(async () => {
          active++;
          max = Math.max(max, active);
          await new Promise((r) => setTimeout(r, 5));
          active--;
        }),
      ),
    );
    expect(max).toBe(2);
  });
});

describe('makeBatches', () => {
  it('respeta el máximo de textos y de tokens estimados', () => {
    expect(makeBatches(['a', 'b', 'c', 'd', 'e'], { maxTexts: 2, maxTokens: 100 })).toEqual([
      [0, 1],
      [2, 3],
      [4],
    ]);
    expect(
      makeBatches(['x'.repeat(30), 'y'.repeat(30), 'z'], { maxTexts: 10, maxTokens: 15 }),
    ).toEqual([[0], [1, 2]]);
    expect(makeBatches([], { maxTexts: 1, maxTokens: 1 })).toEqual([]);
  });
});

describe('VoyageEmbedder', () => {
  it('envía input_type, output_dimension y float; reordena por index y acumula uso', async () => {
    const f = fakeFetch((call) => embeddingsReply(call, 256));
    const embedder = createVoyageEmbedder({
      apiKey: 'pa-test',
      model: 'voyage-4',
      dimensions: 256,
      fetch: f.fn,
      ...noWait,
    });
    const vectors = await embedder.embed(['uno', 'dos dos'], 'query');
    expect(embedder.modelId).toBe('voyage:voyage-4@256');
    expect(vectors.map((v) => v[0])).toEqual([0.03, 0.07]);
    expect(f.calls[0]?.url).toBe('https://api.voyageai.com/v1/embeddings');
    expect(f.calls[0]?.headers.get('authorization')).toBe('Bearer pa-test');
    expect(f.calls[0]?.body).toEqual({
      input: ['uno', 'dos dos'],
      model: 'voyage-4',
      input_type: 'query',
      output_dimension: 256,
      output_dtype: 'float',
    });
    expect(embedder.usage).toEqual({ requests: 1, totalTokens: 14 });
    expect(await embedder.embed([], 'document')).toEqual([]);
  });

  it('ante un 429 respeta Retry-After (segundos y fecha HTTP) antes de reintentar', async () => {
    const waits: number[] = [];
    let n = 0;
    const f = fakeFetch((call) => {
      n++;
      if (n === 1)
        return { status: 429, body: { detail: 'rate limit' }, headers: { 'retry-after': '3' } };
      if (n === 2) {
        return {
          status: 429,
          body: {},
          headers: { 'retry-after': new Date(Date.now() + 60_000).toUTCString() },
        };
      }
      return embeddingsReply(call, 8);
    });
    const embedder = createVoyageEmbedder({
      apiKey: 'k',
      model: 'voyage-4',
      dimensions: 8,
      fetch: f.fn,
      sleep: (ms) => (waits.push(ms), Promise.resolve()),
      random: () => 0,
    });
    expect(await embedder.embed(['a'], 'document')).toHaveLength(1);
    expect(f.calls).toHaveLength(3);
    expect(waits[0]).toBe(3000);
    // Fecha HTTP a ~60 s: se respeta (con el tope de 60 s), sin usar el backoff de 500 ms.
    expect(waits[1]).toBeGreaterThan(55_000);
    expect(waits[1]).toBeLessThanOrEqual(60_000);
  });

  it('divide en lotes de como mucho 1.000 textos', async () => {
    const f = fakeFetch((call) => embeddingsReply(call, 8));
    const embedder = createVoyageEmbedder({
      apiKey: 'k',
      model: 'voyage-4-lite',
      dimensions: 8,
      fetch: f.fn,
      ...noWait,
    });
    const texts = Array.from({ length: 2500 }, (_, i) => `t${i}`);
    const vectors = await embedder.embed(texts, 'document');
    expect(vectors).toHaveLength(2500);
    expect(f.calls.map((c) => (c.body['input'] as string[]).length)).toEqual([1000, 1000, 500]);
    expect(vectors[2499]?.[0]).toBeCloseTo('t2499'.length / 100);
  });

  it('rechaza dimensiones distintas y respuestas incompletas', async () => {
    const wrong = fakeFetch((call) => embeddingsReply(call, 4));
    await expect(
      createVoyageEmbedder({
        apiKey: 'k',
        model: 'voyage-4',
        dimensions: 8,
        fetch: wrong.fn,
        ...noWait,
      }).embed(['a'], 'document'),
    ).rejects.toMatchObject({ code: 'DIMENSION_MISMATCH' });
    const short = fakeFetch([{ status: 200, body: { data: [] } }]);
    await expect(
      createVoyageEmbedder({
        apiKey: 'k',
        model: 'voyage-4',
        dimensions: 8,
        fetch: short.fn,
        ...noWait,
      }).embed(['a'], 'document'),
    ).rejects.toMatchObject({ code: 'EXTERNAL_SERVICE_FAILED', retryable: false });
    const badIndex = fakeFetch([
      { status: 200, body: { data: [{ index: 5, embedding: [1, 2] }] } },
    ]);
    await expect(
      createVoyageEmbedder({
        apiKey: 'k',
        model: 'voyage-4',
        dimensions: 2,
        fetch: badIndex.fn,
        ...noWait,
      }).embed(['a'], 'document'),
    ).rejects.toMatchObject({ message: 'voyage: índice de respuesta inválido' });
  });
});

describe('embedders compatibles con OpenAI', () => {
  it('OpenAI envía dimensions solo si el modelo lo admite', async () => {
    const f = fakeFetch((call) => embeddingsReply(call, 16));
    const e = createOpenAiCompatibleEmbedder({
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk',
      model: 'text-embedding-3-small',
      dimensions: 16,
      maxTexts: 2048,
      sendDimensions: true,
      fetch: f.fn,
      ...noWait,
    });
    await e.embed(['hola'], 'document');
    expect(f.calls[0]?.body).toEqual({
      input: ['hola'],
      model: 'text-embedding-3-small',
      encoding_format: 'float',
      dimensions: 16,
    });
    expect(f.calls[0]?.headers.get('authorization')).toBe('Bearer sk');
    expect(e.modelId).toBe('openai:text-embedding-3-small@16');
  });

  it('local: sin clave, sin dimensions y en lotes pequeños', async () => {
    const f = fakeFetch((call) => embeddingsReply(call, 4));
    const e = createOpenAiCompatibleEmbedder({
      provider: 'local',
      baseUrl: 'http://tei:8080/v1',
      model: 'bge-m3',
      dimensions: 4,
      maxTexts: 2,
      sendDimensions: false,
      fetch: f.fn,
      ...noWait,
    });
    await e.embed(['a', 'b', 'c'], 'query');
    expect(f.calls.map((c) => c.url)).toEqual([
      'http://tei:8080/v1/embeddings',
      'http://tei:8080/v1/embeddings',
    ]);
    expect(f.calls[0]?.body).toEqual({
      input: ['a', 'b'],
      model: 'bge-m3',
      encoding_format: 'float',
    });
    expect(f.calls[0]?.headers.get('authorization')).toBeNull();
  });
});

describe('createEmbedder', () => {
  const base = {
    id: 'p',
    name: 'P',
    sources: [
      {
        id: 's',
        type: 'bug',
        classification: 'synthetic',
        connector: { kind: 'filesystem', path: 'c' },
      },
    ],
  };
  const embedderOf = (embedder: unknown) =>
    ProjectConfigSchema.parse({ ...base, embedder }).embedder;

  it('exige la clave y nombra la variable sin valores', () => {
    expect(() => createEmbedder(embedderOf({ provider: 'voyage' }), {})).toThrowError(ConfigError);
    expect(() => createEmbedder(embedderOf({ provider: 'voyage' }), {})).toThrowError(
      /VOYAGE_API_KEY: es obligatoria/,
    );
    expect(() =>
      createEmbedder(
        embedderOf({ provider: 'openai', model: 'text-embedding-3-small', dimensions: 512 }),
        {},
      ),
    ).toThrowError(/OPENAI_API_KEY/);
  });

  it('construye cada proveedor con su configuración', async () => {
    const f = fakeFetch((call) => embeddingsReply(call, 768));
    const voyage = createEmbedder(
      embedderOf({ provider: 'voyage', concurrency: 1, requestsPerMinute: 6000 }),
      { VOYAGE_API_KEY: 'k' },
      { fetch: f.fn, ...noWait },
    );
    expect(voyage.modelId).toBe('voyage:voyage-4@1024');
    const openai = createEmbedder(
      embedderOf({ provider: 'openai', model: 'text-embedding-ada-002', dimensions: 1536 }),
      { OPENAI_API_KEY: 'k' },
    );
    expect(openai.modelId).toBe('openai:text-embedding-ada-002@1536');
    const local = createEmbedder(
      embedderOf({
        provider: 'local',
        baseUrl: 'http://ollama:11434/',
        model: 'nomic',
        dimensions: 768,
        apiKeyEnv: 'LOCAL_KEY',
        batchSize: 8,
      }),
      { LOCAL_KEY: 'x' },
      { fetch: f.fn, ...noWait },
    );
    await local.embed(['a'], 'document');
    expect(f.calls.at(-1)?.url).toBe('http://ollama:11434/v1/embeddings');
    expect(f.calls.at(-1)?.headers.get('authorization')).toBe('Bearer x');
    expect(createEmbedder(embedderOf({ provider: 'fake', dimensions: 32 }), {})).toBeInstanceOf(
      FakeEmbedder,
    );
  });
});

describe('embedderModelId', () => {
  it('coincide con el modelId del embedder creado, sin necesitar claves', async () => {
    const { embedderModelId } = await import('./factory.js');
    const base = {
      id: 'p',
      name: 'P',
      sources: [
        {
          id: 's',
          type: 'bug',
          classification: 'synthetic',
          connector: { kind: 'filesystem', path: 'c' },
        },
      ],
    };
    const env = { VOYAGE_API_KEY: 'k', OPENAI_API_KEY: 'k' };
    for (const embedder of [
      { provider: 'voyage' },
      { provider: 'openai', model: 'text-embedding-3-small', dimensions: 512 },
      { provider: 'local', baseUrl: 'http://x', model: 'bge', dimensions: 768 },
      { provider: 'fake', dimensions: 64 },
    ]) {
      const config = ProjectConfigSchema.parse({ ...base, embedder }).embedder;
      expect(embedderModelId(config)).toBe(createEmbedder(config, env).modelId);
    }
  });
});
