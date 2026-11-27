import { Writable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { REDACTED, buildRedactPaths, createLogger } from './logger.js';

/** Captura las líneas JSON que escribe pino. */
function capture(): {
  stream: Writable;
  lines: () => Record<string, unknown>[];
  raw: () => string;
} {
  let buffer = '';
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      buffer += chunk.toString();
      cb();
    },
  });
  return {
    stream,
    raw: () => buffer,
    lines: () =>
      buffer
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

const SECRETS = {
  apiKey: 'sk-live-AAAA1111',
  token: 'tok-BBBB2222',
  password: 'pw-CCCC3333',
  authorization: 'Bearer DDDD4444',
};

describe('createLogger', () => {
  it('emite JSON estructurado con correlationId y nombre', () => {
    const out = capture();
    const log = createLogger({ destination: out.stream, correlationId: 'corr-1', name: 'test' });
    log.info({ docs: 3 }, 'hola');
    const [line] = out.lines();
    expect(line).toMatchObject({ correlationId: 'corr-1', name: 'test', docs: 3, msg: 'hola' });
    expect(typeof line?.['time']).toBe('string');
  });

  it('genera un correlationId si no se indica', () => {
    const out = capture();
    createLogger({ destination: out.stream }).info('x');
    expect(out.lines()[0]?.['correlationId']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('redacta secretos en el nivel superior y anidados', () => {
    const out = capture();
    const log = createLogger({ destination: out.stream });
    log.info({ ...SECRETS }, 'nivel 0');
    log.info({ req: { headers: { authorization: SECRETS.authorization } } }, 'nivel 2');
    log.info({ provider: { voyage: { config: { apiKey: SECRETS.apiKey } } } }, 'nivel 3');
    log.info({ db: { password: SECRETS.password }, auth: { token: SECRETS.token } }, 'nivel 1');

    const raw = out.raw();
    for (const secret of Object.values(SECRETS)) {
      expect(raw).not.toContain(secret);
    }
    const [l0, l2, l3, l1] = out.lines();
    expect(l0).toMatchObject({
      apiKey: REDACTED,
      token: REDACTED,
      password: REDACTED,
      authorization: REDACTED,
    });
    expect(l1).toMatchObject({ db: { password: REDACTED }, auth: { token: REDACTED } });
    expect(l2).toMatchObject({ req: { headers: { authorization: REDACTED } } });
    expect(l3).toMatchObject({ provider: { voyage: { config: { apiKey: REDACTED } } } });
  });

  it('respeta el nivel configurado', () => {
    const out = capture();
    const log = createLogger({ destination: out.stream, level: 'warn' });
    log.info('no aparece');
    log.warn('sí aparece');
    expect(out.lines().map((l) => l['msg'])).toEqual(['sí aparece']);
  });
});

describe('buildRedactPaths', () => {
  it('genera rutas hasta 4 niveles por clave', () => {
    expect(buildRedactPaths(['k'])).toEqual(['k', '*.k', '*.*.k', '*.*.*.k']);
  });
});
