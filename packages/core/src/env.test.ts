import { describe, expect, it } from 'vitest';
import * as z from 'zod';

import { BaseEnvSchema, ENV_VARIABLE_NAMES, McpEnvSchema, loadEnv } from './env.js';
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

describe('McpEnvSchema (qakb mcp)', () => {
  const issues = (env: Record<string, string>) => {
    try {
      loadEnv(McpEnvSchema, { ...valid, ...env });
      return [];
    } catch (error) {
      return (error as ConfigError).issues;
    }
  };

  it('lista permitida separada por comas y proyecto por defecto dentro de ella', () => {
    const env = loadEnv(McpEnvSchema, {
      ...valid,
      QAKB_MCP_PROJECTS: ' demo-bank , otro ',
      QAKB_DEFAULT_PROJECT: 'otro',
    });
    expect(env.QAKB_MCP_PROJECTS).toEqual(['demo-bank', 'otro']);
    expect(env.QAKB_DEFAULT_PROJECT).toBe('otro');
  });

  it('rechaza: sin variables, lista vacía o repetida, IDs inválidos, defecto fuera de la lista', () => {
    expect(issues({}).join(' | ')).toMatch(/QAKB_MCP_PROJECTS: es obligatoria/);
    // Con la lista vacía, el proyecto por defecto tampoco está en ella: se informan los dos.
    expect(issues({ QAKB_MCP_PROJECTS: ' , ', QAKB_DEFAULT_PROJECT: 'a' })).toEqual([
      'QAKB_MCP_PROJECTS: debe tener al menos un proyecto',
      'QAKB_DEFAULT_PROJECT: debe ser uno de los proyectos de QAKB_MCP_PROJECTS',
    ]);
    expect(issues({ QAKB_MCP_PROJECTS: 'a,a', QAKB_DEFAULT_PROJECT: 'a' })).toEqual([
      'QAKB_MCP_PROJECTS: tiene proyectos repetidos',
    ]);
    expect(issues({ QAKB_MCP_PROJECTS: 'Bad_Id', QAKB_DEFAULT_PROJECT: 'a' }).join(' | ')).toMatch(
      /QAKB_MCP_PROJECTS\[0\]: debe ser un slug/,
    );
    expect(issues({ QAKB_MCP_PROJECTS: 'a,b', QAKB_DEFAULT_PROJECT: 'c' })).toEqual([
      'QAKB_DEFAULT_PROJECT: debe ser uno de los proyectos de QAKB_MCP_PROJECTS',
    ]);
  });

  it('.env.example documenta las variables base y las del servidor MCP', () => {
    expect(ENV_VARIABLE_NAMES).toEqual(
      [...Object.keys(BaseEnvSchema.shape), 'QAKB_DEFAULT_PROJECT', 'QAKB_MCP_PROJECTS'].sort(),
    );
  });
});
