import { describe, expect, it, vi } from 'vitest';
import { BatchQueue, MAX_BATCH_FILES, type BatchInput, type BatchQueueOptions } from '../src/lib/services/batchQueue';

interface Config {
  mode: string;
  nested: { opacity: number };
}
interface Out {
  name: string;
  bytes: number;
}

const config = (): Config => ({ mode: 'both', nested: { opacity: 22 } });
const inputs = (n: number, size = 1000): BatchInput<string>[] =>
  Array.from({ length: n }, (_, i) => ({ name: `foto-${i + 1}.jpg`, size, source: `src-${i + 1}` }));

/** Promesa controlable desde la prueba. */
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Deja correr las microtareas pendientes. */
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function makeQueue(overrides: Partial<BatchQueueOptions<string, Out, Config>> = {}) {
  const options: BatchQueueOptions<string, Out, Config> = {
    process: async (source) => ({ name: source, bytes: 100 }),
    sizeOf: (result) => result.bytes,
    yieldToUI: async () => undefined,
    ...overrides
  };
  return new BatchQueue<string, Out, Config>(options);
}

describe('BatchQueue: carga y límites', () => {
  it(`acepta como máximo ${MAX_BATCH_FILES} fotos y reporta las rechazadas`, () => {
    const queue = makeQueue();
    expect(queue.add(inputs(30))).toEqual({ accepted: 30, rejected: 0 });
    expect(queue.add(inputs(30))).toEqual({ accepted: 20, rejected: 10 });
    expect(queue.snapshot().total).toBe(MAX_BATCH_FILES);
    expect(queue.add(inputs(3))).toEqual({ accepted: 0, rejected: 3 });
  });

  it('el máximo es 50', () => {
    expect(MAX_BATCH_FILES).toBe(50);
  });

  it('suma el tamaño total seleccionado', () => {
    const queue = makeQueue();
    queue.add([
      { name: 'a.jpg', size: 1_500_000, source: 'a' },
      { name: 'b.png', size: 2_500_000, source: 'b' }
    ]);
    expect(queue.snapshot().selectedBytes).toBe(4_000_000);
  });

  it('no permite añadir fotos tras iniciar, ni iniciar un lote vacío o dos veces', async () => {
    const empty = makeQueue();
    expect(() => empty.start(config())).toThrow(/No hay fotos/);

    const queue = makeQueue();
    queue.add(inputs(1));
    const run = queue.start(config());
    expect(() => queue.add(inputs(1))).toThrow(/iniciado/);
    expect(() => queue.start(config())).toThrow(/ya se inició/);
    await run;
  });
});

describe('BatchQueue: procesamiento secuencial', () => {
  it('procesa una fotografía a la vez y en orden', async () => {
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];
    const queue = makeQueue({
      process: async (source) => {
        active++;
        maxActive = Math.max(maxActive, active);
        order.push(source);
        await tick();
        active--;
        return { name: source, bytes: 10 };
      }
    });
    queue.add(inputs(6));
    await queue.start(config());
    expect(maxActive).toBe(1);
    expect(order).toEqual(['src-1', 'src-2', 'src-3', 'src-4', 'src-5', 'src-6']);
    const snap = queue.snapshot();
    expect(snap.phase).toBe('finished');
    expect(snap.counts.done).toBe(6);
    expect(snap.progress).toBe(1);
  });

  it('actualiza estados y progreso mientras corre', async () => {
    const gates = [deferred(), deferred(), deferred()];
    const queue = makeQueue({
      process: async (source, { index }) => {
        await gates[index].promise;
        return { name: source, bytes: 10 };
      }
    });
    queue.add(inputs(3));
    const run = queue.start(config());
    await tick();
    expect(queue.snapshot().items.map((i) => i.status)).toEqual(['processing', 'pending', 'pending']);
    expect(queue.snapshot().progress).toBe(0);

    gates[0].resolve();
    await tick();
    await tick();
    expect(queue.snapshot().items.map((i) => i.status)).toEqual(['done', 'processing', 'pending']);
    expect(queue.snapshot().progress).toBeCloseTo(1 / 3);

    gates[1].resolve();
    gates[2].resolve();
    await run;
    expect(queue.snapshot().progress).toBe(1);
  });

  it('cede el hilo entre fotos (no tras la última)', async () => {
    const yieldToUI = vi.fn(async () => undefined);
    const queue = makeQueue({ yieldToUI });
    queue.add(inputs(4));
    await queue.start(config());
    expect(yieldToUI).toHaveBeenCalledTimes(3);
  });

  it('el snapshot es una copia: modificarlo no altera la cola', async () => {
    const queue = makeQueue();
    queue.add(inputs(1));
    await queue.start(config());
    const snap = queue.snapshot();
    snap.items[0].status = 'error';
    expect(queue.snapshot().items[0].status).toBe('done');
  });
});

