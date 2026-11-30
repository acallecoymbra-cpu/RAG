/**
 * Límite de llamadas concurrentes y timeout por herramienta (etapa 7).
 *
 * Una llamada espera turno en una cola FIFO. El timeout cuenta DESDE QUE LLEGA (incluye la espera):
 * para el cliente, lo que importa es cuánto tarda la respuesta.
 */

/** La llamada superó el tiempo máximo o el cliente la canceló. */
export class ToolAbortedError extends Error {
  readonly reason: 'timeout' | 'cancelled';

  constructor(reason: 'timeout' | 'cancelled') {
    super(reason === 'timeout' ? 'tiempo máximo superado' : 'cancelada por el cliente');
    this.name = 'ToolAbortedError';
    this.reason = reason;
  }
}

/** Semáforo con cola FIFO. `acquire` devuelve la función que libera la plaza. */
export class Semaphore {
  private active = 0;
  private readonly queue: (() => void)[] = [];

  readonly max: number;

  constructor(max: number) {
    if (!Number.isInteger(max) || max < 1) throw new RangeError('max debe ser un entero ≥ 1');
    this.max = max;
  }

  /** Llamadas en curso (para tests y diagnóstico). */
  get running(): number {
    return this.active;
  }

  /** Llamadas esperando turno. */
  get waiting(): number {
    return this.queue.length;
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    };
    if (this.active < this.max) {
      this.active++;
      return Promise.resolve(release);
    }
    return new Promise((resolve, reject) => {
      const grant = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve(release);
      };
      const onAbort = () => {
        const i = this.queue.indexOf(grant);
        if (i >= 0) this.queue.splice(i, 1);
        reject(abortReason(signal));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.queue.push(grant);
    });
  }
}

function abortReason(signal: AbortSignal | undefined): Error {
  const r: unknown = signal?.reason;
  return r instanceof ToolAbortedError ? r : new ToolAbortedError('cancelled');
}

/**
 * Ejecuta `work` con una plaza del semáforo y un tiempo máximo. `work` recibe una señal que se
 * aborta por timeout o por cancelación del cliente; además, la promesa se rechaza en ese momento
 * aunque `work` ignore la señal (una consulta SQL no se puede interrumpir desde aquí).
 */
export async function runLimited<T>(
  semaphore: Semaphore,
  timeoutMs: number,
  clientSignal: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new ToolAbortedError('timeout')), timeoutMs);
  timer.unref?.();
  const onClientAbort = () => controller.abort(new ToolAbortedError('cancelled'));
  if (clientSignal?.aborted) onClientAbort();
  else clientSignal?.addEventListener('abort', onClientAbort, { once: true });
  const signal = controller.signal;
  try {
    const release = await semaphore.acquire(signal);
    try {
      return await new Promise<T>((resolve, reject) => {
        if (signal.aborted) {
          reject(abortReason(signal));
          return;
        }
        signal.addEventListener('abort', () => reject(abortReason(signal)), { once: true });
        work(signal).then(resolve, reject);
      });
    } finally {
      release();
    }
  } finally {
    clearTimeout(timer);
    clientSignal?.removeEventListener('abort', onClientAbort);
  }
}
