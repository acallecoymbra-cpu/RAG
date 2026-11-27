import { join } from 'node:path';

import { loadProjectConfig, type SourceDocument } from '@qakb/core';
import { makeDocument } from '@qakb/core/testing';
import { ingestProject } from '@qakb/ingest';
import { beforeAll, describe, expect, it } from 'vitest';

import { chunkDocuments } from './chunk-documents.js';
import { DEFAULT_CHUNKING, StructuralChunker, textForIndexing } from './chunker.js';
import { packBlocks, splitSections } from './split.js';
import { clampToTokens, estimateTokens, tokenBudget } from './tokens.js';

const projectsDir = join(import.meta.dirname, '..', '..', '..', 'projects');
let corpus: SourceDocument[] = [];
const doc = (externalId: string) => {
  const found = corpus.find((d) => d.externalId === externalId);
  if (!found) throw new Error(`no está en el corpus: ${externalId}`);
  return found;
};

beforeAll(async () => {
  const project = loadProjectConfig({ projectId: 'demo-bank', projectsDir, profile: 'dev' });
  corpus = [...(await ingestProject(project)).documents];
});

describe('tokens (estimación conservadora)', () => {
  it('1 token cada 3 caracteres, redondeando hacia arriba, por puntos de código', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abcd')).toBe(2);
    expect(estimateTokens('ñññ')).toBe(1);
    expect(tokenBudget(512)).toBe(460);
    expect(tokenBudget(1)).toBe(1);
  });

  it('clampToTokens recorta en un espacio y marca con «…»', () => {
    expect(clampToTokens('corto', 10)).toBe('corto');
    const clamped = clampToTokens('una frase bastante larga que no cabe en el límite', 5);
    expect(clamped.endsWith('…')).toBe(true);
    expect(estimateTokens(clamped)).toBeLessThanOrEqual(5);
  });
});

describe('split', () => {
  it('divide por encabezados ignorando # dentro de bloques de código', () => {
    const sections = splitSections(
      'Intro\n# A\ntexto\n```\n# no es encabezado\n```\n## A.1\nmás\n# B\nfin',
    );
    expect(sections.map((s) => s.headings)).toEqual([[], ['A'], ['A', 'A.1'], ['B']]);
    expect(sections[1]?.text).toContain('# no es encabezado');
  });

  it('empaqueta bloques bajo el presupuesto con solape marcado', () => {
    const blocks = Array.from({ length: 6 }, (_, i) =>
      `Párrafo ${i} ${'palabra '.repeat(10)}`.trim(),
    );
    const pieces = packBlocks(blocks, 60, 10);
    expect(pieces.length).toBeGreaterThan(1);
    for (const p of pieces) expect(estimateTokens(p)).toBeLessThanOrEqual(60);
    expect(pieces[1]?.startsWith('…')).toBe(true);
    expect(packBlocks(blocks, 60, 0)[1]?.startsWith('…')).toBe(false);
  });

  it('corta líneas y palabras enormes que no caben', () => {
    const pieces = packBlocks(['x'.repeat(1000)], 50, 0);
    expect(pieces.length).toBeGreaterThan(5);
    for (const p of pieces) expect(estimateTokens(p)).toBeLessThanOrEqual(50);
  });
});

