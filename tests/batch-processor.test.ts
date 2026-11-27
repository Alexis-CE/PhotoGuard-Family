import { describe, expect, it, vi } from 'vitest';
import { FontLoadError } from '../src/lib/engines/fontLoader';
import { ImageImportError, type PhotoSource } from '../src/lib/engines/image';
import { createBatchQueue, describeBatchError, type BatchEngineDeps } from '../src/lib/services/batchProcessor';
import { DEFAULT_CONFIG, type ProtectionConfig } from '../src/lib/types/watermark';

const NOW = new Date(2026, 10, 24);
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const file = (name: string, size = 10) => new File([new Uint8Array(size)], name, { type: 'image/jpeg' });

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
}

/** Motor falso: registra qué se carga, exporta y libera. */
function fakeEngine(overrides: Partial<BatchEngineDeps> = {}) {
  const log = { loaded: [] as string[], exported: [] as ProtectionConfig[], disposed: [] as string[], fonts: 0, loadOptions: [] as unknown[] };
  const engine: BatchEngineDeps = {
    loadPhoto: async (f, options) => {
      log.loaded.push(f.name);
      log.loadOptions.push(options);
      const photo: PhotoSource = { name: f.name, width: 4000, height: 3000, full: {} as CanvasImageSource, dispose: () => void log.disposed.push(f.name) };
      return photo;
    },
    exportPhoto: async (_photo, config) => {
      log.exported.push(config);
      const type = config.export.format === 'png' ? 'image/png' : 'image/jpeg';
      return { blob: new Blob([new Uint8Array(100)], { type }), width: 4000, height: 3000, downscaled: false };
    },
    ensureFonts: async () => {
      log.fonts++;
    },
    ...overrides
  };
  return { engine, log };
}

const cfg = (patch?: (c: ProtectionConfig) => void): ProtectionConfig => {
  const c = structuredClone(DEFAULT_CONFIG);
  patch?.(c);
  return c;
};

function queueWith(engine: BatchEngineDeps, extra: Parameters<typeof createBatchQueue>[0] = {}) {
  const queue = createBatchQueue({ engine, now: NOW, yieldToUI: async () => undefined, ...extra });
  return queue;
}
const addFiles = (queue: ReturnType<typeof createBatchQueue>, names: string[]) =>
  queue.add(names.map((name) => ({ name, size: 10, source: file(name) })));

describe('createBatchQueue: procesamiento real con el motor', () => {
  it('carga SIN vista previa, exporta con la configuración y libera cada foto', async () => {
    const { engine, log } = fakeEngine();
    const queue = queueWith(engine);
    addFiles(queue, ['a.jpg', 'b.png', 'c.webp']);
    await queue.start(cfg());
    expect(log.loaded).toEqual(['a.jpg', 'b.png', 'c.webp']);
    expect(log.loadOptions.every((o) => (o as { preview: boolean }).preview === false)).toBe(true);
    expect(log.exported).toHaveLength(3);
    expect(log.disposed).toEqual(['a.jpg', 'b.png', 'c.webp']);
    expect(queue.snapshot().counts.done).toBe(3);
  });

  it('nombres únicos y consecutivos pg-AAMMDD-001…, con la extensión del formato', async () => {
    const jpeg = fakeEngine();
    const q1 = queueWith(jpeg.engine);
    addFiles(q1, ['x.jpg', 'x.jpg', 'y.png']); // incluso con nombres originales repetidos
    await q1.start(cfg());
    expect(q1.snapshot().items.map((i) => i.result?.filename)).toEqual(['pg-261124-001.jpg', 'pg-261124-002.jpg', 'pg-261124-003.jpg']);

    const png = fakeEngine();
    const q2 = queueWith(png.engine);
    addFiles(q2, ['x.jpg', 'y.jpg']);
    await q2.start(cfg((c) => (c.export.format = 'png')));
    expect(q2.snapshot().items.map((i) => i.result?.filename)).toEqual(['pg-261124-001.png', 'pg-261124-002.png']);
  });

  it('prepara las tipografías UNA sola vez, antes de la primera foto, con la configuración congelada', async () => {
    const order: string[] = [];
    const { engine } = fakeEngine({
      ensureFonts: async (config) => {
        order.push(`fonts:${config.mode}`);
      },
      loadPhoto: async (f) => {
        order.push(`load:${f.name}`);
        return { name: f.name, width: 10, height: 10, full: {} as CanvasImageSource, dispose: () => undefined };
      }
    });
    const queue = queueWith(engine);
    addFiles(queue, ['a.jpg', 'b.jpg', 'c.jpg']);
    const original = cfg();
    const run = queue.start(original);
    original.mode = 'emblem'; // cambio posterior: no debe afectar al lote
    await run;
    expect(order).toEqual(['fonts:both', 'load:a.jpg', 'load:b.jpg', 'load:c.jpg']);
  });

  it('cada exportación recibe la configuración congelada del lote, no la que cambió después', async () => {
    const { engine, log } = fakeEngine();
    const queue = queueWith(engine);
    addFiles(queue, ['a.jpg', 'b.jpg']);
    const original = cfg();
    const run = queue.start(original);
    original.pattern.text = 'CAMBIADO';
    await run;
    expect(log.exported.map((c) => c.pattern.text)).toEqual([DEFAULT_CONFIG.pattern.text, DEFAULT_CONFIG.pattern.text]);
  });
});

