import { describe, expect, it } from 'vitest';

import { Semaphore, ToolAbortedError, runLimited } from './limits.js';

const deferred = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

describe('Semaphore', () => {
  it('no supera el máximo y atiende la cola en orden FIFO', async () => {
    const sem = new Semaphore(2);
    const order: number[] = [];
    const releases = await Promise.all([sem.acquire(), sem.acquire()]);
    expect(sem.running).toBe(2);
    const third = sem.acquire().then((r) => (order.push(3), r));
    const fourth = sem.acquire().then((r) => (order.push(4), r));
    expect(sem.waiting).toBe(2);
    releases[0]?.();
    releases[0]?.(); // liberar dos veces no cuenta doble
    const r3 = await third;
    expect(sem.running).toBe(2);
    expect(sem.waiting).toBe(1);
    releases[1]?.();
    const r4 = await fourth;
    r3();
    r4();
    expect(order).toEqual([3, 4]);
    expect(sem.running).toBe(0);
  });

  it('una espera cancelada sale de la cola', async () => {
    const sem = new Semaphore(1);
    const release = await sem.acquire();
    const controller = new AbortController();
    const waiting = sem.acquire(controller.signal);
    controller.abort(new ToolAbortedError('timeout'));
    await expect(waiting).rejects.toMatchObject({ reason: 'timeout' });
    expect(sem.waiting).toBe(0);
    release();
    expect(sem.running).toBe(0);
    await expect(sem.acquire(AbortSignal.abort())).rejects.toMatchObject({ reason: 'cancelled' });
  });

  it('rechaza un máximo inválido', () => {
    expect(() => new Semaphore(0)).toThrow(RangeError);
  });
});

describe('runLimited', () => {
  it('limita la concurrencia: con máximo 1, la segunda llamada espera a la primera', async () => {
    const sem = new Semaphore(1);
    const first = deferred<string>();
    let maxRunning = 0;
    const work = (value: Promise<string>) => async () => {
      maxRunning = Math.max(maxRunning, sem.running);
      return value;
    };
    const a = runLimited(sem, 1000, undefined, work(first.promise));
    const b = runLimited(sem, 1000, undefined, work(Promise.resolve('b')));
    expect(sem.waiting).toBe(1);
    first.resolve('a');
    expect(await Promise.all([a, b])).toEqual(['a', 'b']);
    expect(maxRunning).toBe(1);
    expect(sem.running).toBe(0);
  });

  it('timeout: rechaza aunque el trabajo ignore la señal, y la señal queda abortada', async () => {
    const sem = new Semaphore(1);
    let seen: AbortSignal | undefined;
    await expect(
      runLimited(sem, 20, undefined, (s) => {
        seen = s;
        return new Promise(() => undefined);
      }),
    ).rejects.toMatchObject({ reason: 'timeout' });
    expect(seen?.aborted).toBe(true);
    expect(sem.running).toBe(0);
  });

  it('cancelación del cliente, antes o durante la llamada', async () => {
    const sem = new Semaphore(1);
    await expect(
      runLimited(sem, 1000, AbortSignal.abort(), () => Promise.resolve(1)),
    ).rejects.toMatchObject({ reason: 'cancelled' });
    const controller = new AbortController();
    const pending = runLimited(sem, 1000, controller.signal, () => new Promise(() => undefined));
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(ToolAbortedError);
    expect(sem.running).toBe(0);
  });

  it('propaga los errores del trabajo', async () => {
    await expect(
      runLimited(new Semaphore(1), 1000, undefined, () => Promise.reject(new Error('fallo'))),
    ).rejects.toThrow('fallo');
  });
});
