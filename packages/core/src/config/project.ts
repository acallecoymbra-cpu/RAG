import * as z from 'zod';

import {
  BudgetSchema,
  ClassificationSchema,
  ProjectIdSchema,
  SourceTypeSchema,
  budgetMinSum,
} from '../domain/types.js';
import type { IdPattern } from '../domain/ref-ids.js';
import type { Profile } from '../env.js';
import { ConfigError } from '../errors.js';
import { formatIssuePath } from '../validation.js';
import {
  KNOWN_EMBEDDING_MODELS,
  MAX_INDEXABLE_DIMENSIONS,
  VOYAGE_DIMENSIONS,
  type VoyageModel,
} from './embedding-models.js';

/**
 * Esquema de `projects/<id>/project.yaml`.
 *
 * Dos capas:
 * 1. `ProjectConfigSchema`: forma y valores por defecto. Se exporta a JSON Schema
 *    (`projects/_schema/project.schema.json`) para autocompletar el YAML en el editor.
 * 2. `checkProjectRules`: reglas entre campos y por perfil (dev | ci | prod), con la ruta exacta
 *    de cada problema. No son representables en JSON Schema.
 */

const SlugSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]*$/, { error: 'debe ser un slug: minúsculas, dígitos y guiones' });

const HttpUrlSchema = z.url({ protocol: /^https?$/, error: 'debe ser una URL http(s)' });

const EnvVarNameSchema = z
  .string()
  .regex(/^[A-Z_][A-Z0-9_]*$/, { error: 'debe ser un nombre de variable de entorno' })
  .meta({ description: 'Nombre de la variable de entorno que contiene el secreto (no el valor).' });

export const PiiKindSchema = z.enum([
  'email',
  'phone',
  'iban',
  'card',
  'national_id',
  'person_name',
]);

const PiiSchema = z
  .strictObject({
    enabled: z.boolean().default(true).meta({
      description: 'Enmascarar PII antes del chunking. Obligatorio (true) en el perfil prod.',
    }),
    detectors: z.array(PiiKindSchema).min(1).default(PiiKindSchema.options),
  })
  .meta({ description: 'Enmascarado de datos personales de esta fuente.' });

/**
 * Identificadores de QA por defecto (project.yaml `ids.patterns`, ADR 0008): claves de ticket, test
 * case, story o bug (TC-45, US-12, BUG-123) y referencias con almohadilla (#231). Son la única fuente
 * de verdad de "qué es un ID": el enmascarado no los toca y la búsqueda por ID los usa.
 */
export const DEFAULT_ID_PATTERNS: readonly IdPattern[] = [
  { pattern: '\\b[A-Z][A-Z0-9]{1,9}-\\d+\\b' },
  { pattern: '#\\d+\\b' },
];

/**
 * Otros valores del dominio de QA que el enmascarado NUNCA toca y que NO son IDs (ADR 0005): montos,
 * fechas y versiones. Un dato personal solo se respeta si queda ENTERO dentro de una coincidencia de
 * estos patrones o de `ids.patterns`.
 */
export const DEFAULT_PROTECTED_PATTERNS = [
  // Montos con moneda: 5.000 €, 1,250.00 USD, € 30, $15
  '(?:[€$£]\\s?\\d[\\d.,]*|\\b\\d[\\d.,]*\\s?(?:€|EUR|USD|GBP|\\$|£))',
  // Fechas: 2026-11-27, 2026-11-27T10:00:00Z, 27/11/2026
  '\\b\\d{4}-\\d{2}-\\d{2}(?:[T ]\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?Z?)?\\b',
  '\\b\\d{1,2}/\\d{1,2}/\\d{2,4}\\b',
  // Versiones con prefijo explícito: v2.3.1, versión 1.4, version 2.0.0, @1.2.3
  '(?:\\bv|\\bversi[oó]n\\s+|\\bversion\\s+|@)\\d{1,4}(?:\\.\\d{1,4}){1,3}\\b',
] as const;

/** Detecta grupos con cuantificador anidado, la causa típica de ReDoS: `(a+)+`, `(\\w*)*`. */
const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/;

const RegexPatternSchema = z
  .string()
  .min(1)
  .max(300)
  .superRefine((pattern, ctx) => {
    try {
      new RegExp(pattern, 'gu');
    } catch {
      ctx.addIssue({ code: 'custom', message: 'no es una expresión regular válida' });
      return;
    }
    if (NESTED_QUANTIFIER.test(pattern)) {
      ctx.addIssue({
        code: 'custom',
        message: 'contiene un cuantificador anidado (riesgo de ReDoS); simplifica el patrón',
      });
    }
  });

