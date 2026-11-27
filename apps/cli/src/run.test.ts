import { describe, expect, it } from 'vitest';

import { run, type CliIO } from './run.js';

function io(): CliIO & { outLines: string[]; errLines: string[] } {
  const outLines: string[] = [];
  const errLines: string[] = [];
  return { outLines, errLines, out: (l) => outLines.push(l), err: (l) => errLines.push(l) };
}

describe('qakb doctor', () => {
  it('termina en 0 con un entorno válido', async () => {
    const t = io();
    const code = await run(['doctor'], { DATABASE_URL: 'postgres://u:p@h:5432/d' }, t);
    expect(code).toBe(0);
    expect(t.outLines[0]).toContain('Entorno válido');
  });

  it('termina en 1 con un mensaje legible si falta una variable obligatoria', async () => {
    const t = io();
    const code = await run(['doctor'], {}, t);
    expect(code).toBe(1);
    expect(t.errLines.join('\n')).toContain('DATABASE_URL: es obligatoria');
  });
});

describe('qakb (otros casos)', () => {
  it('sin comando muestra la ayuda y sale con 1', async () => {
    const t = io();
    expect(await run([], {}, t)).toBe(1);
    expect(t.outLines[0]).toContain('Uso: qakb');
  });

  it('--help sale con 0', async () => {
    expect(await run(['--help'], {}, io())).toBe(0);
  });

  it('un comando desconocido sale con 1', async () => {
    const t = io();
    expect(await run(['ingest'], {}, t)).toBe(1);
    expect(t.errLines[0]).toContain('Comando desconocido: ingest');
  });

  it('propaga errores inesperados', async () => {
    const env = new Proxy(
      {},
      {
        get() {
          throw new Error('fallo inesperado');
        },
      },
    );
    await expect(run(['doctor'], env, io())).rejects.toThrow('fallo inesperado');
  });
});