describe('BatchQueue: configuración congelada y preparación única', () => {
  it('copia y congela la configuración al iniciar; los cambios posteriores no la afectan', async () => {
    const seen: Config[] = [];
    const original = config();
    const queue = makeQueue({
      process: async (source, ctx) => {
        seen.push(ctx.config);
        return { name: source, bytes: 1 };
      }
    });
    queue.add(inputs(3));
    const run = queue.start(original);
    original.mode = 'pattern'; // cambio posterior en el editor / preset
    original.nested.opacity = 99;
    await run;
    expect(seen).toHaveLength(3);
    for (const c of seen) {
      expect(c).toEqual({ mode: 'both', nested: { opacity: 22 } });
      expect(Object.isFrozen(c)).toBe(true);
      expect(Object.isFrozen(c.nested)).toBe(true);
    }
    expect(seen[0]).toBe(seen[1]); // la misma copia para todo el lote
  });

  it('ejecuta prepare una sola vez, antes de procesar la primera foto, con la configuración congelada', async () => {
    const events: string[] = [];
    const prepare = vi.fn(async (c: Readonly<Config>) => {
      events.push(`prepare:${c.mode}`);
    });
    const queue = makeQueue({
      prepare,
      process: async (source) => {
        events.push(`process:${source}`);
        return { name: source, bytes: 1 };
      }
    });
    queue.add(inputs(3));
    await queue.start(config());
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['prepare:both', 'process:src-1', 'process:src-2', 'process:src-3']);
  });

  it('si prepare falla (p. ej. tipografía), no se procesa nada y todo queda con error', async () => {
    const process = vi.fn(async (s: string) => ({ name: s, bytes: 1 }));
    const queue = makeQueue({
      prepare: async () => {
        throw new Error('No se pudo cargar la tipografía «inter».');
      },
      process
    });
    queue.add(inputs(3));
    await queue.start(config());
    const snap = queue.snapshot();
    expect(process).not.toHaveBeenCalled();
    expect(snap.phase).toBe('finished');
    expect(snap.counts.error).toBe(3);
    expect(snap.prepareError).toMatch(/tipografía/);
    expect(snap.items[0].error).toMatch(/tipografía/);
    expect(snap.canRetry).toBe(true);
  });

  it('tras un fallo de prepare, reintentar vuelve a prepararlo y procesa con la misma configuración', async () => {
    let fail = true;
    const prepare = vi.fn(async () => {
      if (fail) throw new Error('sin fuente');
    });
    const seen: Config[] = [];
    const queue = makeQueue({
      prepare,
      process: async (source, ctx) => {
        seen.push(ctx.config);
        return { name: source, bytes: 1 };
      }
    });
    queue.add(inputs(2));
    await queue.start(config());
    expect(queue.snapshot().counts.error).toBe(2);

    fail = false;
    await queue.retryFailed();
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(queue.snapshot().counts.done).toBe(2);
    expect(queue.snapshot().prepareError).toBeNull();
    expect(seen[0]).toEqual({ mode: 'both', nested: { opacity: 22 } });
  });
});