const ProjectPiiSchema = z
  .strictObject({
    protectedPatterns: z
      .array(RegexPatternSchema)
      .default([...DEFAULT_PROTECTED_PATTERNS])
      .meta({
        description:
          'Expresiones regulares de valores de QA que nunca se enmascaran y que no son IDs (montos, fechas, versiones). Los IDs se declaran en ids.patterns y también se protegen. Sustituye a la lista por defecto.',
      }),
    personFields: z.array(z.string().min(1)).default([]).meta({
      description:
        'Campos del front-matter cuyo valor es un nombre de persona (reporter, assignee…). Se enmascaran ahí y en todo el documento.',
    }),
    personLabels: z
      .array(z.string().min(1).max(40))
      .default(['Cliente', 'Titular', 'Customer', 'Account holder'])
      .meta({
        description:
          'Etiquetas tras las que aparece un nombre de persona: «Cliente: Ana Pérez». Los nombres en texto libre sin etiqueta NO se detectan.',
      }),
  })
  .meta({ description: 'Reglas de PII comunes a todas las fuentes del proyecto.' });

const IdPatternSchema = z
  .strictObject({
    pattern: RegexPatternSchema.meta({
      description: 'Expresión regular del ID (sin delimitadores; se compila con los flags gu).',
    }),
    canonical: z.string().min(1).max(100).optional().meta({
      description:
        'Forma canónica con referencias a grupos: con pattern "#(\\d+)\\b" y canonical "BUG-$1", «#231» se indexa y se busca como BUG-231.',
    }),
  })
  .superRefine((value, ctx) => {
    if (value.canonical === undefined) return;
    let groups: number;
    try {
      groups = (new RegExp(`${value.pattern}|`, 'u').exec('')?.length ?? 1) - 1;
    } catch {
      return; // el error de la expresión ya lo informa `pattern`
    }
    for (const ref of value.canonical.matchAll(/\$(\d+)/g)) {
      if (Number(ref[1]) > groups) {
        ctx.addIssue({
          code: 'custom',
          path: ['canonical'],
          message: `usa ${ref[0]} pero el patrón tiene ${groups} grupo(s) de captura`,
        });
      }
    }
  })
  .meta({ description: 'Patrón de identificador de QA.' });

const IdsSchema = z
  .strictObject({
    patterns: z
      .array(IdPatternSchema)
      .min(1)
      .default([...DEFAULT_ID_PATTERNS])
      .meta({
        description:
          'Qué es un ID en este proyecto (TC-45, US-8, #231…). Única fuente de verdad: el enmascarado no los toca, la indexación los guarda por fragmento y la búsqueda por ID los usa. Sustituye a la lista por defecto.',
      }),
  })
  .meta({ description: 'Identificadores de QA del proyecto.' });

const FieldMappingSchema = z.strictObject({
  externalId: z.string().min(1).default('id').meta({
    description: 'Campo con el ID externo; si falta, se usa la ruta relativa del archivo.',
  }),
  title: z.string().min(1).default('title').meta({
    description: 'Campo con el título; si falta, el primer encabezado # o el nombre del archivo.',
  }),
  body: z.string().min(1).optional().meta({
    description: 'JSON/YAML: campo con el texto. Si se omite, el texto es el archivo completo.',
  }),
});

const SourceSchema = z
  .strictObject({
    id: SlugSchema.meta({ description: 'ID único de la fuente dentro del proyecto.' }),
    type: SourceTypeSchema,
    classification: ClassificationSchema.meta({
      description:
        'synthetic: datos inventados. real: datos de un sistema real; nunca se envían a proveedores externos.',
    }),
    connector: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('filesystem').meta({
          description: 'Markdown con front-matter YAML (.md), JSON (.json) o YAML (.yaml/.yml).',
        }),
        path: z.string().min(1).meta({ description: 'Ruta relativa a la carpeta del proyecto.' }),
        include: z.array(z.string().min(1)).min(1).default(['**/*.md']),
        fields: FieldMappingSchema.default({ externalId: 'id', title: 'title' }),
      }),
      z.strictObject({
        kind: z.literal('typescript-tests').meta({
          description:
            'Tests de Playwright/Vitest: un documento por test, extraído con el AST de TypeScript.',
        }),
        path: z.string().min(1),
        include: z.array(z.string().min(1)).min(1).default(['**/*.spec.ts']),
      }),
    ]),
    enabled: z.boolean().default(true),
    pii: PiiSchema.default({ enabled: true, detectors: PiiKindSchema.options }),
  })
  .meta({ description: 'Fuente de conocimiento.' });

