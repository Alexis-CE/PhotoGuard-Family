/**
 * Cola de procesamiento por lotes. Servicio PURO: no usa DOM, canvas ni IndexedDB; el trabajo real
 * (decodificar, renderizar, codificar) lo inyecta quien la usa mediante `process`.
 *
 * Garantías:
 * - Una sola fotografía a la vez, en todos los dispositivos (concurrencia 1).
 * - La configuración se COPIA y CONGELA al iniciar; no cambia aunque el original cambie. Los reintentos
 *   usan esa misma copia.
 * - `prepare` (p. ej. cargar y verificar tipografías) se ejecuta UNA vez antes de empezar.
 * - `release` se invoca en un `finally` tras cada intento (éxito, error o cancelación).
 * - Un error en una foto NO detiene el resto.
 * - Al cancelar se conservan los resultados ya terminados; la foto en curso se descarta.
 * - Se vigila el tamaño acumulado de resultados: al superar `maxResultBytes` la cola se PAUSA (las
 *   pendientes siguen pendientes) para que quien la use descargue/libere y luego `resume()`.
 */

/** Máximo de fotografías por lote. */
export const MAX_BATCH_FILES = 50;

export type BatchItemStatus = 'pending' | 'processing' | 'done' | 'error' | 'cancelled';
export type BatchPhase = 'idle' | 'preparing' | 'running' | 'paused' | 'cancelling' | 'finished';

export interface BatchInput<S> {
  name: string;
  /** Tamaño de la entrada en bytes (para mostrar el total seleccionado). */
  size: number;
  /** Lo que `process` necesita para trabajar (normalmente un `File`). */
  source: S;
}

export interface BatchItem<R> {
  readonly id: number;
  readonly name: string;
  readonly size: number;
  status: BatchItemStatus;
  /** Mensaje del último error (solo con status 'error'). */
  error: string | null;
  /** Resultado conservado en memoria; null si no está terminado o ya se liberó. */
  result: R | null;
  /** Tamaño del resultado terminado (se conserva aunque se libere). */
  resultBytes: number;
  /** El resultado terminó pero se liberó con `releaseResults` (p. ej. tras guardarlo en un ZIP). */
  released: boolean;
  /** Veces que se procesó (1 = sin reintentos). */
  attempts: number;
}

export interface BatchProcessContext<C> {
  signal: AbortSignal;
  /** Configuración CONGELADA al iniciar el lote. */
  config: Readonly<C>;
  /** Posición (0-based) de la foto en el lote. */
  index: number;
}

export interface BatchQueueOptions<S, R, C> {
  /** Procesa UNA fotografía. Debe respetar `signal` cuando pueda (cancelación cooperativa). */
  process: (source: S, context: BatchProcessContext<C>) => Promise<R>;
  /** Se ejecuta una sola vez antes de empezar (carga de tipografías, etc.). Si falla, no se procesa nada. */
  prepare?: (config: Readonly<C>, signal: AbortSignal) => Promise<void>;
  /** Se invoca SIEMPRE tras cada intento, en un `finally`, para liberar lo asociado a la entrada. */
  release?: (source: S, id: number) => void;
  /** Tamaño de un resultado, para vigilar el acumulado. */
  sizeOf?: (result: R) => number;
  /** Con el acumulado en memoria por encima de este valor, la cola se pausa. Sin valor: sin límite. */
  maxResultBytes?: number;
  /** Máximo de fotografías (por defecto MAX_BATCH_FILES). */
  maxItems?: number;
  /** Mensaje de usuario para un error. Por defecto, `error.message`. */
  describeError?: (error: unknown) => string;
  /** Cede el hilo entre fotos para que la interfaz respire. Por defecto, un `setTimeout(0)`. */
  yieldToUI?: () => Promise<void>;
}

export interface BatchCounts {
  pending: number;
  processing: number;
  done: number;
  error: number;
  cancelled: number;
}

export interface BatchSnapshot<R> {
  phase: BatchPhase;
  items: readonly BatchItem<R>[];
  total: number;
  counts: BatchCounts;
  /** Fotos ya resueltas (terminadas, con error o canceladas). */
  completed: number;
  /** 0..1 */
  progress: number;
  /** Suma de los tamaños de las entradas seleccionadas. */
  selectedBytes: number;
  /** Bytes de resultados que siguen en memoria. */
  heldBytes: number;
  /** Se alcanzó `maxResultBytes` y quedan fotos pendientes. */
  limitReached: boolean;
  /** Mensaje si `prepare` falló. */
  prepareError: string | null;
  canRetry: boolean;
  canResume: boolean;
}