describe('BatchQueue: errores individuales', () => {
  it('un error no detiene el resto de la cola', async () => {
    const queue = makeQueue({
      process: async (source) => {
        if (source === 'src-2') throw new Error('No se pudo abrir la imagen.');
        return { name: source, bytes: 10 };
      }
    });
    queue.add(inputs(4));
    await queue.start(config());
    const snap = queue.snapshot();
    expect(snap.items.map((i) => i.status)).toEqual(['done', 'error', 'done', 'done']);
    expect(snap.items[1].error).toBe('No se pudo abrir la imagen.');
    expect(snap.items[1].result).toBeNull();
    expect(snap.counts).toMatchObject({ done: 3, error: 1 });
    expect(snap.phase).toBe('finished');
  });

  it('maneja excepciones síncronas y valores lanzados que no son Error', async () => {
    const queue = makeQueue({
      process: ((source: string) => {
        if (source === 'src-1') throw new Error('síncrono');
        if (source === 'src-2') return Promise.reject('texto');
        return Promise.resolve({ name: source, bytes: 1 });
      }) as BatchQueueOptions<string, Out, Config>['process']
    });
    queue.add(inputs(3));
    await queue.start(config());
    const snap = queue.snapshot();
    expect(snap.items[0].error).toBe('síncrono');
    expect(snap.items[1].error).toBe('Ocurrió un error desconocido.');
    expect(snap.items[2].status).toBe('done');
  });

  it('usa describeError para el mensaje de usuario', async () => {
    const queue = makeQueue({
      process: async () => {
        throw new TypeError('detalle interno');
      },
      describeError: () => 'No se pudo procesar esta foto.'
    });
    queue.add(inputs(1));
    await queue.start(config());
    expect(queue.snapshot().items[0].error).toBe('No se pudo procesar esta foto.');
  });
});

describe('BatchQueue: liberación de recursos (finally)', () => {
  it('release se invoca tras cada intento: éxito, error y cancelación', async () => {
    const released: string[] = [];
    const gate = deferred();
    const queue = makeQueue({
      release: (source) => {
        released.push(source);
      },
      process: async (source, { signal }) => {
        if (source === 'src-1') return { name: source, bytes: 1 };
        if (source === 'src-2') throw new Error('falla');
        await gate.promise; // src-3 queda en curso hasta cancelar
        if (signal.aborted) throw new DOMException('abortado', 'AbortError');
        return { name: source, bytes: 1 };
      }
    });
    queue.add(inputs(4));
    const run = queue.start(config());
    await tick();
    await tick();
    await tick();
    queue.cancel();
    gate.resolve();
    await run;
    expect(released).toEqual(['src-1', 'src-2', 'src-3']); // src-4 nunca empezó
  });

  it('un release que lanza no rompe la cola', async () => {
    const queue = makeQueue({
      release: () => {
        throw new Error('release roto');
      }
    });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    queue.add(inputs(2));
    await queue.start(config());
    expect(queue.snapshot().counts.done).toBe(2);
    spy.mockRestore();
  });
});

describe('BatchQueue: cancelación', () => {
  it('conserva los resultados terminados, descarta la foto en curso y cancela las pendientes', async () => {
    const gates = [deferred(), deferred(), deferred(), deferred()];
    let abortedSeen = false;
    const queue = makeQueue({
      process: async (source, { index, signal }) => {
        await gates[index].promise;
        abortedSeen ||= signal.aborted;
        return { name: source, bytes: 10 };
      }
    });
    queue.add(inputs(4));
    const run = queue.start(config());
    await tick();
    gates[0].resolve();
    await tick();
    await tick();
    expect(queue.snapshot().items[1].status).toBe('processing');

    queue.cancel();
    expect(queue.snapshot().phase).toBe('cancelling');
    expect(queue.snapshot().counts.cancelled).toBe(2); // 3 y 4 ya canceladas; la 2 sigue en curso

    gates[1].resolve(); // la foto en curso termina su etapa DESPUÉS de cancelar
    await run;

    const snap = queue.snapshot();
    expect(abortedSeen).toBe(true);
    expect(snap.phase).toBe('finished');
    expect(snap.items.map((i) => i.status)).toEqual(['done', 'cancelled', 'cancelled', 'cancelled']);
    expect(snap.items[0].result).toEqual({ name: 'src-1', bytes: 10 }); // conservado
    expect(snap.items[1].result).toBeNull(); // descartado aunque terminó
    expect(snap.canRetry).toBe(true);
  });

  it('si la foto en curso lanza por abortar, queda cancelada (no con error)', async () => {
    const queue = makeQueue({
      process: (_source, { signal }) =>
        new Promise<Out>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('abortado', 'AbortError')));
        })
    });
    queue.add(inputs(2));
    const run = queue.start(config());
    await tick();
    queue.cancel();
    await run;
    const snap = queue.snapshot();
    expect(snap.items.map((i) => i.status)).toEqual(['cancelled', 'cancelled']);
    expect(snap.counts.error).toBe(0);
  });

  it('cancelar durante la preparación no procesa ninguna foto', async () => {
    const gate = deferred();
    const process = vi.fn(async (s: string) => ({ name: s, bytes: 1 }));
    const queue = makeQueue({
      prepare: async () => {
        await gate.promise;
      },
      process
    });
    queue.add(inputs(3));
    const run = queue.start(config());
    await tick();
    expect(queue.snapshot().phase).toBe('preparing');
    queue.cancel();
    gate.resolve();
    await run;
    expect(process).not.toHaveBeenCalled();
    expect(queue.snapshot().counts.cancelled).toBe(3);
    expect(queue.snapshot().phase).toBe('finished');
  });

  it('cancelar sin lote en curso no hace nada', () => {
    const queue = makeQueue();
    queue.add(inputs(2));
    queue.cancel();
    expect(queue.snapshot().phase).toBe('idle');
    expect(queue.snapshot().counts.pending).toBe(2);
  });
});