const ChunkingSchema = z.strictObject({
  strategy: z.enum(['structural', 'fixed']).default('structural'),
  maxTokens: z.int().min(64).max(8000).default(512),
  overlapTokens: z.int().min(0).max(1000).default(64),
  contextualize: z
    .boolean()
    .default(false)
    .meta({ description: 'Contextualizar cada fragmento con el LLM (tiene coste).' }),
});

const ContextualizationSchema = z
  .strictObject({
    maxCallsPerRun: z.int().min(0).max(100_000).default(500).meta({
      description:
        'Máximo de llamadas al LLM por ejecución. Al agotarse, el resto de fragmentos sigue sin contexto (se informa).',
    }),
    concurrency: z.int().min(1).max(32).default(4),
    cacheDir: z
      .string()
      .min(1)
      .default('.qakb-cache')
      .meta({ description: 'Carpeta de la caché persistente (relativa al directorio actual).' }),
  })
  .meta({ description: 'Contextualización de fragmentos con el LLM (coste y caché).' });

const RateLimitFields = {
  requestsPerMinute: z.int().positive().optional().meta({
    description: 'Límite de peticiones por minuto al proveedor (sin límite si se omite).',
  }),
  concurrency: z
    .int()
    .min(1)
    .max(16)
    .optional()
    .meta({ description: 'Peticiones simultáneas (por defecto, 2).' }),
};

const VoyageEmbedderSchema = z.strictObject({
  provider: z.literal('voyage'),
  model: z
    .enum(Object.keys(KNOWN_EMBEDDING_MODELS) as [VoyageModel, ...VoyageModel[]])
    .default('voyage-4'),
  dimensions: z.literal(VOYAGE_DIMENSIONS).default(1024).meta({
    description: 'Voyage 4 admite 256, 512, 1024 o 2048; pgvector indexa hasta 2000.',
  }),
  apiKeyEnv: EnvVarNameSchema.default('VOYAGE_API_KEY'),
  ...RateLimitFields,
});

const OpenAiEmbedderSchema = z.strictObject({
  provider: z.literal('openai'),
  model: z.string().min(1),
  dimensions: z.int().positive(),
  apiKeyEnv: EnvVarNameSchema.default('OPENAI_API_KEY'),
  ...RateLimitFields,
});

const LocalEmbedderSchema = z.strictObject({
  provider: z.literal('local'),
  baseUrl: HttpUrlSchema.meta({
    description: 'Servidor con /v1/embeddings compatible con OpenAI (TEI u Ollama).',
  }),
  model: z.string().min(1),
  dimensions: z.int().positive(),
  apiKeyEnv: EnvVarNameSchema.optional().meta({
    description: 'Variable con la clave, si el servidor la exige (TEI --api-key).',
  }),
  batchSize: z.int().min(1).max(2048).optional().meta({
    description: 'Textos por petición (por defecto, 32: el máximo por defecto de TEI).',
  }),
  ...RateLimitFields,
});

const FakeEmbedderSchema = z.strictObject({
  provider: z.literal('fake'),
  dimensions: z.int().positive().default(1024),
});

const EmbedderSchema = z
  .discriminatedUnion('provider', [
    VoyageEmbedderSchema,
    OpenAiEmbedderSchema,
    LocalEmbedderSchema,
    FakeEmbedderSchema,
  ])
  .meta({ description: 'Modelo de embeddings. voyage y openai son proveedores externos.' });

const LlmSchema = z.discriminatedUnion('provider', [
  z.strictObject({
    provider: z.literal('anthropic'),
    model: z.string().min(1).default('claude-opus-5-5'),
    bulkModel: z
      .string()
      .min(1)
      .default('claude-haiku-5-5')
      .meta({ description: 'Modelo para tareas masivas (contextualización).' }),
    apiKeyEnv: EnvVarNameSchema.default('ANTHROPIC_API_KEY'),
  }),
  z.strictObject({ provider: z.literal('fake') }),
]);