describe('createBatchQueue: errores individuales y recursos', () => {
  it('un error al abrir una foto no detiene el resto y muestra el mensaje comprensible', async () => {
    const { engine, log } = fakeEngine({
      loadPhoto: async (f) => {
        if (f.name === 'mala.jpg') throw new ImageImportError('La imagen está dañada o no se puede leer.');
        return { name: f.name, width: 10, height: 10, full: {} as CanvasImageSource, dispose: () => void log2.push(f.name) };
      }
    });
    const log2: string[] = [];
    const queue = queueWith(engine);
    addFiles(queue, ['a.jpg', 'mala.jpg', 'c.jpg']);
    await queue.start(cfg());
    const snap = queue.snapshot();
    expect(snap.items.map((i) => i.status)).toEqual(['done', 'error', 'done']);
    expect(snap.items[1].error).toBe('La imagen está dañada o no se puede leer.');
    expect(log2).toEqual(['a.jpg', 'c.jpg']); // la que no cargó no hay nada que liberar
    expect(log.exported).toHaveLength(2); // a.jpg y c.jpg se exportaron
  });

  it('si falla la exportación se libera la foto en el finally y se sigue con la siguiente', async () => {
    const { engine, log } = fakeEngine({
      exportPhoto: async (photo) => {
        if (photo.name === 'b.jpg') throw new Error('canvas sin memoria');
        return { blob: new Blob(['x'], { type: 'image/jpeg' }), width: 1, height: 1, downscaled: false };
      }
    });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const queue = queueWith(engine);
    addFiles(queue, ['a.jpg', 'b.jpg', 'c.jpg']);
    await queue.start(cfg());
    const snap = queue.snapshot();
    expect(snap.items.map((i) => i.status)).toEqual(['done', 'error', 'done']);
    // Sin detalles técnicos para la familia.
    expect(snap.items[1].error).toBe('No se pudo procesar esta foto. Prueba con otro archivo.');
    expect(snap.items[1].error).not.toMatch(/canvas|memoria/);
    expect(log.disposed).toEqual(['a.jpg', 'b.jpg', 'c.jpg']); // b.jpg también
    spy.mockRestore();
  });

  it('si fallan las tipografías no se abre ninguna foto y todas quedan con el motivo', async () => {
    const { engine, log } = fakeEngine({
      ensureFonts: async () => {
        throw new FontLoadError('No se pudo cargar la tipografía «inter».');
      }
    });
    const queue = queueWith(engine);
    addFiles(queue, ['a.jpg', 'b.jpg']);
    await queue.start(cfg());
    const snap = queue.snapshot();
    expect(log.loaded).toHaveLength(0);
    expect(snap.counts.error).toBe(2);
    expect(snap.items[0].error).toMatch(/tipografía/);
    expect(snap.prepareError).toMatch(/tipografía/);
  });

  it('cancelar a mitad: se aborta la foto en curso (se libera y se descarta) y no se abren las siguientes', async () => {
    const gate = deferred();
    const { engine, log } = fakeEngine({
      exportPhoto: async () => {
        await gate.promise;
        return { blob: new Blob(['x'], { type: 'image/jpeg' }), width: 1, height: 1, downscaled: false };
      }
    });
    const queue = queueWith(engine);
    addFiles(queue, ['a.jpg', 'b.jpg', 'c.jpg']);
    const run = queue.start(cfg());
    await tick();
    await tick();
    queue.cancel();
    gate.resolve();
    await run;
    const snap = queue.snapshot();
    expect(snap.items.map((i) => i.status)).toEqual(['cancelled', 'cancelled', 'cancelled']);
    expect(log.loaded).toEqual(['a.jpg']);
    expect(log.disposed).toEqual(['a.jpg']);
    expect(snap.items.every((i) => i.result === null)).toBe(true);
  });

  it('cancelar conserva las fotos ya terminadas', async () => {
    const gates = [deferred(), deferred(), deferred()];
    let call = 0;
    const { engine } = fakeEngine({
      exportPhoto: async () => {
        await gates[call++].promise;
        return { blob: new Blob([new Uint8Array(50)], { type: 'image/jpeg' }), width: 1, height: 1, downscaled: false };
      }
    });
    const queue = queueWith(engine);
    addFiles(queue, ['a.jpg', 'b.jpg', 'c.jpg']);
    const run = queue.start(cfg());
    await tick();
    gates[0].resolve();
    await tick();
    await tick();
    queue.cancel();
    gates[1].resolve();
    await run;
    const snap = queue.snapshot();
    expect(snap.items.map((i) => i.status)).toEqual(['done', 'cancelled', 'cancelled']);
    expect(snap.items[0].result?.filename).toBe('pg-261124-001.jpg');
    expect(snap.heldBytes).toBe(50);
  });

  it('reintentar conserva el nombre de cada foto (la posición en el lote)', async () => {
    let failB = true;
    const { engine } = fakeEngine({
      exportPhoto: async (photo) => {
        if (photo.name === 'b.jpg' && failB) throw new Error('falla');
        return { blob: new Blob(['x'], { type: 'image/jpeg' }), width: 1, height: 1, downscaled: false };
      }
    });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const queue = queueWith(engine);
    addFiles(queue, ['a.jpg', 'b.jpg', 'c.jpg']);
    await queue.start(cfg());
    failB = false;
    await queue.retryFailed();
    expect(queue.snapshot().items.map((i) => i.result?.filename)).toEqual(['pg-261124-001.jpg', 'pg-261124-002.jpg', 'pg-261124-003.jpg']);
    spy.mockRestore();
  });

  it('con un tope de memoria pequeño pausa el lote al acumular resultados', async () => {
    const { engine } = fakeEngine();
    const queue = queueWith(engine, { maxResultBytes: 250 });
    addFiles(queue, ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg', 'e.jpg']);
    await queue.start(cfg());
    const snap = queue.snapshot();
    expect(snap.phase).toBe('paused');
    expect(snap.counts).toMatchObject({ done: 3, pending: 2 });
  });
});

describe('describeBatchError', () => {
  it('usa el mensaje de los errores propios de importación y tipografías', () => {
    expect(describeBatchError(new ImageImportError('Formato no compatible.'))).toBe('Formato no compatible.');
    expect(describeBatchError(new FontLoadError('Falta la tipografía.'))).toBe('Falta la tipografía.');
  });

  it('para cualquier otro error da un mensaje genérico sin detalles técnicos', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(describeBatchError(new TypeError('Cannot read properties of undefined'))).toBe('No se pudo procesar esta foto. Prueba con otro archivo.');
    expect(describeBatchError('texto')).toBe('No se pudo procesar esta foto. Prueba con otro archivo.');
    spy.mockRestore();
  });
});