describe('BatchQueue: reintento', () => {
  it('reintenta solo las fotos con error o canceladas, sin tocar las terminadas', async () => {
    const calls: Record<string, number> = {};
    let failTwo = true;
    const queue = makeQueue({
      process: async (source) => {
        calls[source] = (calls[source] ?? 0) + 1;
        if (source === 'src-2' && failTwo) throw new Error('falla temporal');
        return { name: source, bytes: 10 };
      }
    });
    queue.add(inputs(3));
    await queue.start(config());
    const first = queue.snapshot();
    expect(first.counts).toMatchObject({ done: 2, error: 1 });
    const keptResult = first.items[0].result;

    failTwo = false;
    await queue.retryFailed();

    const snap = queue.snapshot();
    expect(calls).toEqual({ 'src-1': 1, 'src-2': 2, 'src-3': 1 });
    expect(snap.items.map((i) => i.status)).toEqual(['done', 'done', 'done']);
    expect(snap.items[0].result).toBe(keptResult);
    expect(snap.items.map((i) => i.attempts)).toEqual([1, 2, 1]);
    expect(snap.items[1].error).toBeNull();
    expect(snap.canRetry).toBe(false);
  });

  it('tras cancelar, reintentar procesa las canceladas con la configuración congelada original y sin repetir prepare', async () => {
    const prepare = vi.fn(async () => undefined);
    const seen: Config[] = [];
    const gate = deferred();
    let first = true;
    const queue = makeQueue({
      prepare,
      process: async (source, ctx) => {
        seen.push(ctx.config);
        if (first) {
          first = false;
          await gate.promise;
        }
        return { name: source, bytes: 5 };
      }
    });
    queue.add(inputs(3));
    const run = queue.start(config());
    await tick();
    queue.cancel();
    gate.resolve();
    await run;
    expect(queue.snapshot().counts.cancelled).toBe(3);

    await queue.retryFailed();
    expect(prepare).toHaveBeenCalledTimes(1);
    const snap = queue.snapshot();
    expect(snap.counts.done).toBe(3);
    for (const c of seen) expect(c).toEqual({ mode: 'both', nested: { opacity: 22 } });
    expect(snap.items.map((i) => i.attempts)).toEqual([2, 1, 1]);
  });

  it('solo se puede reintentar cuando el lote terminó; sin pendientes de reintento no hace nada', async () => {
    const queue = makeQueue();
    queue.add(inputs(2));
    expect(() => queue.retryFailed()).toThrow(/terminó/);
    await queue.start(config());
    const process = vi.fn();
    await queue.retryFailed(); // todo terminado: no hay nada que reintentar
    expect(process).not.toHaveBeenCalled();
    expect(queue.snapshot().counts.done).toBe(2);
  });

  it('un error persistente vuelve a quedar con error tras reintentar', async () => {
    const queue = makeQueue({
      process: async () => {
        throw new Error('imagen dañada');
      }
    });
    queue.add(inputs(1));
    await queue.start(config());
    await queue.retryFailed();
    const snap = queue.snapshot();
    expect(snap.items[0]).toMatchObject({ status: 'error', error: 'imagen dañada', attempts: 2 });
    expect(snap.canRetry).toBe(true);
  });
});