const RetrievalSchema = z
  .strictObject({
    topK: z.int().min(1).max(100).default(10),
    candidates: z
      .int()
      .min(1)
      .max(500)
      .default(50)
      .meta({ description: 'Candidatos por búsqueda (vectorial y léxica) antes de fusionar.' }),
    rrfK: z
      .int()
      .min(1)
      .default(60)
      .meta({ description: 'Constante k de Reciprocal Rank Fusion.' }),
    rerank: z
      .strictObject({
        enabled: z.boolean().default(false),
        provider: z.enum(['voyage', 'tei', 'fake']).default('voyage').meta({
          description:
            'voyage: API de Voyage (proveedor externo). tei: servidor local Text Embeddings Inference (/rerank). fake: determinista, para tests.',
        }),
        model: z.string().min(1).optional().meta({
          description:
            'Modelo de rerank. Voyage: rerank-2.5 por defecto (multilingüe documentado).',
        }),
        baseUrl: HttpUrlSchema.optional().meta({
          description: 'Solo tei: URL del servidor TEI con un modelo de rerank cargado.',
        }),
        apiKeyEnv: EnvVarNameSchema.optional().meta({
          description: 'Variable con la clave (voyage: VOYAGE_API_KEY por defecto).',
        }),
        candidates: z.int().min(1).max(1000).default(30).meta({
          description: 'Cuántos candidatos fusionados se envían al reranker.',
        }),
      })
      .default({ enabled: false, provider: 'voyage', candidates: 30 }),
    queryExpansion: z
      .strictObject({
        enabled: z.boolean().default(false).meta({
          description:
            'Ampliar la consulta léxica con términos del LLM (sinónimos, términos de dominio). Tiene coste; se cachea.',
        }),
        maxTerms: z.int().min(1).max(20).default(8),
      })
      .default({ enabled: false, maxTerms: 8 }),
    maxContextTokens: z.int().min(100).max(200_000).default(6000).meta({
      description: 'Tokens máximos (estimados) del contexto devuelto.',
    }),
    maxChunksPerDocument: z.int().min(1).max(20).default(1).meta({
      description: 'Fragmentos máximos de un mismo documento en el resultado (deduplicación).',
    }),
    budget: BudgetSchema.default({}).meta({
      description:
        'Presupuesto por tipo de fuente: { min, max }. min reserva plazas para ese tipo si tiene candidatos; max es un tope. Un número suelto equivale a { max: n }. La suma de los min no puede superar topK.',
    }),
  })
  .superRefine((r, ctx) => {
    const sum = budgetMinSum(r.budget);
    if (sum > r.topK) {
      ctx.addIssue({
        code: 'custom',
        path: ['budget'],
        message: `la suma de los min (${sum}) supera topK (${r.topK})`,
      });
    }
  });

const E2eSchema = z.strictObject({
  baseUrl: HttpUrlSchema,
  allowlist: z
    .array(HttpUrlSchema)
    .min(1)
    .meta({ description: 'Orígenes permitidos para los tests E2E. Nunca producción.' }),
});

const IntegrationsSchema = z.strictObject({
  tracker: z
    .discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('azure-devops'),
        organizationUrl: HttpUrlSchema,
        project: z.string().min(1),
        tokenEnv: EnvVarNameSchema.default('AZURE_DEVOPS_TOKEN'),
      }),
      z.strictObject({
        kind: z.literal('jira'),
        baseUrl: HttpUrlSchema,
        projectKey: z.string().min(1),
        tokenEnv: EnvVarNameSchema.default('JIRA_TOKEN'),
      }),
    ])
    .optional(),
  ci: z
    .discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('github-actions'),
        repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/, { error: 'debe ser owner/repo' }),
        tokenEnv: EnvVarNameSchema.default('GITHUB_TOKEN'),
      }),
      z.strictObject({
        kind: z.literal('azure-pipelines'),
        organizationUrl: HttpUrlSchema,
        project: z.string().min(1),
        tokenEnv: EnvVarNameSchema.default('AZURE_DEVOPS_TOKEN'),
      }),
      z.strictObject({
        kind: z.literal('jenkins'),
        baseUrl: HttpUrlSchema,
        tokenEnv: EnvVarNameSchema.default('JENKINS_TOKEN'),
      }),
    ])
    .optional(),
});

