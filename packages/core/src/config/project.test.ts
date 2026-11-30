import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

import type { Profile } from '../env.js';
import { ConfigError, ErrorCode } from '../errors.js';
import { parseOrThrow } from '../validation.js';
import { PROJECT_JSON_SCHEMA_PATH, projectJsonSchemaText } from './json-schema.js';
import { interpolateEnv, loadProjectConfig } from './load-project.js';
import {
  DEFAULT_ID_PATTERNS,
  DEFAULT_PROTECTED_PATTERNS,
  ProjectConfigSchema,
  assertProjectSecrets,
  checkProjectRules,
  missingSecrets,
  requiredSecrets,
  externalProviders,
  maskerProtectedPatterns,
  type ProjectConfigInput,
} from './project.js';

const repoRoot = join(import.meta.dirname, '..', '..', '..', '..');
const projectsDir = join(repoRoot, 'projects');
const PROFILES: Profile[] = ['dev', 'ci', 'prod'];

/** Proyecto mínimo válido en todos los perfiles: embedder local, sin proveedores externos. */
const minimal = (): ProjectConfigInput => ({
  id: 'p',
  name: 'P',
  sources: [
    {
      id: 'stories',
      type: 'user_story',
      classification: 'synthetic',
      connector: { kind: 'filesystem', path: 'corpus' },
    },
  ],
  embedder: { provider: 'local', baseUrl: 'http://localhost:8080', model: 'm', dimensions: 768 },
});

/** Valida estructura + reglas y devuelve los problemas (vacío si es válido). */
function problems(input: unknown, profile: Profile = 'dev'): string[] {
  const parsed = ProjectConfigSchema.safeParse(input);
  if (!parsed.success) return parsed.error.issues.map((i) => i.message);
  return checkProjectRules(parsed.data, profile);
}

