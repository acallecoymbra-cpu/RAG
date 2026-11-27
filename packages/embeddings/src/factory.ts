import { ConfigError, type Embedder, type ProjectConfig } from '@qakb/core';
import { FakeEmbedder } from '@qakb/core/testing';

import { createOpenAiCompatibleEmbedder, createVoyageEmbedder } from './embedders.js';
import type { HttpOptions } from './http.js';

type Env = Readonly<Record<string, string | undefined>>;

function requireKey(envName: string, env: Env): string {
  const value = env[envName];
  if (!value) {
    const issue = `${envName}: es obligatoria para el embedder configurado`;
    throw new ConfigError(`Configuración de entorno inválida:\n  - ${issue}`, [issue]);
  }
  return value;
}

/**
 * Construye el embedder de un proyecto. Las claves se leen de las variables indicadas en
 * `embedder.apiKeyEnv`; si faltan, `ConfigError` con el NOMBRE de la variable.
 */
export function createEmbedder(
  config: ProjectConfig['embedder'],
  env: Env,
  http: HttpOptions = {},
): Embedder {
  switch (config.provider) {
    case 'voyage':
      return createVoyageEmbedder({
        ...http,
        apiKey: requireKey(config.apiKeyEnv, env),
        model: config.model,
        dimensions: config.dimensions,
        ...(config.requestsPerMinute ? { requestsPerMinute: config.requestsPerMinute } : {}),
        ...(config.concurrency ? { concurrency: config.concurrency } : {}),
      });
    case 'openai':
      return createOpenAiCompatibleEmbedder({
        ...http,
        provider: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: requireKey(config.apiKeyEnv, env),
        model: config.model,
        dimensions: config.dimensions,
        maxTexts: 2048,
        sendDimensions: config.model.startsWith('text-embedding-3'),
        ...(config.requestsPerMinute ? { requestsPerMinute: config.requestsPerMinute } : {}),
        ...(config.concurrency ? { concurrency: config.concurrency } : {}),
      });
    case 'local':
      return createOpenAiCompatibleEmbedder({
        ...http,
        provider: 'local',
        baseUrl: `${config.baseUrl.replace(/\/+$/, '')}/v1`,
        ...(config.apiKeyEnv ? { apiKey: requireKey(config.apiKeyEnv, env) } : {}),
        model: config.model,
        dimensions: config.dimensions,
        maxTexts: config.batchSize ?? 32,
        sendDimensions: false,
        ...(config.requestsPerMinute ? { requestsPerMinute: config.requestsPerMinute } : {}),
        ...(config.concurrency ? { concurrency: config.concurrency } : {}),
      });
    case 'fake':
      return new FakeEmbedder({ dimensions: config.dimensions });
  }
}

/**
 * Identificador del modelo configurado sin crear el embedder (no necesita claves). Coincide con
 * el `modelId` del embedder que construye `createEmbedder`.
 */
export function embedderModelId(config: ProjectConfig['embedder']): string {
  switch (config.provider) {
    case 'voyage':
    case 'openai':
    case 'local':
      return `${config.provider}:${config.model}@${config.dimensions}`;
    case 'fake':
      return `fake:hash@${config.dimensions}`;
  }
}