const DataPolicySchema = z.strictObject({
  externalProviders: z
    .strictObject({
      allowedSources: z.array(SlugSchema).default([]).meta({
        description:
          'IDs de las fuentes cuyo contenido puede enviarse a APIs externas (Voyage, OpenAI, Anthropic). Solo fuentes synthetic.',
      }),
    })
    .default({ allowedSources: [] }),
});

export const ProjectConfigSchema = z
  .strictObject({
    id: ProjectIdSchema.meta({ description: 'Igual al nombre de la carpeta en projects/.' }),
    name: z.string().min(1),
    languages: z
      .array(z.string().regex(/^[a-z]{2}$/, { error: 'debe ser un código ISO 639-1' }))
      .min(1)
      .default(['es']),
    sources: z.array(SourceSchema).min(1),
    chunking: z.partialRecord(SourceTypeSchema, ChunkingSchema).default({}),
    contextualization: ContextualizationSchema.default({
      maxCallsPerRun: 500,
      concurrency: 4,
      cacheDir: '.qakb-cache',
    }),
    embedder: EmbedderSchema.default({
      provider: 'voyage',
      model: 'voyage-4',
      dimensions: 1024,
      apiKeyEnv: 'VOYAGE_API_KEY',
    }),
    store: z
      .strictObject({
        kind: z.literal('pgvector').default('pgvector'),
        databaseUrlEnv: EnvVarNameSchema.default('DATABASE_URL'),
        maxDeleteRatio: z.number().min(0).max(1).default(0.2).meta({
          description:
            'Freno contra borrados masivos: si una ingesta va a eliminar más de esta fracción de los documentos indexados de un tipo de fuente, aborta sin borrar nada (salvo --allow-mass-delete).',
        }),
        deletedDocuments: z.enum(['delete', 'tombstone']).default('delete').meta({
          description:
            'Documentos que desaparecen de la fuente: delete los borra; tombstone los marca como borrados.',
        }),
      })
      .default({
        kind: 'pgvector',
        databaseUrlEnv: 'DATABASE_URL',
        maxDeleteRatio: 0.2,
        deletedDocuments: 'delete',
      }),
    retrieval: RetrievalSchema.default({
      topK: 10,
      candidates: 50,
      rrfK: 60,
      rerank: { enabled: false, provider: 'voyage', candidates: 30 },
      queryExpansion: { enabled: false, maxTerms: 8 },
      maxContextTokens: 6000,
      maxChunksPerDocument: 1,
      budget: {},
    }),
    llm: LlmSchema.optional().meta({
      description: 'LLM para contextualización. Si se omite, no se usa ningún LLM.',
    }),
    e2e: E2eSchema.optional(),
    integrations: IntegrationsSchema.optional(),
    ids: IdsSchema.default({ patterns: [...DEFAULT_ID_PATTERNS] }),
    pii: ProjectPiiSchema.default({
      protectedPatterns: [...DEFAULT_PROTECTED_PATTERNS],
      personFields: [],
      personLabels: ['Cliente', 'Titular', 'Customer', 'Account holder'],
    }),
    dataPolicy: DataPolicySchema.default({ externalProviders: { allowedSources: [] } }),
  })
  .meta({ title: 'QA Knowledge Agent: project.yaml' });

export type ProjectConfig = z.output<typeof ProjectConfigSchema>;
export type ProjectConfigInput = z.input<typeof ProjectConfigSchema>;

/**
 * Patrones que el enmascarado de PII respeta: primero los IDs (`ids.patterns`) y después el resto
 * de valores protegidos (`pii.protectedPatterns`). Con la configuración por defecto la lista es la
 * misma que antes de separar los IDs, así que la versión de las reglas de PII no cambia.
 */
export function maskerProtectedPatterns(config: ProjectConfig): string[] {
  return [...config.ids.patterns.map((p) => p.pattern), ...config.pii.protectedPatterns];
}

/** Proveedores que envían contenido fuera de la máquina. */
export function externalProviders(config: ProjectConfig): string[] {
  const out: string[] = [];
  if (config.embedder.provider === 'voyage' || config.embedder.provider === 'openai') {
    out.push(`embedder ${config.embedder.provider}`);
  }
  if (config.llm?.provider === 'anthropic') out.push('llm anthropic');
  if (config.retrieval.rerank.enabled && config.retrieval.rerank.provider === 'voyage') {
    out.push('reranker voyage');
  }
  return out;
}

