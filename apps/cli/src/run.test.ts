import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FakeLlm } from '@qakb/core/testing';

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
    expect(await run(['search'], {}, t)).toBe(1);
    expect(t.errLines[0]).toContain('Comando desconocido: search');
  });

  it('rechaza opciones desconocidas', async () => {
    const t = io();
    expect(await run(['doctor', '--nope'], {}, t)).toBe(1);
    expect(t.errLines[0]).toContain('--nope');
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

describe('qakb doctor --project', () => {
  const projectsDir = join(import.meta.dirname, '..', '..', '..', 'projects');
  const env = { DATABASE_URL: 'postgres://u:p@h:5432/d' };

  it.each(['dev', 'ci', 'prod'])('valida projects/demo-bank en el perfil %s', async (profile) => {
    const t = io();
    const code = await run(
      ['doctor', '--project', 'demo-bank'],
      { ...env, QAKB_PROFILE: profile },
      t,
      { projectsDir },
    );
    expect(t.errLines).toEqual([]);
    expect(code).toBe(0);
    expect(t.outLines[1]).toBe(
      `✓ Proyecto 'demo-bank' válido en el perfil ${profile}: 6 fuentes, embedder voyage (1024 dimensiones), proveedores externos: embedder voyage.`,
    );
  });

  it('un proyecto inexistente sale con 1 y su código de error', async () => {
    const t = io();
    expect(await run(['doctor', '--project', 'no-existe'], env, t, { projectsDir })).toBe(1);
    expect(t.errLines[0]).toMatch(/^✗ PROJECT_NOT_FOUND: No existe el proyecto 'no-existe'/);
  });
});

describe('qakb ingest --dry-run', () => {
  const projectsDir = join(import.meta.dirname, '..', '..', '..', 'projects');

  it('muestra documentos por tipo, PII enmascarada, marcados y errores', async () => {
    const t = io();
    const code = await run(['ingest', '--project', 'demo-bank', '--dry-run'], {}, t, {
      projectsDir,
    });
    expect(t.errLines).toEqual([]);
    expect(code).toBe(0);
    const out = t.outLines.join('\n');
    expect(out).toContain("Ingesta (dry-run) del proyecto 'demo-bank', perfil dev");
    expect(out).toContain('Documentos: 97');
    expect(out).toMatch(/ {2}test_case +42/);
    expect(out).toMatch(
      /PII: \d+ documentos enmascarados \(card 1, email 4, iban \d+, national_id 1/,
    );
    expect(out).toContain('Marcados como posible inyección de prompts: 3');
    expect(out).toContain('  - demo-bank:bug:BUG-299 (ignore-previous)');
    expect(out).toContain('Errores: 0');
  });

  it('--projects-dir sustituye a la carpeta por defecto', async () => {
    const t = io();
    expect(
      await run(
        ['ingest', '--project', 'demo-bank', '--dry-run', '--projects-dir', projectsDir],
        {},
        t,
      ),
    ).toBe(0);
  });

  it('exige --project y --dry-run, y valida el perfil', async () => {
    const t = io();
    expect(await run(['ingest', '--dry-run'], {}, t)).toBe(1);
    expect(t.errLines[0]).toContain('Falta --project');
    expect(await run(['ingest', '--project', 'demo-bank'], {}, t, { projectsDir })).toBe(1);
    expect(t.errLines[1]).toContain('etapa 5');
    expect(await run(['ingest', '--nope'], {}, t)).toBe(1);
    expect(
      await run(['ingest', '--project', 'demo-bank', '--dry-run'], { QAKB_PROFILE: 'qa' }, t, {
        projectsDir,
      }),
    ).toBe(1);
    expect(t.errLines.at(-1)).toContain('QAKB_PROFILE');
    expect(
      await run(['ingest', '--project', 'no-existe', '--dry-run'], {}, t, { projectsDir }),
    ).toBe(1);
    expect(t.errLines.at(-1)).toContain('PROJECT_NOT_FOUND');
  });
});

describe('qakb ingest --dry-run: chunks y contextualización', () => {
  const realProjects = join(import.meta.dirname, '..', '..', '..', 'projects');

  it('muestra los chunks por tipo sin superar el límite', async () => {
    const t = io();
    expect(
      await run(['ingest', '--project', 'demo-bank', '--dry-run'], {}, t, {
        projectsDir: realProjects,
      }),
    ).toBe(0);
    const out = t.outLines.join('\n');
    expect(out).toMatch(/Chunks: \d+ \(con contexto: 0\)/);
    expect(out).toMatch(/ {2}test_code +7 chunks de {2}7 docs/);
    expect(out).not.toContain('por encima del límite');
  });

  it('--contextualize avisa si ningún tipo lo tiene activado', async () => {
    const t = io();
    await run(['ingest', '--project', 'demo-bank', '--dry-run', '--contextualize'], {}, t, {
      projectsDir: realProjects,
    });
    expect(t.outLines.at(-1)).toBe(
      'Contextualización: ningún tipo tiene contextualize: true en project.yaml.',
    );
  });

  it('--contextualize usa el LLM y la caché persistente: la segunda vez, cero llamadas', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qakb-cli-ctx-'));
    try {
      mkdirSync(join(dir, 'p', 'corpus'), { recursive: true });
      writeFileSync(
        join(dir, 'p', 'corpus', 'BUG-1.md'),
        '---\nid: BUG-1\ntitle: Fallo\n---\n# Fallo\n\nAl pulsar dos veces se duplica.\n',
      );
      writeFileSync(
        join(dir, 'p', 'project.yaml'),
        [
          'id: p',
          'name: P',
          'sources:',
          '  - id: bugs',
          '    type: bug',
          '    classification: synthetic',
          '    connector: { kind: filesystem, path: corpus }',
          'embedder: { provider: fake }',
          'llm: { provider: fake }',
          'chunking: { bug: { contextualize: true } }',
          `contextualization: { cacheDir: '${join(dir, 'cache').replaceAll(String.fromCharCode(92), '/')}' }`,
        ].join('\n'),
      );
      const llm = new FakeLlm();
      const ctx = { projectsDir: dir, llmFactory: () => llm };
      const first = io();
      expect(
        await run(['ingest', '--project', 'p', '--dry-run', '--contextualize'], {}, first, ctx),
      ).toBe(0);
      expect(first.outLines).toContain('Chunks: 1 (con contexto: 1)');
      expect(first.outLines.at(-1)).toBe(
        'Contextualización: 1 llamadas al LLM, 0 desde caché, 0 sin contexto por el límite de llamadas, 0 fallos.',
      );
      const second = io();
      await run(['ingest', '--project', 'p', '--dry-run', '--contextualize'], {}, second, ctx);
      expect(second.outLines.at(-1)).toBe(
        'Contextualización: 0 llamadas al LLM, 1 desde caché, 0 sin contexto por el límite de llamadas, 0 fallos.',
      );
      expect(llm.requests).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
