import Anthropic from '@anthropic-ai/sdk';
import {
  ConfigError,
  ExternalServiceError,
  type LlmClient,
  type LlmRequest,
  type LlmResponse,
} from '@qakb/core';
import * as z from 'zod';

const PROVIDER = 'anthropic';

export interface AnthropicLlmClientOptions {
  /** Modelo por defecto si la petición no indica uno. */
  readonly model: string;
  /** Clave de API. Se obtiene del entorno (`llm.apiKeyEnv`); nunca de project.yaml. */
  readonly apiKey: string;
  /** Timeout por intento, en milisegundos. Por defecto, 60 000. */
  readonly timeoutMs?: number;
  /**
   * Reintentos del SDK (408, 409, 429, 5xx y errores de red) con backoff exponencial
   * (0,5 s → 8 s) y jitter de hasta el 25 %, respetando `retry-after`. Por defecto, 3.
   */
  readonly maxRetries?: number;
  /** `fetch` alternativo (tests). */
  readonly fetch?: typeof fetch;
  /** URL base alternativa (tests o proxy corporativo). */
  readonly baseURL?: string;
}

/** Forma mínima de la respuesta que usamos, validada en la frontera (CLAUDE.md §5). */
const ResponseSchema = z.object({
  model: z.string(),
  content: z.array(z.looseObject({ type: z.string(), text: z.string().optional() })),
  stop_reason: z.string().nullable(),
  usage: z.looseObject({ input_tokens: z.number(), output_tokens: z.number() }),
});

const STOP_REASONS = new Set(['end_turn', 'max_tokens', 'stop_sequence', 'refusal']);

/** Convierte un error del SDK en `ExternalServiceError` sin incluir el contenido de la petición. */
function toExternalError(error: unknown): ExternalServiceError {
  if (error instanceof Anthropic.APIConnectionTimeoutError) {
    return new ExternalServiceError(PROVIDER, 'timeout de conexión', {
      retryable: true,
      cause: error,
    });
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return new ExternalServiceError(PROVIDER, 'error de conexión', {
      retryable: true,
      cause: error,
    });
  }
  if (error instanceof Anthropic.AuthenticationError) {
    return new ExternalServiceError(PROVIDER, 'clave de API inválida (401)', {
      status: 401,
      retryable: false,
      cause: error,
    });
  }
  if (error instanceof Anthropic.RateLimitError) {
    return new ExternalServiceError(PROVIDER, 'límite de peticiones (429)', {
      status: 429,
      retryable: true,
      cause: error,
    });
  }
  if (error instanceof Anthropic.BadRequestError) {
    return new ExternalServiceError(PROVIDER, 'petición inválida (400)', {
      status: 400,
      retryable: false,
      cause: error,
    });
  }
  if (error instanceof Anthropic.APIError) {
    const status = error.status;
    const retryable = status === undefined || status === 408 || status === 409 || status >= 500;
    return new ExternalServiceError(PROVIDER, `error de la API (${status ?? 'sin estado'})`, {
      ...(status !== undefined ? { status } : {}),
      retryable,
      cause: error,
    });
  }
  return new ExternalServiceError(PROVIDER, 'respuesta inesperada', {
    retryable: false,
    cause: error,
  });
}

/**
 * Adaptador `LlmClient` para la Messages API de Anthropic (`@anthropic-ai/sdk`).
 *
 * - Timeout por intento, reintentos con backoff exponencial y jitter (los del SDK) y cancelación con
 *   `AbortSignal`. El límite de concurrencia lo aplica quien llama (por ejemplo, el contextualizador).
 * - Sin `temperature` (los modelos actuales la rechazan) ni configuración de `thinking`: se usa el
 *   valor por defecto del modelo y, si se pide, `output_config.effort`.
 * - Los errores salen como `ExternalServiceError` (con `retryable`), sin texto de la petición.
 */
export class AnthropicLlmClient implements LlmClient {
  private readonly client: Anthropic;
  private readonly model: string;

  constructor(options: AnthropicLlmClientOptions) {
    this.model = options.model;
    this.client = new Anthropic({
      apiKey: options.apiKey,
      timeout: options.timeoutMs ?? 60_000,
      maxRetries: options.maxRetries ?? 3,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.baseURL ? { baseURL: options.baseURL } : {}),
    });
  }

  async complete(request: LlmRequest): Promise<LlmResponse> {
    let raw: unknown;
    try {
      raw = await this.client.messages.create(
        {
          model: request.model ?? this.model,
          max_tokens: request.maxTokens,
          ...(request.system ? { system: request.system } : {}),
          messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
          ...(request.effort ? { output_config: { effort: request.effort } } : {}),
        },
        request.signal ? { signal: request.signal } : undefined,
      );
    } catch (error) {
      if (error instanceof Anthropic.APIUserAbortError) throw error;
      throw toExternalError(error);
    }

    const parsed = ResponseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new ExternalServiceError(PROVIDER, 'la respuesta no tiene la forma esperada', {
        retryable: false,
      });
    }
    const response = parsed.data;
    const stop = response.stop_reason ?? 'other';
    return {
      text: response.content
        .filter((b) => b.type === 'text')
        .map((b) => b.text ?? '')
        .join(''),
      model: response.model,
      usage: {
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      },
      stopReason: STOP_REASONS.has(stop) ? (stop as LlmResponse['stopReason']) : 'other',
    };
  }
}

/**
 * Construye el `LlmClient` de un proyecto. La clave se lee de la variable de entorno indicada en
 * `llm.apiKeyEnv`; si falta, `ConfigError` con el NOMBRE de la variable (nunca un valor).
 */
export function createAnthropicLlmClient(
  config: { model: string; bulkModel: string; apiKeyEnv: string },
  env: Readonly<Record<string, string | undefined>>,
  purpose: 'default' | 'bulk' = 'default',
  overrides: Omit<AnthropicLlmClientOptions, 'model' | 'apiKey'> = {},
): AnthropicLlmClient {
  const apiKey = env[config.apiKeyEnv];
  if (!apiKey) {
    const issue = `${config.apiKeyEnv}: es obligatoria para usar el LLM de Anthropic`;
    throw new ConfigError(`Configuración de entorno inválida:\n  - ${issue}`, [issue]);
  }
  return new AnthropicLlmClient({
    ...overrides,
    apiKey,
    model: purpose === 'bulk' ? config.bulkModel : config.model,
  });
}