/**
 * Reglas entre campos y por perfil. Devuelve una lista de `ruta: mensaje` (vacía si todo está bien).
 *
 * Todos los perfiles:
 * - IDs de fuente únicos; `allowedSources` solo referencia fuentes existentes.
 * - Una fuente `real` nunca puede estar en `allowedSources` (ADR 0001, decisión 2).
 * - Con un proveedor externo, toda fuente habilitada debe estar en `allowedSources`.
 * - Dimensiones del embedder: las admitidas por el modelo y como mucho 2000 (pgvector + HNSW).
 * - `retrieval.candidates >= retrieval.topK`; el origen de `e2e.baseUrl` está en la allowlist.
 *
 * Perfil `prod`, además:
 * - PII habilitada en todas las fuentes.
 * - Una fuente sin enmascarar no puede ir a un proveedor externo.
 * - Prohibidos los fakes (embedder, LLM y reranker).
 */
export function checkProjectRules(config: ProjectConfig, profile: Profile): string[] {
  const issues: string[] = [];
  const at = (path: PropertyKey[], message: string) =>
    issues.push(`${formatIssuePath(path)}: ${message}`);

  const sourceIds = new Map<string, number>();
  config.sources.forEach((source, i) => {
    if (sourceIds.has(source.id)) at(['sources', i, 'id'], `ID de fuente duplicado '${source.id}'`);
    else sourceIds.set(source.id, i);
  });

  const allowed = config.dataPolicy.externalProviders.allowedSources;
  const allowedPath = ['dataPolicy', 'externalProviders', 'allowedSources'];
  allowed.forEach((id, j) => {
    const i = sourceIds.get(id);
    if (i === undefined) {
      at([...allowedPath, j], `la fuente '${id}' no existe en sources`);
      return;
    }
    const source = config.sources[i];
    if (source?.classification === 'real') {
      at(
        [...allowedPath, j],
        `la fuente '${id}' es real: los datos reales nunca se envían a proveedores externos; usa un embedder local`,
      );
    }
    if (profile === 'prod' && source && !source.pii.enabled) {
      at(
        [...allowedPath, j],
        `en prod, la fuente '${id}' no puede enviarse a un proveedor externo sin enmascarar PII`,
      );
    }
  });

  const external = externalProviders(config);
  if (external.length > 0) {
    config.sources.forEach((source, i) => {
      if (source.enabled && !allowed.includes(source.id)) {
        at(
          ['sources', i, 'id'],
          `la fuente '${source.id}' no está en dataPolicy.externalProviders.allowedSources, pero el proyecto usa proveedores externos (${external.join(', ')})`,
        );
      }
    });
  }

  const embedder = config.embedder;
  if (embedder.provider === 'voyage') {
    const spec = KNOWN_EMBEDDING_MODELS[embedder.model];
    if (!(spec.supportedDimensions as readonly number[]).includes(embedder.dimensions)) {
      at(
        ['embedder', 'dimensions'],
        `${embedder.model} solo admite ${spec.supportedDimensions.join(', ')} dimensiones`,
      );
    }
  }
  if (embedder.dimensions > MAX_INDEXABLE_DIMENSIONS) {
    at(
      ['embedder', 'dimensions'],
      `pgvector indexa con HNSW hasta ${MAX_INDEXABLE_DIMENSIONS} dimensiones con el tipo vector; usa como mucho ${MAX_INDEXABLE_DIMENSIONS} (halfvec se decidirá en la etapa 5)`,
    );
  }

  for (const [type, chunking] of Object.entries(config.chunking)) {
    if (chunking.contextualize && !config.llm) {
      at(['chunking', type, 'contextualize'], 'requiere configurar un llm');
    }
    if (chunking.overlapTokens >= chunking.maxTokens) {
      at(['chunking', type, 'overlapTokens'], 'debe ser menor que maxTokens');
    }
  }

  if (config.retrieval.candidates < config.retrieval.topK) {
    at(['retrieval', 'candidates'], 'debe ser mayor o igual que retrieval.topK');
  }
  const rerank = config.retrieval.rerank;
  if (rerank.enabled && rerank.provider === 'tei' && rerank.baseUrl === undefined) {
    at(['retrieval', 'rerank', 'baseUrl'], 'es obligatoria con provider tei');
  }
  if (config.retrieval.queryExpansion.enabled && !config.llm) {
    at(['retrieval', 'queryExpansion', 'enabled'], 'requiere un LLM (bloque llm)');
  }

  if (config.e2e) {
    const origins = config.e2e.allowlist.map((u) => new URL(u).origin);
    if (!origins.includes(new URL(config.e2e.baseUrl).origin)) {
      at(['e2e', 'baseUrl'], 'su origen debe estar en e2e.allowlist');
    }
  }

  if (profile === 'prod') {
    config.sources.forEach((source, i) => {
      if (!source.pii.enabled) {
        at(
          ['sources', i, 'pii', 'enabled'],
          'el enmascarado de PII es obligatorio en el perfil prod',
        );
      }
    });
    if (embedder.provider === 'fake') at(['embedder', 'provider'], 'fake no se permite en prod');
    if (config.llm?.provider === 'fake') at(['llm', 'provider'], 'fake no se permite en prod');
    if (config.retrieval.rerank.enabled && config.retrieval.rerank.provider === 'fake') {
      at(['retrieval', 'rerank', 'provider'], 'fake no se permite en prod');
    }
  }

  return issues;
}

