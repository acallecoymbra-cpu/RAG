import { describe, expect, it } from 'vitest';

import { ErrorCode } from '../errors.js';
import { estimateTokens, textForIndexing } from './tokens.js';
import {
  chunkId,
  contentHash,
  documentHash,
  documentId,
  parseDocumentId,
  sha256Hex,
} from './ids.js';
import {
  ChunkSchema,
  QuerySchema,
  RetrievedChunkSchema,
  SourceDocumentSchema,
  type Chunk,
} from './types.js';

const HASH = sha256Hex('hola');

describe('IDs deterministas', () => {
  it('sha256Hex y contentHash son estables', () => {
    expect(HASH).toBe('b221d9dbb083a7f33428d7c2a3c3198ae925614d70210e28716ccaa7cd4ddb79');
    expect(contentHash('hola')).toBe(HASH);
  });

  it('documentId sigue el formato <projectId>:<sourceType>:<externalId>', () => {
    expect(documentId('demo-bank', 'bug', 'BUG-12')).toBe('demo-bank:bug:BUG-12');
    expect(documentId('demo-bank', 'test_code', 'e2e/a:b.spec.ts')).toBe(
      'demo-bank:test_code:e2e/a:b.spec.ts',
    );
  });

  it.each([
    ['Demo', 'bug', 'x'],
    ['demo', 'epic', 'x'],
    ['demo', 'bug', '  '],
  ])('documentId rechaza argumentos inválidos (%s, %s, %j)', (p, t, e) => {
    expect(() => documentId(p, t as never, e)).toThrowError(
      expect.objectContaining({ code: ErrorCode.InvalidArgument }),
    );
  });

  it('parseDocumentId es el inverso de documentId', () => {
    const id = documentId('demo-bank', 'test_code', 'e2e/a:b.spec.ts');
    expect(parseDocumentId(id)).toEqual({
      projectId: 'demo-bank',
      sourceType: 'test_code',
      externalId: 'e2e/a:b.spec.ts',
    });
    expect(() => parseDocumentId('demo-bank:bug')).toThrowError(/mal formado/);
    expect(() => parseDocumentId('demo-bank:epic:x')).toThrowError(/mal formado/);
  });

  it('chunkId sigue el formato <documentId>#<index>@<hash8>', () => {
    expect(chunkId('demo-bank:bug:BUG-12', 3, HASH)).toBe('demo-bank:bug:BUG-12#3@b221d9db');
    expect(() => chunkId('d', -1, HASH)).toThrowError(/índice/);
    expect(() => chunkId('d', 1.5, HASH)).toThrowError(/índice/);
    expect(() => chunkId('d', 0, 'xyz')).toThrowError(/hash/);
  });
});

describe('esquemas de dominio', () => {
  const doc = {
    id: 'demo-bank:bug:BUG-12',
    projectId: 'demo-bank',
    sourceType: 'bug',
    externalId: 'BUG-12',
    classification: 'synthetic',
    title: 'Transferencia duplicada',
    text: 'Al pulsar dos veces…',
    contentHash: HASH,
  };

  it('SourceDocument aplica valores por defecto y rechaza campos desconocidos', () => {
    expect(SourceDocumentSchema.parse(doc).metadata).toEqual({});
    expect(SourceDocumentSchema.safeParse({ ...doc, extra: 1 }).success).toBe(false);
    const withoutClassification: Record<string, unknown> = { ...doc };
    delete withoutClassification['classification'];
    expect(SourceDocumentSchema.safeParse(withoutClassification).success).toBe(false);
    expect(SourceDocumentSchema.safeParse({ ...doc, classification: 'mixed' }).success).toBe(false);
    expect(SourceDocumentSchema.safeParse({ ...doc, contentHash: 'abc' }).success).toBe(false);
    expect(
      SourceDocumentSchema.safeParse({ ...doc, updatedAt: '2026-11-27T10:00:00+01:00' }).success,
    ).toBe(true);
  });

  const chunk: Chunk = ChunkSchema.parse({
    id: chunkId(doc.id, 0, HASH),
    documentId: doc.id,
    projectId: 'demo-bank',
    sourceType: 'bug',
    index: 0,
    text: 'Al pulsar dos veces…',
    contentHash: HASH,
  });

  it('RetrievedChunk exige rank positivo y al menos un origen', () => {
    const base = { chunk, score: 0.9, rank: 1, matchedBy: ['vector'] };
    expect(RetrievedChunkSchema.parse(base).scores).toEqual({});
    expect(RetrievedChunkSchema.safeParse({ ...base, rank: 0 }).success).toBe(false);
    expect(RetrievedChunkSchema.safeParse({ ...base, matchedBy: [] }).success).toBe(false);
  });

  it('Query valida el texto y aplica topK por defecto', () => {
    expect(QuerySchema.parse({ projectId: 'demo-bank', text: 'login' }).topK).toBe(10);
    expect(QuerySchema.safeParse({ projectId: 'demo-bank', text: '   ' }).success).toBe(false);
    expect(
      QuerySchema.safeParse({ projectId: 'demo-bank', text: 'x', budget: { epic: 1 } }).success,
    ).toBe(false);
  });
});

describe('documentHash (ADR 0005)', () => {
  it('incluye la versión de las reglas en la entrada', () => {
    const a = documentHash('norm-v1|pii-v1:aaaa', 'texto');
    expect(a).toBe(sha256Hex('norm-v1|pii-v1:aaaa\0texto'));
    expect(documentHash('norm-v1|pii-v1:bbbb', 'texto')).not.toBe(a);
    expect(documentHash('norm-v1|pii-v1:aaaa', 'texto')).toBe(a);
  });

  it('rechaza una versión vacía o con caracteres nulos', () => {
    expect(() => documentHash(' ', 'x')).toThrowError(/rulesVersion/);
    expect(() => documentHash('a\0b', 'x')).toThrowError(/rulesVersion/);
  });
});

describe('tokens y texto para indexar', () => {
  it('estimateTokens y textForIndexing', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abcd')).toBe(2);
    expect(textForIndexing({ text: 'T' })).toBe('T');
    expect(textForIndexing({ text: 'T', context: 'C' })).toBe(
      'C' + String.fromCharCode(10, 10) + 'T',
    );
  });
});
