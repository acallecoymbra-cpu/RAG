import { describe, expect, it } from 'vitest';
import * as z from 'zod';

import { BaseEnvSchema, loadEnv } from './env.js';
import { ConfigError, ErrorCode } from './errors.js';

const valid = { DATABASE_URL: 'postgres://u:p@localhost:5432/db' };

describe('loadEnv', () => {
  it('devuelve el entorno validado con valores por defecto', () => {
    const env = loadEnv(BaseEnvSchema, valid);
    expect(env).toEqual({
      DATABASE_URL: valid.DATABASE_URL,
      LOG_LEVEL: 'info',
      QAKB_PROFILE: 'dev',
    });
  });

  it('falla con un ConfigError legible si falta una variable obligatoria', () => {
    let error: unknown;
    try {
      loadEnv(BaseEnvSchema, {});
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigError);
    const configError = error as ConfigError;
    expect(configError.code).toBe(ErrorCode.ConfigInvalid);
    expect(configError.message).toContain('Configuración de entorno inválida');
    expect(configError.message).toContain('DATABASE_URL: es obligatoria');
    expect(configError.issues).toEqual(['DATABASE_URL: es obligatoria']);
  });

  it('enumera todas las variables inválidas a la vez', () => {
    expect(() =>
      loadEnv(BaseEnvSchema, {
        DATABASE_URL: 'mysql://x',
        LOG_LEVEL: 'verbose',
        QAKB_PROFILE: 'qa',
      }),
    ).toThrowError(
      expect.objectContaining({
        issues: [
          'DATABASE_URL: debe ser una URL postgres:// o postgresql://',
          'LOG_LEVEL: Opción inválida: se esperaba una de "fatal"|"error"|"warn"|"info"|"debug"|"trace"|"silent"',
          expect.stringMatching(/^QAKB_PROFILE: /),
        ],
      }),
    );
  });

  it('no incluye el valor recibido en el mensaje de error (no filtra secretos)', () => {
    const secret = 'mysql://admin:SuperSecreta123@db';
    expect(() => loadEnv(BaseEnvSchema, { DATABASE_URL: secret })).toThrowError(
      expect.not.objectContaining({ message: expect.stringContaining('SuperSecreta123') }),
    );
  });

  it('admite esquemas extendidos por cada paquete', () => {
    const schema = BaseEnvSchema.extend({ VOYAGE_API_KEY: z.string().min(1) });
    expect(() => loadEnv(schema, valid)).toThrowError(/VOYAGE_API_KEY/);
  });

  it('usa process.env por defecto', () => {
    const before = process.env['DATABASE_URL'];
    process.env['DATABASE_URL'] = valid.DATABASE_URL;
    try {
      expect(loadEnv(BaseEnvSchema).DATABASE_URL).toBe(valid.DATABASE_URL);
    } finally {
      if (before === undefined) delete process.env['DATABASE_URL'];
      else process.env['DATABASE_URL'] = before;
    }
  });
});