describe('BatchQueue: vigilancia del tamaño acumulado', () => {
  it('se pausa al alcanzar el límite y deja las demás pendientes', async () => {
    const queue = makeQueue({ maxResultBytes: 250 }); // cada resultado pesa 100
    queue.add(inputs(5));
    await queue.start(config());
    const snap = queue.snapshot();
    expect(snap.phase).toBe('paused');
    expect(snap.counts).toMatchObject({ done: 3, pending: 2 });
    expect(snap.heldBytes).toBe(300);
    expect(snap.limitReached).toBe(true);
    expect(snap.canResume).toBe(false);
  });

  it('resume no avanza mientras siga por encima del límite; tras liberar resultados continúa y termina', async () => {
    const queue = makeQueue({ maxResultBytes: 250 });
    queue.add(inputs(5));
    await queue.start(config());

    await queue.resume();
    expect(queue.snapshot().phase).toBe('paused');
    expect(queue.snapshot().counts.done).toBe(3);

    queue.releaseResults(); // p. ej. tras guardar un ZIP parcial
    const released = queue.snapshot();
    expect(released.heldBytes).toBe(0);
    expect(released.items.slice(0, 3).every((i) => i.released && i.result === null && i.status === 'done')).toBe(true);
    expect(released.canResume).toBe(true);

    await queue.resume();
    const snap = queue.snapshot();
    expect(snap.phase).toBe('finished');
    expect(snap.counts.done).toBe(5);
  });

  it('releaseResults puede liberar solo algunas fotos y conserva su tamaño registrado', async () => {
    const queue = makeQueue();
    queue.add(inputs(3));
    await queue.start(config());
    const [first, second] = queue.snapshot().items;
    queue.releaseResults([first.id]);
    const snap = queue.snapshot();
    expect(snap.items[0]).toMatchObject({ released: true, result: null, resultBytes: 100 });
    expect(snap.items[1].result).not.toBeNull();
    expect(second.id).toBe(snap.items[1].id);
    expect(snap.heldBytes).toBe(200);
  });

  it('sin límite configurado nunca se pausa', async () => {
    const queue = makeQueue();
    queue.add(inputs(10));
    await queue.start(config());
    expect(queue.snapshot().phase).toBe('finished');
  });

  it('cancelar en pausa cancela las pendientes y conserva lo terminado', async () => {
    const queue = makeQueue({ maxResultBytes: 150 });
    queue.add(inputs(4));
    await queue.start(config());
    expect(queue.snapshot().phase).toBe('paused');
    queue.cancel();
    const snap = queue.snapshot();
    expect(snap.phase).toBe('finished');
    expect(snap.counts).toMatchObject({ done: 2, cancelled: 2 });
    expect(snap.items[0].result).not.toBeNull();
  });

  it('resume solo es válido en pausa', async () => {
    const queue = makeQueue();
    queue.add(inputs(1));
    expect(() => queue.resume()).toThrow(/pausa/);
  });
});

describe('BatchQueue: suscripción', () => {
  it('notifica los cambios y permite cancelar la suscripción', async () => {
    const queue = makeQueue();
    const listener = vi.fn();
    const unsubscribe = queue.subscribe(listener);
    queue.add(inputs(2));
    await queue.start(config());
    const calls = listener.mock.calls.length;
    expect(calls).toBeGreaterThan(4);
    unsubscribe();
    queue.releaseResults();
    expect(listener.mock.calls.length).toBe(calls);
  });

  it('un oyente que lanza no rompe la cola', async () => {
    const queue = makeQueue();
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    queue.subscribe(() => {
      throw new Error('oyente roto');
    });
    queue.add(inputs(2));
    await queue.start(config());
    expect(queue.snapshot().counts.done).toBe(2);
    spy.mockRestore();
  });
});
