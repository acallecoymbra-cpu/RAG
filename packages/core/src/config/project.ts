import * as z from 'zod';

import { ProjectIdSchema, SourceTypeSchema } from '../domain/types.js';
import type { Profile } from '../env.js';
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

const SourceSchema = z
  .strictObject({
    id: SlugSchema.meta({ description: 'ID único de la fuente dentro del proyecto.' }),
    type: SourceTypeSchema,
    classification: z.enum(['synthetic', 'real']).meta({
      description:
        'synthetic: datos inventados. real: datos de un sistema real; nunca se envían a proveedores externos.',
    }),
    connector: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('filesystem'),
        path: z.string().min(1).meta({ description: 'Ruta relativa a la carpeta del proyecto.' }),
        include: z.array(z.string().min(1)).min(1).default(['**/*']),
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

const VoyageEmbedderSchema = z.strictObject({
  provider: z.literal('voyage'),
  model: z
    .enum(Object.keys(KNOWN_EMBEDDING_MODELS) as [VoyageModel, ...VoyageModel[]])
    .default('voyage-4'),
  dimensions: z.literal(VOYAGE_DIMENSIONS).default(1024).meta({
    description: 'Voyage 4 admite 256, 512, 1024 o 2048; pgvector indexa hasta 2000.',
  }),
  apiKeyEnv: EnvVarNameSchema.default('VOYAGE_API_KEY'),
});

const OpenAiEmbedderSchema = z.strictObject({
  provider: z.literal('openai'),
  model: z.string().min(1),
  dimensions: z.int().positive(),
  apiKeyEnv: EnvVarNameSchema.default('OPENAI_API_KEY'),
});

const LocalEmbedderSchema = z.strictObject({
  provider: z.literal('local'),
  baseUrl: HttpUrlSchema.meta({ description: 'Servidor compatible (TEI u Ollama).' }),
  model: z.string().min(1),
  dimensions: z.int().positive(),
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

const RetrievalSchema = z.strictObject({
  topK: z.int().min(1).max(100).default(10),
  candidates: z
    .int()
    .min(1)
    .max(500)
    .default(50)
    .meta({ description: 'Candidatos por búsqueda (vectorial y léxica) antes de fusionar.' }),
  rrfK: z.int().min(1).default(60).meta({ description: 'Constante k de Reciprocal Rank Fusion.' }),
  rerank: z
    .strictObject({
      enabled: z.boolean().default(false),
      provider: z.enum(['voyage', 'fake']).default('voyage'),
      model: z.string().min(1).optional().meta({
        description:
          'Modelo de rerank; el adaptador (etapa 6) verifica y fija el valor por defecto.',
      }),
    })
    .default({ enabled: false, provider: 'voyage' }),
  budget: z
    .partialRecord(SourceTypeSchema, z.int().nonnegative())
    .default({})
    .meta({ description: 'Máximo de fragmentos por tipo de fuente en el resultado.' }),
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
      })
      .default({ kind: 'pgvector', databaseUrlEnv: 'DATABASE_URL' }),
    retrieval: RetrievalSchema.default({
      topK: 10,
      candidates: 50,
      rrfK: 60,
      rerank: { enabled: false, provider: 'voyage' },
      budget: {},
    }),
    llm: LlmSchema.optional().meta({
      description: 'LLM para contextualización. Si se omite, no se usa ningún LLM.',
    }),
    e2e: E2eSchema.optional(),
    integrations: IntegrationsSchema.optional(),
    dataPolicy: DataPolicySchema.default({ externalProviders: { allowedSources: [] } }),
  })
  .meta({ title: 'QA Knowledge Agent: project.yaml' });

export type ProjectConfig = z.output<typeof ProjectConfigSchema>;
export type ProjectConfigInput = z.input<typeof ProjectConfigSchema>;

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

  if (config.retrieval.candidates < config.retrieval.topK) {
    at(['retrieval', 'candidates'], 'debe ser mayor o igual que retrieval.topK');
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