/** Variable de entorno que un proyecto necesita por su configuración, y por qué. */
export interface RequiredSecret {
  readonly env: string;
  /** Ruta del campo de project.yaml que la exige (`embedder.apiKeyEnv`). */
  readonly field: string;
  readonly reason: string;
}

/**
 * Claves que exige la configuración de un proyecto: las del embedder y el LLM externos (y la del
 * embedder local si se declara). Las claves son opcionales en el esquema de entorno; solo son
 * obligatorias si el proyecto usa ese proveedor.
 */
export function requiredSecrets(config: ProjectConfig): RequiredSecret[] {
  const out: RequiredSecret[] = [];
  const e = config.embedder;
  if (e.provider === 'voyage' || e.provider === 'openai') {
    out.push({
      env: e.apiKeyEnv,
      field: 'embedder.apiKeyEnv',
      reason: `embedder.provider es ${e.provider}`,
    });
  } else if (e.provider === 'local' && e.apiKeyEnv) {
    out.push({
      env: e.apiKeyEnv,
      field: 'embedder.apiKeyEnv',
      reason: 'el embedder local declara apiKeyEnv',
    });
  }
  if (config.llm?.provider === 'anthropic') {
    out.push({
      env: config.llm.apiKeyEnv,
      field: 'llm.apiKeyEnv',
      reason: 'llm.provider es anthropic',
    });
  }
  const rerank = config.retrieval.rerank;
  if (rerank.enabled && rerank.provider === 'voyage') {
    out.push({
      env: rerank.apiKeyEnv ?? 'VOYAGE_API_KEY',
      field: 'retrieval.rerank.apiKeyEnv',
      reason: 'retrieval.rerank.provider es voyage',
    });
  } else if (rerank.enabled && rerank.provider === 'tei' && rerank.apiKeyEnv) {
    out.push({
      env: rerank.apiKeyEnv,
      field: 'retrieval.rerank.apiKeyEnv',
      reason: 'el reranker tei declara apiKeyEnv',
    });
  }
  // Una misma variable puede exigirla más de un proveedor (embedder y reranker de Voyage).
  return out.filter((s, i) => out.findIndex((o) => o.env === s.env) === i);
}

/** Variables exigidas por el proyecto que faltan en el entorno (solo nombres, nunca valores). */
export function missingSecrets(
  config: ProjectConfig,
  env: Readonly<Record<string, string | undefined>>,
): RequiredSecret[] {
  return requiredSecrets(config).filter((s) => !env[s.env]);
}

/**
 * Falla con un `ConfigError` claro si falta alguna clave que el proyecto necesita. Se llama al
 * cargar un proyecto para un comando que va a usar los proveedores (ingesta con escritura,
 * búsqueda, contextualización).
 */
export function assertProjectSecrets(
  config: ProjectConfig,
  env: Readonly<Record<string, string | undefined>>,
): void {
  const missing = missingSecrets(config, env);
  if (missing.length === 0) return;
  const issues = missing.map((s) => `${s.env}: es obligatoria porque ${s.reason} (${s.field})`);
  throw new ConfigError(
    [
      `Faltan claves para el proyecto '${config.id}' (defínelas en el entorno o en .env):`,
      ...issues.map((i) => `  - ${i}`),
    ].join('\n'),
    issues,
  );
}