function defaultYield(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function defaultDescribe(error: unknown): string {
  return error instanceof Error && error.message ? error.message : 'Ocurrió un error desconocido.';
}

function deepFreeze<T>(value: T): Readonly<T> {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as object)) deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

export class BatchQueue<S, R, C = unknown> {
  readonly #options: BatchQueueOptions<S, R, C>;
  readonly #maxItems: number;
  readonly #items: BatchItem<R>[] = [];
  readonly #sources = new Map<number, S>();
  readonly #listeners = new Set<() => void>();

  #nextId = 1;
  #phase: BatchPhase = 'idle';
  #config: Readonly<C> | null = null;
  #controller: AbortController | null = null;
  #prepared = false;
  #prepareError: string | null = null;

  constructor(options: BatchQueueOptions<S, R, C>) {
    this.#options = options;
    this.#maxItems = options.maxItems ?? MAX_BATCH_FILES;
  }

  /** Añade fotos antes de iniciar. Respeta el máximo: devuelve cuántas se aceptaron y cuántas se rechazaron. */
  add(inputs: readonly BatchInput<S>[]): { accepted: number; rejected: number } {
    if (this.#phase !== 'idle' || this.#controller) {
      throw new Error('No se pueden añadir fotos una vez iniciado el lote.');
    }
    let accepted = 0;
    for (const input of inputs) {
      if (this.#items.length >= this.#maxItems) break;
      const id = this.#nextId++;
      this.#items.push({
        id,
        name: input.name,
        size: input.size,
        status: 'pending',
        error: null,
        result: null,
        resultBytes: 0,
        released: false,
        attempts: 0
      });
      this.#sources.set(id, input.source);
      accepted++;
    }
    if (accepted > 0) this.#emit();
    return { accepted, rejected: inputs.length - accepted };
  }

  /**
   * Inicia el lote con una copia congelada de `config`. Resuelve cuando la cola termina o se pausa
   * por el límite de resultados.
   */
  start(config: C): Promise<void> {
    if (this.#phase !== 'idle' || this.#controller) throw new Error('El lote ya se inició.');
    if (this.#items.length === 0) throw new Error('No hay fotos en el lote.');
    this.#config = deepFreeze(structuredClone(config));
    this.#controller = new AbortController();
    return this.#execute();
  }

  /** Continúa tras una pausa por límite de resultados. Si aún se supera el límite, no hace nada. */
  resume(): Promise<void> {
    if (this.#phase !== 'paused') throw new Error('El lote no está en pausa.');
    if (this.#overLimit()) return Promise.resolve();
    return this.#execute();
  }

  /** Vuelve a poner en cola las fotos con error o canceladas y las procesa con la MISMA configuración congelada. */
  retryFailed(): Promise<void> {
    if (this.#phase !== 'finished') throw new Error('Solo se puede reintentar cuando el lote terminó.');
    const retry = this.#items.filter((item) => item.status === 'error' || item.status === 'cancelled');
    if (retry.length === 0) return Promise.resolve();
    for (const item of retry) {
      item.status = 'pending';
      item.error = null;
      item.result = null;
      item.resultBytes = 0;
      item.released = false;
    }
    this.#prepareError = null;
    this.#controller = new AbortController();
    return this.#execute();
  }

  /**
   * Cancela: las pendientes pasan a «cancelled», la foto en curso se aborta y se descarta, y los
   * resultados ya terminados se conservan.
   */
  cancel(): void {
    const phase = this.#phase;
    if (phase !== 'preparing' && phase !== 'running' && phase !== 'paused') return;
    for (const item of this.#items) {
      if (item.status === 'pending') item.status = 'cancelled';
    }
    if (phase === 'paused') {
      this.#phase = 'finished';
    } else {
      this.#phase = 'cancelling';
    }
    this.#controller?.abort();
    this.#emit();
  }

  /** Libera de memoria los resultados terminados indicados (o todos), p. ej. tras guardarlos en un ZIP. */
  releaseResults(ids?: readonly number[]): void {
    const only = ids ? new Set(ids) : null;
    let changed = false;
    for (const item of this.#items) {
      if (item.status !== 'done' || item.result === null) continue;
      if (only && !only.has(item.id)) continue;
      item.result = null;
      item.released = true;
      changed = true;
    }
    if (changed) this.#emit();
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Copia inmutable del estado actual (los `result` se comparten por referencia). */
  snapshot(): BatchSnapshot<R> {
    const items = this.#items.map((item) => ({ ...item }));
    const counts: BatchCounts = { pending: 0, processing: 0, done: 0, error: 0, cancelled: 0 };
    let selectedBytes = 0;
    for (const item of items) {
      counts[item.status]++;
      selectedBytes += item.size;
    }
    const total = items.length;
    const completed = counts.done + counts.error + counts.cancelled;
    return {
      phase: this.#phase,
      items,
      total,
      counts,
      completed,
      progress: total === 0 ? 0 : completed / total,
      selectedBytes,
      heldBytes: this.#heldBytes(),
      limitReached: this.#phase === 'paused' && this.#overLimit(),
      prepareError: this.#prepareError,
      canRetry: this.#phase === 'finished' && counts.error + counts.cancelled > 0,
      canResume: this.#phase === 'paused' && !this.#overLimit()
    };
  }

  // ---------------------------------------------------------------------------------------------

  #heldBytes(): number {
    let total = 0;
    for (const item of this.#items) if (item.result !== null) total += item.resultBytes;
    return total;
  }

  #overLimit(): boolean {
    const max = this.#options.maxResultBytes;
    return max !== undefined && this.#heldBytes() >= max;
  }

  #emit(): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener();
      } catch (error) {
        // Un oyente defectuoso no debe romper la cola.
        console.error(error);
      }
    }
  }

  async #execute(): Promise<void> {
    const controller = this.#controller;
    const config = this.#config;
    if (!controller || config === null) return;
    const signal = controller.signal;

    if (!this.#prepared) {
      this.#phase = 'preparing';
      this.#emit();
      try {
        await this.#options.prepare?.(config, signal);
        this.#prepared = true;
      } catch (error) {
        if (!signal.aborted) {
          // Sin la preparación (p. ej. tipografías) no se procesa nada: todo lo pendiente queda con error.
          const message = this.#describe(error);
          this.#prepareError = message;
          for (const item of this.#items) {
            if (item.status === 'pending') {
              item.status = 'error';
              item.error = message;
            }
          }
        }
      }
      if (!this.#prepared || signal.aborted) {
        this.#phase = 'finished';
        this.#emit();
        return;
      }
    }

    this.#phase = 'running';
    this.#emit();

    while (!signal.aborted) {
      if (this.#overLimit() && this.#items.some((item) => item.status === 'pending')) {
        this.#phase = 'paused';
        this.#emit();
        return;
      }
      const item = this.#items.find((candidate) => candidate.status === 'pending');
      if (!item) break;
      await this.#processOne(item, signal, config);
      if (!signal.aborted && this.#items.some((candidate) => candidate.status === 'pending')) {
        await (this.#options.yieldToUI ?? defaultYield)();
      }
    }

    this.#phase = 'finished';
    this.#emit();
  }

  async #processOne(item: BatchItem<R>, signal: AbortSignal, config: Readonly<C>): Promise<void> {
    const source = this.#sources.get(item.id) as S;
    item.status = 'processing';
    item.attempts++;
    item.error = null;
    this.#emit();
    try {
      const result = await this.#options.process(source, {
        signal,
        config,
        index: this.#items.indexOf(item)
      });
      if (signal.aborted) {
        // Terminó justo al cancelar: se descarta (el lote cancelado solo conserva lo ya terminado antes).
        item.status = 'cancelled';
      } else {
        item.status = 'done';
        item.result = result;
        item.resultBytes = this.#options.sizeOf?.(result) ?? 0;
        item.released = false;
      }
    } catch (error) {
      if (signal.aborted) {
        item.status = 'cancelled';
      } else {
        item.status = 'error';
        item.error = this.#describe(error);
      }
    } finally {
      try {
        this.#options.release?.(source, item.id);
      } catch (error) {
        console.error(error);
      }
      this.#emit();
    }
  }

  #describe(error: unknown): string {
    try {
      return (this.#options.describeError ?? defaultDescribe)(error);
    } catch {
      return defaultDescribe(error);
    }
  }
}
