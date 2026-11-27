import { ExternalServiceError } from '@qakb/core';

/** Opciones de red comunes a los adaptadores HTTP (CLAUDE.md §5). */
export interface HttpOptions {
  /** Timeout por intento, en milisegundos. Por defecto, 60 000. */
  readonly timeoutMs?: number;
  /** Reintentos tras el primer intento. Por defecto, 3. */
  readonly maxRetries?: number;
  /** Peticiones por minuto como máximo (sin límite si se omite). */
  readonly requestsPerMinute?: number;
  /** Peticiones simultáneas. Por defecto, 2. */
  readonly concurrency?: number;
  /** `fetch` alternativo (tests). */
  readonly fetch?: typeof fetch;
  /** Espera alternativa (tests). */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Fuente de azar para el jitter (tests). */
  readonly random?: () => number;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Estados HTTP que se reintentan: timeout, conflicto, límite de peticiones y errores del servidor. */
export const isRetryableStatus = (status: number) =>
  status === 408 || status === 409 || status === 429 || status >= 500;

/**
 * Espera antes del reintento `attempt` (desde 0): `retry-after` si el servidor lo indica; si no,
 * backoff exponencial 0,5 s → 8 s con jitter de hasta el 25 % hacia abajo.
 */
export function backoffMs(
  attempt: number,
  retryAfter: string | null,
  random: () => number,
): number {
  if (retryAfter !== null) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 60_000);
    const date = Date.parse(retryAfter);
    if (!Number.isNaN(date)) return Math.min(Math.max(0, date - Date.now()), 60_000);
  }
  const base = Math.min(500 * 2 ** attempt, 8000);
  return base * (1 - random() * 0.25);
}

/** Limitador de concurrencia: como mucho `limit` tareas a la vez, en orden de llegada. */
export function createLimiter(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: (() => void)[] = [];
  const next = () => {
    active--;
    queue.shift()?.();
  };
  return <T>(task: () => Promise<T>) =>
    new Promise<T>((resolve, reject) => {
      const run = () => {
        active++;
        task().then(resolve, reject).finally(next);
      };
      if (active < limit) run();
      else queue.push(run);
    });
}

/**
 * Limitador de ritmo: separa el inicio de las peticiones al menos `60 000 / rpm` ms.
 * Sencillo y suficiente para respetar un límite de peticiones por minuto.
 */
export function createRateLimiter(
  requestsPerMinute: number | undefined,
  sleep: (ms: number) => Promise<void>,
): () => Promise<void> {
  if (!requestsPerMinute) return () => Promise.resolve();
  const interval = 60_000 / requestsPerMinute;
  let next = 0;
  return async () => {
    const now = Date.now();
    const wait = Math.max(0, next - now);
    next = Math.max(now, next) + interval;
    if (wait > 0) await sleep(wait);
  };
}

export interface JsonClient {
  post(path: string, body: unknown, signal?: AbortSignal): Promise<unknown>;
}

/**
 * Cliente JSON con timeout por intento, reintentos con backoff y jitter (solo para errores
 * reintentables), límite de ritmo y de concurrencia. Los errores salen como `ExternalServiceError`
 * sin el cuerpo de la petición ni de la respuesta (podrían contener datos).
 */
export function createJsonClient(
  provider: string,
  baseUrl: string,
  headers: Readonly<Record<string, string>>,
  options: HttpOptions = {},
): JsonClient {
  const fetchFn = options.fetch ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  const maxRetries = options.maxRetries ?? 3;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const limit = createLimiter(options.concurrency ?? 2);
  const pace = createRateLimiter(options.requestsPerMinute, sleep);
  const root = baseUrl.replace(/\/+$/, '');

  const attempt = async (path: string, body: unknown, signal?: AbortSignal): Promise<unknown> => {
    for (let n = 0; ; n++) {
      signal?.throwIfAborted();
      await pace();
      let response: Response;
      try {
        const timeout = AbortSignal.timeout(timeoutMs);
        response = await fetchFn(`${root}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify(body),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        const timedOut = error instanceof DOMException && error.name === 'TimeoutError';
        if (n < maxRetries) {
          await sleep(backoffMs(n, null, random));
          continue;
        }
        throw new ExternalServiceError(provider, timedOut ? 'timeout' : 'error de conexión', {
          retryable: true,
          cause: error,
        });
      }
      if (response.ok) {
        try {
          return (await response.json()) as unknown;
        } catch (error) {
          throw new ExternalServiceError(provider, 'respuesta que no es JSON', {
            retryable: false,
            cause: error,
          });
        }
      }
      const retryable = isRetryableStatus(response.status);
      if (retryable && n < maxRetries) {
        await response.body?.cancel();
        const retryAfterMs = response.headers.get('retry-after-ms');
        const wait =
          retryAfterMs !== null && Number.isFinite(Number(retryAfterMs))
            ? Number(retryAfterMs)
            : backoffMs(n, response.headers.get('retry-after'), random);
        await sleep(wait);
        continue;
      }
      await response.body?.cancel();
      throw new ExternalServiceError(provider, `error HTTP ${response.status}`, {
        status: response.status,
        retryable,
      });
    }
  };

  return { post: (path, body, signal) => limit(() => attempt(path, body, signal)) };
}
