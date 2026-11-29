import { ErrorCode, ProjectConfigSchema, type RetrievedChunk } from '@qakb/core';
import { FakeReranker } from '@qakb/core/testing';
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_VOYAGE_RERANK_MODEL,
  createReranker,
  createTeiReranker,
  createVoyageReranker,
} from './rerankers.js';

interface Call {
  url: string;
  body: Record<string, unknown>;
  headers: Headers;
}

/** fetch falso: la respuesta se calcula a partir de la petición. Sin red. */
function fakeFetch(reply: (call: Call) => { status: number; body: unknown }) {
  const calls: Call[] = [];
  const fn = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const call = {
      url: String(input),
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      headers: new Headers(init?.headers),
    };
    calls.push(call);
    const r = reply(call);
    return Promise.resolve(
      new Response(JSON.stringify(r.body), {
        status: r.status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  };
  return { fn: fn as typeof fetch, calls };
}

const noWait = { sleep: () => Promise.resolve(), random: () => 0 };

function candidate(n: number, text: string): RetrievedChunk {
  return {
    chunk: {
      id: `p:bug:B-${n}#0@0000000${n}`,
      documentId: `p:bug:B-${n}`,
      projectId: 'p',
      sourceType: 'bug',
      index: 0,
      text,
      contentHash: 'a'.repeat(64),
      metadata: {},
    },
    score: 1 / n,
    rank: n,
    matchedBy: ['lexical'],
    scores: { fused: 1 / n },
  };
}

const candidates = [candidate(1, 'login'), candidate(2, 'doble clic'), candidate(3, 'límite')];

describe('createVoyageReranker', () => {
  it('envía query y documentos, y reordena por relevance_score', async () => {
    const f = fakeFetch(() => ({
      status: 200,
      body: {
        object: 'list',
        data: [
          { index: 1, relevance_score: 0.9 },
          { index: 2, relevance_score: 0.4 },
          { index: 0, relevance_score: 0.1 },
        ],
        usage: { total_tokens: 30 },
      },
    }));
    const reranker = createVoyageReranker({ apiKey: 'k', fetch: f.fn, ...noWait });
    const out = await reranker.rerank('doble clic', candidates, 2);
    expect(out.map((r) => [r.chunk.text, r.rank, r.scores.rerank])).toEqual([
      ['doble clic', 1, 0.9],
      ['límite', 2, 0.4],
    ]);
    expect(out[0]?.scores.fused).toBe(0.5);
    expect(f.calls[0]?.url).toBe('https://api.voyageai.com/v1/rerank');
    expect(f.calls[0]?.headers.get('authorization')).toBe('Bearer k');
    expect(f.calls[0]?.body).toEqual({
      query: 'doble clic',
      documents: ['login', 'doble clic', 'límite'],
      model: DEFAULT_VOYAGE_RERANK_MODEL,
      top_k: 2,
      truncation: true,
    });
    expect(await reranker.rerank('q', [], 5)).toEqual([]);
  });

  it('una respuesta con formato o índices inesperados es un error no reintentable', async () => {
    const bad = fakeFetch(() => ({ status: 200, body: { data: [{ index: 'x' }] } }));
    await expect(
      createVoyageReranker({ apiKey: 'k', fetch: bad.fn, ...noWait }).rerank('q', candidates, 3),
    ).rejects.toMatchObject({ code: ErrorCode.ExternalServiceFailed, retryable: false });
    const outOfRange = fakeFetch(() => ({
      status: 200,
      body: { data: [{ index: 7, relevance_score: 1 }] },
    }));
    await expect(
      createVoyageReranker({ apiKey: 'k', fetch: outOfRange.fn, ...noWait }).rerank(
        'q',
        candidates,
        3,
      ),
    ).rejects.toThrow(/fuera de rango/);
  });
});

describe('createTeiReranker', () => {
  it('envía lotes al /rerank de TEI y combina las puntuaciones', async () => {
    const f = fakeFetch((call) => {
      const texts = call.body['texts'] as string[];
      return {
        status: 200,
        body: texts.map((t, index) => ({ index, score: t === 'límite' ? 0.99 : t.length / 100 })),
      };
    });
    const reranker = createTeiReranker({
      baseUrl: 'http://tei:8080/',
      batchSize: 2,
      apiKey: 'k',
      fetch: f.fn,
      ...noWait,
    });
    const out = await reranker.rerank('límite diario', candidates, 3);
    expect(out.map((r) => r.chunk.text)).toEqual(['límite', 'doble clic', 'login']);
    expect(f.calls.map((c) => [c.url, (c.body['texts'] as string[]).length])).toEqual([
      ['http://tei:8080/rerank', 2],
      ['http://tei:8080/rerank', 1],
    ]);
    expect(f.calls[0]?.headers.get('authorization')).toBe('Bearer k');
  });

  it('rechaza índices fuera del lote', async () => {
    const f = fakeFetch(() => ({ status: 200, body: [{ index: 5, score: 1 }] }));
    await expect(
      createTeiReranker({ baseUrl: 'http://tei', fetch: f.fn, ...noWait }).rerank(
        'q',
        candidates,
        3,
      ),
    ).rejects.toThrow(/fuera de rango/);
  });
});

describe('createReranker', () => {
  const rerankConfig = (rerank: Record<string, unknown>) =>
    ProjectConfigSchema.parse({
      id: 'p',
      name: 'p',
      sources: [
        {
          id: 's',
          type: 'bug',
          classification: 'synthetic',
          connector: { kind: 'filesystem', path: 'x' },
        },
      ],
      embedder: { provider: 'fake' },
      retrieval: { rerank },
    }).retrieval.rerank;

  it('desactivado: undefined; fake: FakeReranker', () => {
    expect(createReranker(rerankConfig({}), {})).toBeUndefined();
    expect(createReranker(rerankConfig({ enabled: true, provider: 'fake' }), {})).toBeInstanceOf(
      FakeReranker,
    );
  });

  it('voyage exige su clave (nombrando la variable) y tei su URL', () => {
    expect(() => createReranker(rerankConfig({ enabled: true }), {})).toThrow(/VOYAGE_API_KEY/);
    expect(createReranker(rerankConfig({ enabled: true }), { VOYAGE_API_KEY: 'k' })).toBeDefined();
    expect(
      createReranker(
        rerankConfig({
          enabled: true,
          provider: 'tei',
          baseUrl: 'http://tei',
          apiKeyEnv: 'TEI_KEY',
        }),
        { TEI_KEY: 'x' },
      ),
    ).toBeDefined();
  });
});
