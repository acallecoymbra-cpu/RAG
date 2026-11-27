import { describe, expect, it } from 'vitest';

import { AppError, ConfigError, ErrorCode } from './errors.js';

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