describe('estrategias por tipo con documentos del corpus', () => {
  const chunker = new StructuralChunker();

  it('user_story: la story completa cuando cabe', () => {
    const chunks = chunker.chunk(doc('US-8'));
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.text).toContain('Criterios de aceptación');
    expect(chunks[0]?.text).toContain('RN-002');
  });

  it('user_story: un chunk por criterio si no cabe, repitiendo título y descripción', () => {
    const small = new StructuralChunker({ user_story: { ...DEFAULT_CHUNKING, maxTokens: 80 } });
    const chunks = small.chunk(doc('US-8'));
    expect(chunks).toHaveLength(4);
    chunks.forEach((c, i) => {
      expect(c.text.startsWith('# Transferencia a terceros')).toBe(true);
      expect(c.text).toContain(`Criterio de aceptación ${i + 1}/4:`);
      expect(c.metadata['criterion']).toBe(i + 1);
      expect(c.tokenCount).toBeLessThanOrEqual(tokenBudget(80));
    });
  });

  it('user_story sin criterios reconocibles: por secciones', () => {
    const story = makeDocument({
      text: `# Sin criterios\n\n${'Como cliente quiero algo largo. '.repeat(30)}\n\n## Notas\n\n${'Detalle. '.repeat(30)}`,
    });
    const chunks = new StructuralChunker({
      user_story: { ...DEFAULT_CHUNKING, maxTokens: 120 },
    }).chunk(story);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.tokenCount).toBeLessThanOrEqual(120);
    expect(chunks.some((c) => c.metadata['criterion'] !== undefined)).toBe(false);
  });

  it('test_case: un chunk por caso con precondiciones, pasos y resultado (TC-45)', () => {
    const [chunk, ...rest] = chunker.chunk(doc('TC-45'));
    expect(rest).toEqual([]);
    for (const part of ['Precondiciones', 'Pasos', 'Resultado esperado', '850,00 €']) {
      expect(chunk?.text).toContain(part);
    }
  });

  it('bug: un chunk por bug si cabe; si no, por secciones con el título (BUG-231)', () => {
    expect(chunker.chunk(doc('BUG-213'))).toHaveLength(1);
    const chunks = chunker.chunk(doc('BUG-231'));
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.text.split('\n', 1)[0]).toBe(`# ${doc('BUG-231').title}`);
      expect(c.tokenCount).toBeLessThanOrEqual(DEFAULT_CHUNKING.maxTokens);
    }
    expect(chunks.some((c) => c.text.includes('[… 35 líneas de log omitidas …]'))).toBe(true);
    for (const c of chunks) expect(typeof c.metadata['section']).toBe('string');
  });

  it('business_rule: la regla con su estado, versión y vigencia', () => {
    const [current] = chunker.chunk(doc('RN-001'));
    const [old] = chunker.chunk(doc('RN-001-V1'));
    expect(
      current?.text.startsWith('[Estado: active · Versión: 2 · Actualizada: 2026-03-01]'),
    ).toBe(true);
    expect(current?.text).toContain('6.000 €');
    expect(old?.text.startsWith('[Estado: deprecated · Versión: 1')).toBe(true);
  });

  it('api_spec: un chunk por endpoint, en YAML y en JSON (maxTokens 600 de demo-bank)', () => {
    const api = new StructuralChunker({ api_spec: { ...DEFAULT_CHUNKING, maxTokens: 600 } });
    const yaml = api.chunk(doc('API-TRANSFERS'));
    expect(yaml.map((c) => c.metadata['endpoint'])).toEqual([
      'POST /api/transfers',
      'GET /api/transfers/daily-limit',
    ]);
    expect(yaml[0]?.text).toContain('Idempotency-Key');
    expect(yaml[0]?.text).toContain('DAILY_LIMIT_EXCEEDED');
    const json = api.chunk(doc('API-BENEFICIARIES'));
    expect(json.map((c) => c.metadata['endpoint'])).toEqual([
      'GET /api/beneficiaries',
      'POST /api/beneficiaries',
      'PUT /api/beneficiaries/{id}/trust',
    ]);
  });

  it('un endpoint que no cabe se divide en partes con método y ruta repetidos', () => {
    const parts = chunker
      .chunk(doc('API-TRANSFERS'))
      .filter((c) => c.metadata['endpoint'] === 'POST /api/transfers');
    expect(parts.map((c) => c.metadata['part'])).toEqual([1, 2]);
    for (const p of parts) {
      expect(p.text.startsWith('API: API de transferencias (OpenAPI)\nPOST /api/transfers')).toBe(
        true,
      );
      expect(p.tokenCount).toBeLessThanOrEqual(DEFAULT_CHUNKING.maxTokens);
    }
  });

  it('api_spec que no es OpenAPI: por secciones', () => {
    const notApi = makeDocument({
      sourceType: 'api_spec',
      text: '# Notas de la API\n\nNo hay paths aquí.',
    });
    expect(chunker.chunk(notApi)).toHaveLength(1);
    const broken = makeDocument({ sourceType: 'api_spec', text: 'clave: [sin cerrar' });
    expect(chunker.chunk(broken)[0]?.text).toContain('[sin cerrar');
  });

  it('test_code: un chunk por test', () => {
    const tests = corpus.filter((d) => d.sourceType === 'test_code');
    for (const t of tests) expect(chunker.chunk(t)).toHaveLength(1);
  });

  it('estrategia fixed: secciones con solape para cualquier tipo', () => {
    const fixed = new StructuralChunker({
      bug: { strategy: 'fixed', maxTokens: 150, overlapTokens: 20, contextualize: false },
    });
    const chunks = fixed.chunk(doc('BUG-231'));
    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks.some((c) => c.text.includes('\n\n…'))).toBe(true);
    for (const c of chunks) {
      expect(c.metadata['strategy']).toBe('fixed');
      expect(c.tokenCount).toBeLessThanOrEqual(150);
    }
  });
});

describe('casos límite', () => {
  const chunker = new StructuralChunker();

  it('documento vacío: ningún chunk', () => {
    expect(chunker.chunk(makeDocument({ text: '   ' }))).toEqual([]);
  });

  it('documento enorme: todos los chunks bajo el límite', () => {
    const huge = makeDocument({
      sourceType: 'bug',
      text: `# Enorme\n\n${Array.from({ length: 400 }, (_, i) => `Línea ${i} ${'dato '.repeat(20)}`).join('\n')}`,
    });
    const chunks = chunker.chunk(huge);
    expect(chunks.length).toBeGreaterThan(20);
    for (const c of chunks) expect(c.tokenCount).toBeLessThanOrEqual(DEFAULT_CHUNKING.maxTokens);
  });
});

describe('determinismo, IDs y metadatos', () => {
  it('el mismo corpus produce los mismos chunks e IDs', async () => {
    const a = await chunkDocuments(corpus, {});
    const b = await chunkDocuments(corpus, {});
    expect(b.chunks).toEqual(a.chunks);
    expect(new Set(a.chunks.map((c) => c.id)).size).toBe(a.chunks.length);
  });

  it('cada chunk lleva el hash de su documento y respeta el límite de su tipo', async () => {
    const project = loadProjectConfig({ projectId: 'demo-bank', projectsDir, profile: 'dev' });
    const { chunks, summary } = await chunkDocuments(corpus, project.config.chunking);
    for (const c of chunks) {
      const source = corpus.find((d) => d.id === c.documentId);
      expect(c.metadata['documentHash']).toBe(source?.contentHash);
      expect(c.id).toMatch(
        new RegExp(
          `^${c.documentId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}#${c.index}@[0-9a-f]{8}$`,
        ),
      );
    }
    for (const stats of Object.values(summary.byType)) expect(stats.overLimit).toBe(0);
    expect(summary.byType.test_code?.chunks).toBe(7);
    expect(summary.withContext).toBe(0);
  });

  it('textForIndexing antepone el contexto sin tocar el texto', () => {
    expect(textForIndexing({ text: 'T' })).toBe('T');
    expect(textForIndexing({ text: 'T', context: 'C' })).toBe('C\n\nT');
  });
});