const tmp = mkdtempSync(join(tmpdir(), 'qakb-projects-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function writeProject(id: string, yaml: string): void {
  mkdirSync(join(tmp, id), { recursive: true });
  writeFileSync(join(tmp, id, 'project.yaml'), yaml, 'utf8');
}

function configError(fn: () => unknown): ConfigError {
  try {
    fn();
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error('se esperaba un ConfigError');
}

describe('proyectos versionados', () => {
  it.each(PROFILES)('projects/demo-bank es válido en el perfil %s', (profile) => {
    const { config, dir } = loadProjectConfig({ projectId: 'demo-bank', projectsDir, profile });
    expect(config.id).toBe('demo-bank');
    expect(config.sources).toHaveLength(6);
    expect(config.embedder).toEqual({
      provider: 'voyage',
      model: 'voyage-4',
      dimensions: 1024,
      apiKeyEnv: 'VOYAGE_API_KEY',
    });
    expect(dir).toBe(join(projectsDir, 'demo-bank'));
    expect(Object.isFrozen(config.sources[0])).toBe(true);
  });

  it.each(PROFILES)('projects/_template es válido en el perfil %s', (profile) => {
    const raw: unknown = parseYaml(
      readFileSync(join(projectsDir, '_template', 'project.yaml'), 'utf8'),
    );
    const config = parseOrThrow(ProjectConfigSchema, raw, 'plantilla');
    expect(checkProjectRules(config, profile)).toEqual([]);
  });

  it.each(['demo-bank', '_template'])('%s enlaza el JSON Schema para el editor', (id) => {
    const firstLine = readFileSync(join(projectsDir, id, 'project.yaml'), 'utf8').split('\n')[0];
    expect(firstLine).toBe('# yaml-language-server: $schema=../_schema/project.schema.json');
  });

  it('el JSON Schema versionado coincide con el generado (ejecuta pnpm schema:generate)', () => {
    const versioned = readFileSync(join(repoRoot, PROJECT_JSON_SCHEMA_PATH), 'utf8').replace(
      /\r\n/g,
      '\n',
    );
    expect(versioned).toBe(projectJsonSchemaText());
  });

  it('el JSON Schema es de entrada: los campos con valor por defecto son opcionales', () => {
    const schema = JSON.parse(projectJsonSchemaText()) as {
      $schema: string;
      required: string[];
      additionalProperties: boolean;
    };
    expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(schema.required).toEqual(['id', 'name', 'sources']);
    expect(schema.additionalProperties).toBe(false);
  });
});

describe('esquema: estructura y valores por defecto', () => {
  it('aplica los valores por defecto', () => {
    const config = ProjectConfigSchema.parse({ ...minimal(), embedder: undefined });
    expect(config.languages).toEqual(['es']);
    expect(config.embedder).toMatchObject({
      provider: 'voyage',
      model: 'voyage-4',
      dimensions: 1024,
    });
    expect(config.sources[0]?.pii).toEqual({
      enabled: true,
      detectors: ['email', 'phone', 'iban', 'card', 'national_id', 'person_name'],
    });
    expect(config.sources[0]?.connector).toEqual({
      kind: 'filesystem',
      path: 'corpus',
      include: ['**/*.md'],
      fields: { externalId: 'id', title: 'title' },
    });
    expect(config.pii.protectedPatterns).toEqual([...DEFAULT_PROTECTED_PATTERNS]);
    expect(config.ids.patterns).toEqual([...DEFAULT_ID_PATTERNS]);
    expect(config.pii.personFields).toEqual([]);
    expect(config.pii.personLabels).toEqual(['Cliente', 'Titular', 'Customer', 'Account holder']);
    expect(config.retrieval).toMatchObject({ topK: 10, candidates: 50, rrfK: 60, budget: {} });
    expect(config.store).toEqual({
      kind: 'pgvector',
      databaseUrlEnv: 'DATABASE_URL',
      maxDeleteRatio: 0.2,
      deletedDocuments: 'delete',
    });
    expect(config.dataPolicy.externalProviders.allowedSources).toEqual([]);
  });

  it('indica la ruta exacta del campo inválido, en español', () => {
    const input = minimal();
    const error = configError(() =>
      parseOrThrow(
        ProjectConfigSchema,
        {
          ...input,
          sources: [...input.sources, { ...input.sources[0], id: 'b', type: 'epic' }],
          retrieval: { topK: 0 },
          unknown: 1,
        },
        'x',
      ),
    );
    expect(error.issues).toEqual([
      expect.stringMatching(/^sources\[1\]\.type: Opción inválida/),
      expect.stringMatching(/^retrieval\.topK: Demasiado pequeño/),
      '(raíz): Llave desconocida: "unknown"',
    ]);
  });

  it('rechaza un ID que no es slug y un idioma que no es ISO 639-1', () => {
    expect(problems({ ...minimal(), id: 'Mi Proyecto' })).not.toEqual([]);
    expect(problems({ ...minimal(), languages: ['spanish'] })).toEqual([
      'debe ser un código ISO 639-1',
    ]);
  });
});

describe('claves exigidas por el proyecto (opcionales en el entorno)', () => {
  const withProviders = (embedder: unknown, llm?: unknown) =>
    ProjectConfigSchema.parse({ ...minimal(), embedder, ...(llm ? { llm } : {}) });

  it('solo se exigen las de los proveedores configurados', () => {
    expect(requiredSecrets(ProjectConfigSchema.parse(minimal()))).toEqual([]);
    expect(requiredSecrets(withProviders({ provider: 'fake' }, { provider: 'fake' }))).toEqual([]);
    expect(
      requiredSecrets(withProviders({ provider: 'voyage' }, { provider: 'anthropic' })).map(
        (s) => s.env,
      ),
    ).toEqual(['VOYAGE_API_KEY', 'ANTHROPIC_API_KEY']);
    expect(
      requiredSecrets(
        withProviders({
          provider: 'openai',
          model: 'text-embedding-3-small',
          dimensions: 512,
          apiKeyEnv: 'MI_CLAVE',
        }),
      ),
    ).toEqual([
      { env: 'MI_CLAVE', field: 'embedder.apiKeyEnv', reason: 'embedder.provider es openai' },
    ]);
    expect(
      requiredSecrets(
        withProviders({
          provider: 'local',
          baseUrl: 'http://x',
          model: 'm',
          dimensions: 8,
          apiKeyEnv: 'TEI_KEY',
        }),
      ).map((s) => s.env),
    ).toEqual(['TEI_KEY']);
  });

  it('assertProjectSecrets explica qué falta y por qué, sin valores', () => {
    const config = withProviders({ provider: 'voyage' }, { provider: 'anthropic' });
    const error = configError(() =>
      assertProjectSecrets(config, { ANTHROPIC_API_KEY: 'sk-secreta' }),
    );
    expect(error.issues).toEqual([
      'VOYAGE_API_KEY: es obligatoria porque embedder.provider es voyage (embedder.apiKeyEnv)',
    ]);
    expect(error.message).toContain("Faltan claves para el proyecto 'p'");
    expect(error.message).not.toContain('sk-secreta');
    expect(() =>
      assertProjectSecrets(config, { VOYAGE_API_KEY: 'k', ANTHROPIC_API_KEY: 'k' }),
    ).not.toThrow();
    expect(missingSecrets(config, { VOYAGE_API_KEY: '' }).map((s) => s.env)).toEqual([
      'VOYAGE_API_KEY',
      'ANTHROPIC_API_KEY',
    ]);
  });
});

describe('pii del proyecto y clasificación', () => {
  it('una fuente sin classification se rechaza con su ruta', () => {
    const input = minimal();
    const source: Record<string, unknown> = { ...input.sources[0] };
    delete source['classification'];
    const error = configError(() =>
      parseOrThrow(ProjectConfigSchema, { ...input, sources: [source] }, 'x'),
    );
    expect(error.issues).toEqual([
      'sources[0].classification: Opción inválida: se esperaba una de "synthetic"|"real"',
    ]);
  });

  it('valida los patrones protegidos: regex válida y sin cuantificadores anidados', () => {
    const error = configError(() =>
      parseOrThrow(
        ProjectConfigSchema,
        {
          ...minimal(),
          pii: { protectedPatterns: [String.raw`TC-\d+`, '([a-z', String.raw`(\w+)+$`] },
        },
        'x',
      ),
    );
    expect(error.issues).toEqual([
      'pii.protectedPatterns[1]: no es una expresión regular válida',
      'pii.protectedPatterns[2]: contiene un cuantificador anidado (riesgo de ReDoS); simplifica el patrón',
    ]);
  });

  it('ids.patterns: regex válida y la forma canónica solo usa grupos existentes', () => {
    const error = configError(() =>
      parseOrThrow(
        ProjectConfigSchema,
        {
          ...minimal(),
          ids: {
            patterns: [
              { pattern: String.raw`#(\d+)\b`, canonical: 'BUG-$1' },
              { pattern: String.raw`#\d+`, canonical: 'BUG-$1' },
              { pattern: '([a-z' },
            ],
          },
        },
        'x',
      ),
    );
    expect(error.issues).toEqual([
      'ids.patterns[1].canonical: usa $1 pero el patrón tiene 0 grupo(s) de captura',
      'ids.patterns[2].pattern: no es una expresión regular válida',
    ]);
  });

  it('el enmascarado protege IDs + valores; con los valores por defecto la lista es la de la etapa 3', () => {
    // Regresión: separar ids.patterns de pii.protectedPatterns no cambia la lista que recibe el
    // enmascarador (ni, por tanto, su versión ni los hashes de los documentos ya indexados).
    const config = ProjectConfigSchema.parse(minimal());
    expect(maskerProtectedPatterns(config)).toEqual([
      String.raw`\b[A-Z][A-Z0-9]{1,9}-\d+\b`,
      String.raw`#\d+\b`,
      String.raw`(?:[€$£]\s?\d[\d.,]*|\b\d[\d.,]*\s?(?:€|EUR|USD|GBP|\$|£))`,
      String.raw`\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?\b`,
      String.raw`\b\d{1,2}/\d{1,2}/\d{2,4}\b`,
      String.raw`(?:\bv|\bversi[oó]n\s+|\bversion\s+|@)\d{1,4}(?:\.\d{1,4}){1,3}\b`,
    ]);
  });

  it('los patrones por defecto compilan y no se consideran ReDoS', () => {
    expect(
      problems({ ...minimal(), pii: { protectedPatterns: [...DEFAULT_PROTECTED_PATTERNS] } }),
    ).toEqual([]);
    for (const p of DEFAULT_PROTECTED_PATTERNS) expect(() => new RegExp(p, 'gu')).not.toThrow();
  });
});

describe('retrieval.budget { min, max }', () => {
  it('un número suelto se lee como max (compatibilidad); el objeto admite min y max', () => {
    const config = ProjectConfigSchema.parse({
      ...minimal(),
      retrieval: { budget: { bug: 4, test_case: { min: 2, max: 4 }, business_rule: { min: 2 } } },
    });
    expect(config.retrieval.budget).toEqual({
      bug: { max: 4 },
      test_case: { min: 2, max: 4 },
      business_rule: { min: 2 },
    });
  });

  it('rechaza min > max y una suma de min mayor que topK', () => {
    const error = configError(() =>
      parseOrThrow(
        ProjectConfigSchema,
        {
          ...minimal(),
          retrieval: { topK: 3, budget: { bug: { min: 3, max: 1 } } },
        },
        'x',
      ),
    );
    expect(error.issues).toContain('retrieval.budget.bug: min no puede ser mayor que max');
    const sum = configError(() =>
      parseOrThrow(
        ProjectConfigSchema,
        {
          ...minimal(),
          retrieval: { topK: 3, budget: { bug: { min: 2 }, test_case: { min: 2 } } },
        },
        'x',
      ),
    );
    expect(sum.issues).toEqual(['retrieval.budget: la suma de los min (4) supera topK (3)']);
  });

  it('la suma de min igual a topK es válida', () => {
    expect(() =>
      ProjectConfigSchema.parse({
        ...minimal(),
        retrieval: { topK: 4, budget: { bug: { min: 2 }, test_case: { min: 2 } } },
      }),
    ).not.toThrow();
  });
});

describe('reglas entre campos y por perfil', () => {
  const withVoyage = (overrides: Partial<ProjectConfigInput> = {}): ProjectConfigInput => ({
    ...minimal(),
    embedder: { provider: 'voyage' },
    dataPolicy: { externalProviders: { allowedSources: ['stories'] } },
    ...overrides,
  });

  it('el proyecto mínimo es válido en todos los perfiles', () => {
    for (const p of PROFILES) expect(problems(minimal(), p)).toEqual([]);
  });

  it('detecta IDs de fuente duplicados y fuentes inexistentes en allowedSources', () => {
    const input = minimal();
    expect(
      problems({
        ...input,
        sources: [...input.sources, ...input.sources],
        dataPolicy: { externalProviders: { allowedSources: ['nope'] } },
      }),
    ).toEqual([
      "sources[1].id: ID de fuente duplicado 'stories'",
      "dataPolicy.externalProviders.allowedSources[0]: la fuente 'nope' no existe en sources",
    ]);
  });

  it.each(PROFILES)('una fuente real nunca puede ir a un proveedor externo (perfil %s)', (p) => {
    const input = withVoyage();
    const real = { ...input, sources: [{ ...input.sources[0], classification: 'real' }] };
    expect(problems(real, p)).toContainEqual(
      expect.stringMatching(
        /^dataPolicy\.externalProviders\.allowedSources\[0\]: la fuente 'stories' es real/,
      ),
    );
  });

  it('con un proveedor externo, toda fuente habilitada debe estar autorizada', () => {
    expect(problems(withVoyage({ dataPolicy: undefined }))).toEqual([
      "sources[0].id: la fuente 'stories' no está en dataPolicy.externalProviders.allowedSources, pero el proyecto usa proveedores externos (embedder voyage)",
    ]);
    const input = withVoyage({ dataPolicy: undefined });
    const disabled = { ...input, sources: [{ ...input.sources[0], enabled: false }] };
    expect(problems(disabled)).toEqual([]);
  });

  it('el LLM de Anthropic y el reranker de Voyage también son proveedores externos', () => {
    const parsed = ProjectConfigSchema.parse({
      ...minimal(),
      llm: { provider: 'anthropic' },
      retrieval: { rerank: { enabled: true } },
    });
    expect(externalProviders(parsed)).toEqual(['llm anthropic', 'reranker voyage']);
    expect(parsed.llm).toEqual({
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      bulkModel: 'claude-haiku-5-5',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
    });
  });

  it('prod exige PII en todas las fuentes y prohíbe enviarlas sin enmascarar', () => {
    const input = withVoyage();
    const noPii = { ...input, sources: [{ ...input.sources[0], pii: { enabled: false } }] };
    expect(problems(noPii, 'dev')).toEqual([]);
    expect(problems(noPii, 'prod')).toEqual([
      "dataPolicy.externalProviders.allowedSources[0]: en prod, la fuente 'stories' no puede enviarse a un proveedor externo sin enmascarar PII",
      'sources[0].pii.enabled: el enmascarado de PII es obligatorio en el perfil prod',
    ]);
  });

  it('prod prohíbe los fakes', () => {
    const fakes = {
      ...minimal(),
      embedder: { provider: 'fake' },
      llm: { provider: 'fake' },
      retrieval: { rerank: { enabled: true, provider: 'fake' } },
    };
    expect(problems(fakes, 'ci')).toEqual([]);
    expect(problems(fakes, 'prod')).toEqual([
      'embedder.provider: fake no se permite en prod',
      'llm.provider: fake no se permite en prod',
      'retrieval.rerank.provider: fake no se permite en prod',
    ]);
  });

  it('valida las dimensiones contra el catálogo de Voyage y el límite de pgvector', () => {
    const invalid = configError(() =>
      parseOrThrow(
        ProjectConfigSchema,
        withVoyage({ embedder: { provider: 'voyage', dimensions: 300 as never } }),
        'x',
      ),
    );
    expect(invalid.issues).toEqual([
      'embedder.dimensions: Opción inválida: se esperaba una de 256|512|1024|2048',
    ]);
    expect(problems(withVoyage({ embedder: { provider: 'voyage', dimensions: 2048 } }))).toEqual([
      'embedder.dimensions: pgvector indexa con HNSW hasta 2000 dimensiones con el tipo vector; usa como mucho 2000 (halfvec se decidirá en la etapa 5)',
    ]);
    for (const dimensions of [256, 512, 1024] as const) {
      for (const model of ['voyage-4', 'voyage-4-lite', 'voyage-4-large'] as const) {
        expect(
          problems(withVoyage({ embedder: { provider: 'voyage', model, dimensions } })),
        ).toEqual([]);
      }
    }
    const local = minimal();
    expect(
      problems({ ...local, embedder: { ...local.embedder, dimensions: 3072 } as never }),
    ).toEqual([expect.stringMatching(/^embedder\.dimensions: pgvector indexa/)]);
  });

  it('contextualizar exige un llm y el solape debe ser menor que maxTokens', () => {
    expect(
      problems({
        ...minimal(),
        chunking: {
          bug: { contextualize: true },
          test_case: { maxTokens: 100, overlapTokens: 100 },
        },
      }),
    ).toEqual([
      'chunking.bug.contextualize: requiere configurar un llm',
      'chunking.test_case.overlapTokens: debe ser menor que maxTokens',
    ]);
    expect(
      problems({
        ...minimal(),
        llm: { provider: 'fake' },
        chunking: { bug: { contextualize: true } },
      }),
    ).toEqual([]);
    expect(ProjectConfigSchema.parse(minimal()).contextualization).toEqual({
      maxCallsPerRun: 500,
      concurrency: 4,
      cacheDir: '.qakb-cache',
    });
  });

  it('candidates >= topK y el origen de e2e.baseUrl en la allowlist', () => {
    expect(
      problems({
        ...minimal(),
        retrieval: { topK: 20, candidates: 10 },
        e2e: { baseUrl: 'https://banco.example.com/app', allowlist: ['http://localhost:4173'] },
      }),
    ).toEqual([
      'retrieval.candidates: debe ser mayor o igual que retrieval.topK',
      'e2e.baseUrl: su origen debe estar en e2e.allowlist',
    ]);
  });
});

describe('interpolateEnv', () => {
  it('sustituye ${VAR}, respeta $${VAR} y señala la ruta de las ausentes', () => {
    const result = interpolateEnv(
      { a: 'x-${HOST}-y', list: ['${MISSING}', 3, null], keep: '$${HOST}' },
      { HOST: 'localhost' },
    );
    expect(result.value).toEqual({
      a: 'x-localhost-y',
      list: ['${MISSING}', 3, null],
      keep: '${HOST}',
    });
    expect(result.issues).toEqual(['list[0]: la variable de entorno MISSING no está definida']);
  });
});

describe('loadProjectConfig', () => {
  const yamlOf = (extra = '') => `id: tmp
name: Temporal
sources:
  - id: stories
    type: user_story
    classification: synthetic
    connector: { kind: filesystem, path: corpus }
embedder: { provider: local, baseUrl: '\${EMBED_URL}', model: m, dimensions: 768 }
${extra}`;

  it('interpola variables y devuelve la configuración congelada', () => {
    writeProject('tmp', yamlOf());
    const loaded = loadProjectConfig({
      projectId: 'tmp',
      projectsDir: tmp,
      profile: 'prod',
      env: { EMBED_URL: 'http://tei:8080' },
    });
    expect(loaded.config.embedder).toMatchObject({ baseUrl: 'http://tei:8080' });
    expect(loaded.profile).toBe('prod');
    expect(Object.isFrozen(loaded.config)).toBe(true);
  });

  it('una variable ausente indica la ruta exacta', () => {
    writeProject('tmp', yamlOf());
    const error = configError(() =>
      loadProjectConfig({ projectId: 'tmp', projectsDir: tmp, profile: 'dev', env: {} }),
    );
    expect(error.issues).toEqual([
      'embedder.baseUrl: la variable de entorno EMBED_URL no está definida',
    ]);
    expect(error.message).toContain('Configuración inválida en');
  });

  it('no incluye valores interpolados en los mensajes (no filtra secretos)', () => {
    writeProject('tmp', yamlOf());
    const error = configError(() =>
      loadProjectConfig({
        projectId: 'tmp',
        projectsDir: tmp,
        profile: 'dev',
        env: { EMBED_URL: 'ftp://user:S3cret0@host' },
      }),
    );
    expect(error.issues).toEqual(['embedder.baseUrl: debe ser una URL http(s)']);
    expect(error.message).not.toContain('S3cret0');
  });

  it('el id debe coincidir con la carpeta', () => {
    writeProject('otro', yamlOf());
    const error = configError(() =>
      loadProjectConfig({
        projectId: 'otro',
        projectsDir: tmp,
        profile: 'dev',
        env: { EMBED_URL: 'http://tei:8080' },
      }),
    );
    expect(error.issues).toEqual(["id: debe coincidir con el nombre de la carpeta ('otro')"]);
  });

  it('un YAML mal formado indica línea y columna', () => {
    writeProject('roto', 'id: roto\nname: [sin cerrar\n');
    const error = configError(() =>
      loadProjectConfig({ projectId: 'roto', projectsDir: tmp, profile: 'dev' }),
    );
    expect(error.issues[0]).toMatch(/^\(yaml\) línea \d+, columna \d+: /);
  });

  it('falla si el proyecto no existe o el ID no es seguro', () => {
    expect(() =>
      loadProjectConfig({ projectId: 'no-existe', projectsDir: tmp, profile: 'dev' }),
    ).toThrowError(expect.objectContaining({ code: ErrorCode.ProjectNotFound }));
    expect(() =>
      loadProjectConfig({ projectId: '../demo-bank', projectsDir: tmp, profile: 'dev' }),
    ).toThrowError(expect.objectContaining({ code: ErrorCode.InvalidArgument }));
  });
});
