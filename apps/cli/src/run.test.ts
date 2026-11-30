import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Embedder } from '@qakb/core';
import { FakeEmbedder, FakeLlm, FakeReranker, InMemoryVectorStore } from '@qakb/core/testing';
import type { DatabaseHealth } from '@qakb/store';

import { describe, expect, it } from 'vitest';

import { run, type CliIO, type StoreHandle } from './run.js';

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
    expect(await run(['inventado'], {}, t)).toBe(1);
    expect(t.errLines[0]).toContain('Comando desconocido: inventado');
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

/** Almacén en memoria con un estado de base de datos configurable (sin Postgres). */
function memoryStore(health: Partial<DatabaseHealth> = {}, store = new InMemoryVectorStore()) {
  let closed = false;
  const handle: StoreHandle = {
    store,
    health: () =>
      Promise.resolve({
        extensions: { vector: '0.8.7', unaccent: '1.1' },
        missingTables: [],
        ...health,
      }),
    close: () => {
      closed = true;
      return Promise.resolve();
    },
  };
  return { handle, store, isClosed: () => closed };
}

describe('qakb doctor --project', () => {
  const projectsDir = join(import.meta.dirname, '..', '..', '..', 'projects');
  const env = { DATABASE_URL: 'postgres://u:p@h:5432/d' };

  it.each(['dev', 'ci', 'prod'])('valida projects/demo-bank en el perfil %s', async (profile) => {
    const t = io();
    const mem = memoryStore();
    const code = await run(
      ['doctor', '--project', 'demo-bank'],
      { ...env, QAKB_PROFILE: profile, VOYAGE_API_KEY: 'pa-test' },
      t,
      { projectsDir, openStore: () => mem.handle },
    );
    expect(t.errLines).toEqual([]);
    expect(code).toBe(0);
    expect(t.outLines[1]).toBe(
      `✓ Proyecto 'demo-bank' válido en el perfil ${profile}: 6 fuentes, embedder voyage (1024 dimensiones), proveedores externos: embedder voyage.`,
    );
    expect(t.outLines.slice(2)).toEqual([
      '✓ Claves de los proveedores configurados presentes.',
      '✓ Base de datos: conectada; vector 0.8.7, unaccent 1.1; esquema del índice presente.',
      '⚠ Índice: el proyecto aún no se ha indexado (modelo configurado voyage:voyage-4@1024).',
      '  Documentos 0 · chunks 0',
      '⚠ Última indexación: ninguna.',
    ]);
    expect(mem.isClosed()).toBe(true);
  });

  it('sin la clave del embedder configurado, doctor lo marca como error', async () => {
    const t = io();
    expect(
      await run(['doctor', '--project', 'demo-bank'], env, t, {
        projectsDir,
        openStore: () => memoryStore().handle,
      }),
    ).toBe(1);
    expect(t.errLines[0]).toBe(
      '✗ Falta VOYAGE_API_KEY: es obligatoria porque embedder.provider es voyage (embedder.apiKeyEnv).',
    );
  });

  it('falla si faltan extensiones o tablas, o si no conecta', async () => {
    const t = io();
    const missing = memoryStore({
      extensions: { vector: undefined, unaccent: '1.1' },
      missingTables: ['chunks'],
    });
    expect(
      await run(['doctor', '--project', 'demo-bank'], env, t, {
        projectsDir,
        openStore: () => missing.handle,
      }),
    ).toBe(1);
    expect(t.errLines.at(-1)).toBe(
      '✗ Base de datos: falta la extensión vector; faltan tablas (chunks): ejecuta pnpm db:migrate',
    );

    const down: StoreHandle = {
      store: new InMemoryVectorStore(),
      health: () => Promise.reject(new Error('ECONNREFUSED 127.0.0.1:5432 con contraseña secreta')),
      close: () => Promise.resolve(),
    };
    expect(
      await run(['doctor', '--project', 'demo-bank'], env, t, {
        projectsDir,
        openStore: () => down,
      }),
    ).toBe(1);
    expect(t.errLines.at(-1)).toBe('✗ Base de datos: no se puede conectar (Error).');
  });

  it('detecta un índice creado con otro modelo y una última ejecución fallida', async () => {
    const t = io();
    const mem = memoryStore();
    await mem.store.initIndex('demo-bank', { embeddingModel: 'local:bge@768', dimensions: 768 });
    const run1 = await mem.store.startRun('demo-bank', {
      embeddingModel: 'local:bge@768',
      reindex: false,
    });
    await mem.store.finishRun(run1, {
      status: 'failed',
      counters: { added: 1, updated: 0, deleted: 0, unchanged: 0, failed: 0 },
      errors: [],
    });
    const code = await run(
      ['doctor', '--project', 'demo-bank'],
      { ...env, VOYAGE_API_KEY: 'k' },
      t,
      {
        projectsDir,
        openStore: () => mem.handle,
        now: () => new Date(Date.now() + 3 * 3600_000),
      },
    );
    expect(code).toBe(1);
    expect(t.errLines[0]).toContain('✗ Índice: creado con local:bge@768 (768 dimensiones)');
    expect(t.errLines[1]).toMatch(/^✗ Última indexación: failed hace 3 h \(añadidos 1,/);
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
    expect(
      await run(['ingest', '--project', 'demo-bank', '--dry-run', '--reindex'], {}, t, {
        projectsDir,
      }),
    ).toBe(1);
    expect(t.errLines[1]).toContain('--reindex y --since no tienen sentido con --dry-run');
    expect(
      await run(['ingest', '--project', 'demo-bank', '--since', 'ayer'], {}, t, { projectsDir }),
    ).toBe(1);
    expect(t.errLines[2]).toContain("Fecha inválida en --since: 'ayer'");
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

describe('qakb ingest (escritura, almacén en memoria)', () => {
  const projectsDir = join(import.meta.dirname, '..', '..', '..', 'projects');
  const env = { DATABASE_URL: 'postgres://u:p@h:5432/d' };

  it('indexa demo-bank y la segunda ejecución no hace nada', async () => {
    const mem = memoryStore();
    const ctx = {
      projectsDir,
      openStore: () => mem.handle,
      embedderFactory: () =>
        new FakeEmbedder({ dimensions: 1024, modelId: 'voyage:voyage-4@1024' }),
    };
    const first = io();
    expect(
      await run(['ingest', '--project', 'demo-bank'], { ...env, VOYAGE_API_KEY: 'k' }, first, ctx),
    ).toBe(0);
    expect(first.outLines[0]).toBe(
      "Indexación del proyecto 'demo-bank' (perfil dev, voyage:voyage-4@1024):",
    );
    expect(first.outLines[1]).toBe(
      '  añadidos 97 · actualizados 0 · borrados 0 · sin cambios 0 · fallidos 0',
    );
    const second = io();
    await run(['ingest', '--project', 'demo-bank'], { ...env, VOYAGE_API_KEY: 'k' }, second, ctx);
    expect(second.outLines[1]).toBe(
      '  añadidos 0 · actualizados 0 · borrados 0 · sin cambios 97 · fallidos 0',
    );
    const doctor = io();
    expect(
      await run(['doctor', '--project', 'demo-bank'], { ...env, VOYAGE_API_KEY: 'k' }, doctor, ctx),
    ).toBe(0);
    expect(doctor.outLines).toContain(
      '✓ Índice: voyage:voyage-4@1024 (1024 dimensiones), coincide con la configuración.',
    );
    expect(doctor.outLines).toContain('  Documentos 97 · chunks 102');
    expect(doctor.outLines.at(-1)).toMatch(
      /^✓ Última indexación: succeeded hace 0 min \(añadidos 0, actualizados 0, borrados 0, sin cambios 97, fallidos 0\)\.$/,
    );
  });

  it('sin la clave del embedder falla nombrando la variable', async () => {
    const t = io();
    expect(
      await run(['ingest', '--project', 'demo-bank'], env, t, {
        projectsDir,
        openStore: () => memoryStore().handle,
      }),
    ).toBe(1);
    expect(t.errLines[0]).toContain(
      'VOYAGE_API_KEY: es obligatoria porque embedder.provider es voyage (embedder.apiKeyEnv)',
    );
  });
});

describe('qakb search (almacén en memoria)', () => {
  const projectsDir = join(import.meta.dirname, '..', '..', '..', 'projects');
  const env = { DATABASE_URL: 'postgres://u:p@h:5432/d', VOYAGE_API_KEY: 'k' };
  const fake = () => new FakeEmbedder({ dimensions: 1024, modelId: 'voyage:voyage-4@1024' });

  it('valida los argumentos', async () => {
    const cases: [string[], string][] = [
      [['search', 'algo'], 'Falta --project'],
      [['search', '--project', 'demo-bank'], 'Falta la consulta'],
      [['search', '--project', 'demo-bank', 'q', '--type', 'epic'], "Tipo desconocido 'epic'"],
      [['search', '--project', 'demo-bank', 'q', '--top-k', '0'], '--top-k debe ser'],
      [['search', '--project', 'demo-bank', 'q', '--nada'], "Unknown option '--nada'"],
    ];
    for (const [argv, message] of cases) {
      const t = io();
      expect(await run(argv, env, t, { projectsDir })).toBe(1);
      expect(t.errLines.join('\n')).toContain(message);
    }
  });

  it('indexa y busca: contexto con citas; --explain; reranker fake; sin índice falla', async () => {
    const mem = memoryStore();
    const ctx = {
      projectsDir,
      openStore: () => mem.handle,
      embedderFactory: fake,
      rerankerFactory: () => new FakeReranker(),
    };
    const empty = io();
    expect(await run(['search', '--project', 'demo-bank', 'q'], env, empty, ctx)).toBe(1);
    expect(empty.errLines.join('\n')).toContain('no está indexado');

    expect(await run(['ingest', '--project', 'demo-bank'], env, io(), ctx)).toBe(0);
    const t = io();
    const code = await run(
      ['search', '--project', 'demo-bank', '#231', 'doble clic', '--explain', '--top-k', '3'],
      env,
      t,
      ctx,
    );
    expect(code).toBe(0);
    const out = t.outLines.join('\n');
    expect(out).toMatch(/\[1\] BUG-231 · /);
    expect(out).toContain('IDs de la consulta: BUG-231');
    expect(out).toMatch(/→ rerank \d+/);
    expect(out).toMatch(/ {2}1\. BUG-231 /);
    expect(mem.isClosed()).toBe(true);
  });

  it('enmascara la consulta antes del embedder y de la salida (regresión, etapa 7)', async () => {
    const mem = memoryStore();
    const queries: string[] = [];
    const embedder = fake();
    const spy: Embedder = {
      modelId: embedder.modelId,
      dimensions: embedder.dimensions,
      embed: (texts, kind, options) => {
        if (kind === 'query') queries.push(...texts);
        return embedder.embed(texts, kind, options);
      },
    };
    const ctx = { projectsDir, openStore: () => mem.handle, embedderFactory: () => spy };
    expect(await run(['ingest', '--project', 'demo-bank'], env, io(), ctx)).toBe(0);
    const email = 'ana.perez@example.com';
    const iban = 'ES91 2100 0418 4502 0005 1332';
    const t = io();
    const code = await run(
      [
        'search',
        '--project',
        'demo-bank',
        `transferencia de ${email} a ${iban} TC-45`,
        '--explain',
      ],
      env,
      t,
      ctx,
    );
    expect(code).toBe(0);
    expect(queries).toHaveLength(1);
    const everything = [...queries, ...t.outLines, ...t.errLines].join(' | ');
    for (const secret of [email, 'example.com', iban, '0418 4502']) {
      expect(everything).not.toContain(secret);
    }
    expect(queries[0]).toMatch(/^transferencia de <EMAIL_1> a <ACCOUNT_1> TC-45$/);
    expect(t.outLines).toContain('IDs de la consulta: TC-45');
  });
});
