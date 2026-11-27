import { createHash } from 'node:crypto';

import { InvalidArgumentError } from '../errors.js';
import type { CallOptions, Embedder, EmbeddingInputType } from '../ports/index.js';

/** PRNG mulberry32: rápido, determinista y suficiente para tests (no criptográfico). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Embedder determinista para tests: el vector de un texto se genera con un PRNG sembrado con
 * `sha256(modelId + inputType + texto)` y se normaliza (norma L2 = 1).
 *
 * - El mismo texto siempre produce el mismo vector, en cualquier máquina.
 * - Textos distintos producen vectores casi ortogonales: NO captura semántica. Para tests de
 *   recuperación con significado, usa vectores fijos en `InMemoryVectorStore`.
 */
export class FakeEmbedder implements Embedder {
  readonly modelId: string;
  readonly dimensions: number;
  /** Textos recibidos en cada llamada, para aserciones. */
  readonly calls: { texts: readonly string[]; inputType: EmbeddingInputType }[] = [];

  constructor(options: { dimensions?: number; modelId?: string } = {}) {
    const dimensions = options.dimensions ?? 1024;
    if (!Number.isInteger(dimensions) || dimensions < 1) {
      throw new InvalidArgumentError(`FakeEmbedder: dimensiones inválidas ${dimensions}`);
    }
    this.dimensions = dimensions;
    this.modelId = options.modelId ?? `fake:hash@${dimensions}`;
  }

  async embed(
    texts: readonly string[],
    inputType: EmbeddingInputType,
    options?: CallOptions,
  ): Promise<number[][]> {
    options?.signal?.throwIfAborted();
    this.calls.push({ texts: [...texts], inputType });
    return Promise.resolve(texts.map((t) => this.vectorFor(t, inputType)));
  }

  /** Vector determinista de un texto (expuesto para construir expectativas en tests). */
  vectorFor(text: string, inputType: EmbeddingInputType = 'document'): number[] {
    const digest = createHash('sha256').update(`${this.modelId}\0${inputType}\0${text}`).digest();
    const random = mulberry32(digest.readUInt32LE(0));
    const vector = Array.from({ length: this.dimensions }, () => random() * 2 - 1);
    const norm = Math.hypot(...vector) || 1;
    return vector.map((v) => v / norm);
  }
}
