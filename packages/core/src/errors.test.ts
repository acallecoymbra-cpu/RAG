import { describe, expect, it } from 'vitest';

import {
  AppError,
  ConfigError,
  DimensionMismatchError,
  ErrorCode,
  ExternalServiceError,
  IndexLockedError,
  IndexModelMismatchError,
  IngestError,
  MassDeleteBlockedError,
  InvalidArgumentError,
  ProjectNotFoundError,
} from './errors.js';

describe('errores tipados', () => {
  it('AppError conserva código, nombre y causa', () => {
    const cause = new Error('raíz');
    const error = new AppError(ErrorCode.ConfigInvalid, 'fallo', { cause });
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('AppError');
    expect(error.code).toBe('CONFIG_INVALID');
    expect(error.cause).toBe(cause);
  });

  it('ConfigError es un AppError con la lista de problemas', () => {
    const error = new ConfigError('mal', ['A: falta']);
    expect(error).toBeInstanceOf(AppError);
    expect(error.name).toBe('ConfigError');
    expect(error.issues).toEqual(['A: falta']);
  });
});

describe('errores específicos', () => {
  it('cada subclase lleva su código estable', () => {
    expect(new ProjectNotFoundError('x', 'projects/x/project.yaml')).toMatchObject({
      code: 'PROJECT_NOT_FOUND',
      projectId: 'x',
      name: 'ProjectNotFoundError',
    });
    expect(new InvalidArgumentError('mal').code).toBe('INVALID_ARGUMENT');
    expect(new DimensionMismatchError(3, 2, 'store')).toMatchObject({
      code: 'DIMENSION_MISMATCH',
      expected: 3,
      actual: 2,
      message: 'store: se esperaban 3 dimensiones y llegaron 2',
    });
  });
});

describe('IngestError', () => {
  it('lleva la fuente, la ubicación y el código INGEST_DOCUMENT_INVALID', () => {
    const error = new IngestError('bugs', 'corpus/bugs/x.md', 'front-matter inválido');
    expect(error).toMatchObject({
      code: 'INGEST_DOCUMENT_INVALID',
      sourceId: 'bugs',
      location: 'corpus/bugs/x.md',
      message: 'bugs: corpus/bugs/x.md: front-matter inválido',
    });
  });
});

describe('ExternalServiceError', () => {
  it('lleva proveedor, estado y si es reintentable, sin contenido de la petición', () => {
    const cause = new Error('raíz');
    const error = new ExternalServiceError('anthropic', 'límite de peticiones (429)', {
      status: 429,
      retryable: true,
      cause,
    });
    expect(error).toMatchObject({
      code: 'EXTERNAL_SERVICE_FAILED',
      provider: 'anthropic',
      status: 429,
      retryable: true,
      message: 'anthropic: límite de peticiones (429)',
      cause,
    });
    expect(new ExternalServiceError('x', 'red', { retryable: true }).status).toBeUndefined();
  });
});

describe('errores de indexación', () => {
  it('IndexLockedError e IndexModelMismatchError explican qué hacer', () => {
    expect(new IndexLockedError('demo-bank')).toMatchObject({
      code: 'INDEX_LOCKED',
      projectId: 'demo-bank',
    });
    const e = new IndexModelMismatchError(
      'demo-bank',
      { embeddingModel: 'voyage:voyage-4@1024', dimensions: 1024 },
      { embeddingModel: 'local:bge@768', dimensions: 768 },
    );
    expect(e.code).toBe('INDEX_MODEL_MISMATCH');
    expect(e.message).toContain('--reindex');
    expect(e.message).toContain('voyage:voyage-4@1024 (1024 dimensiones)');
  });
});

describe('MassDeleteBlockedError', () => {
  it('explica cuánto se iba a borrar y cómo permitirlo', () => {
    const e = new MassDeleteBlockedError('demo-bank', 0.2, [
      { sourceType: 'bug', toDelete: 15, indexed: 15 },
    ]);
    expect(e.code).toBe('MASS_DELETE_BLOCKED');
    expect(e.message).toContain('más del 20 %');
    expect(e.message).toContain('bug: 15 de 15 (100 %)');
    expect(e.message).toContain('--allow-mass-delete');
  });
});
