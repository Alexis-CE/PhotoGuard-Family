import { unzipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import type { BatchEngineDeps } from '../src/lib/services/batchProcessor';
import { createBatchQueue } from '../src/lib/services/batchProcessor';
import { buildZipParts } from '../src/lib/services/zipParts';
import type { ShareOutcome, ShareSupport } from '../src/lib/services/shareFiles';
import { BatchState, CURRENT_CONFIG, type BatchStateDeps } from '../src/lib/state/batch.svelte';
import { getFactoryPreset, type PresetRecord } from '../src/lib/types/preset';
import { DEFAULT_CONFIG, type ProtectionConfig } from '../src/lib/types/watermark';
import { LAYERS_OFF_MESSAGE } from '../src/lib/utils/modes';
import { findSection } from '../src/lib/sections';

const NOW = new Date(2026, 10, 24);
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const photo = (name: string, size = 1000, lastModified = 1) => new File([new Uint8Array(size)], name, { type: 'image/jpeg', lastModified });
const photos = (n: number, size = 1000) => Array.from({ length: n }, (_, i) => photo(`foto-${i + 1}.jpg`, size, i + 1));

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
}

interface Harness {
  state: BatchState;
  downloads: { filename: string; size: number; type: string }[];
  shared: File[][];
  exported: ProtectionConfig[];
  loaded: string[];
  disposed: string[];
  fonts: { count: number };
  current: { config: ProtectionConfig; layersOff: boolean };
  presetItems: PresetRecord[];
}

function harness(options: {
  mobile?: boolean;
  support?: ShareSupport;
  shareOutcome?: ShareOutcome;
  memoryLimit?: number;
  zipMax?: number;
  engine?: Partial<BatchEngineDeps>;
  invalid?: (f: File) => string | null;
  presets?: PresetRecord[];
  buildZips?: BatchStateDeps['buildZips'];
} = {}): Harness {
  const downloads: Harness['downloads'] = [];
  const shared: File[][] = [];
  const exported: ProtectionConfig[] = [];
  const loaded: string[] = [];
  const disposed: string[] = [];
  const fonts = { count: 0 };
  const current = { config: structuredClone(DEFAULT_CONFIG), layersOff: false };
  const presetItems = options.presets ?? [getFactoryPreset()];

  const engine: BatchEngineDeps = {
    loadPhoto: async (f) => {
      loaded.push(f.name);
      return { name: f.name, width: 4000, height: 3000, full: {} as CanvasImageSource, dispose: () => void disposed.push(f.name) };
    },
    exportPhoto: async (_p, config) => {
      exported.push(config);
      return { blob: new Blob([new Uint8Array(100)], { type: config.export.format === 'png' ? 'image/png' : 'image/jpeg' }), width: 4000, height: 3000, downscaled: false };
    },
    ensureFonts: async () => {
      fonts.count++;
    },
    ...options.engine
  };

  const deps: Partial<BatchStateDeps> = {
    createQueue: (setup) =>
      createBatchQueue({ ...setup, maxResultBytes: options.memoryLimit ?? setup.maxResultBytes, engine, yieldToUI: async () => undefined }),
    currentConfig: () => ({ config: structuredClone(current.config), layersOff: current.layersOff }),
    presets: () => ({ items: presetItems, defaultId: null }),
    validateFile: async (f) => (options.invalid ? options.invalid(f) : null),
    download: (blob, filename) => void downloads.push({ filename, size: blob.size, type: blob.type }),
    share: {
      support: () => options.support ?? 'none',
      share: async (files) => {
        shared.push(files);
        return options.shareOutcome ?? { status: 'shared' };
      }
    },
    buildZips: options.buildZips ?? ((entries, zipOptions) => buildZipParts(entries, { ...zipOptions, maxBytes: options.zipMax ?? zipOptions.maxBytes })),
    isMobile: () => options.mobile ?? false,
    now: () => NOW
  };
  return { state: new BatchState(deps), downloads, shared, exported, loaded, disposed, fonts, current, presetItems };
}

describe('BatchState: selección', () => {
  it('muestra cantidad y tamaño total, y valida cada foto antes de procesarla', async () => {
    const h = harness({ invalid: (f) => (f.name.endsWith('.pdf') ? 'Formato no compatible: PDF.' : null) });
    await h.state.addFiles([photo('a.jpg', 1000, 1), photo('b.png', 2500, 2), new File(['x'], 'doc.pdf')]);
    expect(h.state.count).toBe(2);
    expect(h.state.selectedBytes).toBe(3500);
    expect(h.state.rejected).toEqual([{ name: 'doc.pdf', reason: 'Formato no compatible: PDF.' }]);
  });

  it('máximo 50 fotos por lote: las demás se avisan y no se agregan', async () => {
    const h = harness();
    await h.state.addFiles(photos(55));
    expect(h.state.count).toBe(50);
    expect(h.state.notice).toMatch(/50 fotos por lote: 5 no se agregaron/);
    await h.state.addFiles([0, 1].map((i) => photo(`otra-${i}.jpg`, 10, 100 + i)));
    expect(h.state.count).toBe(50);
  });

  it('omite fotos repetidas (mismo nombre, tamaño y fecha)', async () => {
    const h = harness();
    await h.state.addFiles([photo('a.jpg', 10, 5)]);
    await h.state.addFiles([photo('a.jpg', 10, 5), photo('b.jpg', 10, 6)]);
    expect(h.state.files.map((f) => f.name)).toEqual(['a.jpg', 'b.jpg']);
    expect(h.state.notice).toMatch(/1 ya estaban/);
  });

  it('permite quitar fotos antes de iniciar y vaciar la lista', async () => {
    const h = harness();
    await h.state.addFiles(photos(3));
    h.state.removeFile(h.state.files[1].id);
    expect(h.state.files.map((f) => f.name)).toEqual(['foto-1.jpg', 'foto-3.jpg']);
    h.state.clearFiles();
    expect(h.state.count).toBe(0);
  });

  it('una vez iniciado ya no se pueden añadir ni quitar fotos', async () => {
    const h = harness();
    await h.state.addFiles(photos(2));
    await h.state.start();
    await h.state.addFiles([photo('nueva.jpg', 10, 99)]);
    h.state.removeFile(h.state.files[0].id);
    h.state.clearFiles();
    expect(h.state.count).toBe(2);
  });
});

describe('BatchState: configuración y arranque', () => {
  it('no permite empezar sin fotografías', async () => {
    const h = harness();
    await h.state.start();
    expect(h.state.started).toBe(false);
    expect(h.state.error).toMatch(/al menos una foto/);
  });

  it('no permite empezar con la configuración actual si no hay ninguna capa de protección activa', async () => {
    const h = harness();
    h.current.layersOff = true;
    await h.state.addFiles(photos(2));
    expect(h.state.configProblem).toBe(LAYERS_OFF_MESSAGE);
    await h.state.start();
    expect(h.state.started).toBe(false);
    expect(h.state.error).toBe(LAYERS_OFF_MESSAGE);
    expect(h.loaded).toHaveLength(0);
  });

  it('un preset que ya no existe, o que usa una tipografía ausente, bloquea el inicio con un mensaje claro', async () => {
    const h = harness();
    await h.state.addFiles(photos(1));
    h.state.source = 'no-existe';
    expect(h.state.configProblem).toMatch(/ya no existe/);

    const broken = { ...getFactoryPreset(), id: 'p-roto', name: 'Roto' };
    broken.config.pattern.fontId = 'tipografia-inexistente';
    const h2 = harness({ presets: [getFactoryPreset(), broken] });
    await h2.state.addFiles(photos(1));
    h2.state.source = 'p-roto';
    expect(h2.state.configProblem).toMatch(/«Roto».*tipografía/);
    await h2.state.start();
    expect(h2.state.started).toBe(false);
  });

  it('lista los presets existentes para elegir', () => {
    const custom = { ...getFactoryPreset(), id: 'p1', name: 'Familia' };
    const h = harness({ presets: [getFactoryPreset(), custom] });
    expect(h.state.presetOptions.map((o) => o.id)).toEqual(['factory-default', 'p1']);
    expect(h.state.presetOptions[0].label).toMatch(/predeterminado/);
    expect(h.state.presetOptions[1].label).toBe('Familia');
  });

  it('congela la configuración al iniciar: cambiar Proteger después no afecta al lote, y Proteger no se modifica', async () => {
    const gate = deferred();
    const h = harness({
      engine: {
        ensureFonts: async () => {
          await gate.promise;
        }
      }
    });
    await h.state.addFiles(photos(3));
    const before = structuredClone(h.current);
    const run = h.state.start();
    h.current.config.pattern.text = 'CAMBIADO DESPUÉS';
    h.current.config.mode = 'emblem';
    gate.resolve();
    await run;
    expect(h.exported.map((c) => c.pattern.text)).toEqual(Array(3).fill(before.config.pattern.text));
    expect(h.exported.every((c) => c.mode === 'both')).toBe(true);
    // La configuración «de Proteger» solo se leyó: nunca se escribió desde el lote.
    expect(h.current.config.pattern.text).toBe('CAMBIADO DESPUÉS');
  });

  it('con un preset usa su configuración y no altera la lista de presets', async () => {
    const custom = { ...getFactoryPreset(), id: 'p1', name: 'Solo patrón' };
    custom.config.mode = 'pattern';
    custom.config.export.format = 'png';
    const h = harness({ presets: [getFactoryPreset(), custom] });
    const snapshot = structuredClone(h.presetItems);
    h.state.source = 'p1';
    await h.state.addFiles(photos(2));
    await h.state.start();
    expect(h.exported.map((c) => [c.mode, c.export.format])).toEqual([['pattern', 'png'], ['pattern', 'png']]);
    expect(h.state.view?.items.map((i) => i.result?.filename)).toEqual(['pg-261124-001.png', 'pg-261124-002.png']);
    expect(h.state.summary).toMatch(/preset «Solo patrón».*PNG/);
    expect(h.presetItems).toEqual(snapshot);
  });

  it('prepara las tipografías una sola vez por ejecución', async () => {
    const h = harness();
    await h.state.addFiles(photos(4));
    await h.state.start();
    expect(h.fonts.count).toBe(1);
  });
});

describe('BatchState: procesamiento, cancelación y reintentos', () => {
  it('procesa de una en una, libera cada foto y deja los resultados listos', async () => {
    const h = harness();
    await h.state.addFiles(photos(3));
    const run = h.state.start();
    expect(h.state.busy).toBe(true);
    await run;
    expect(h.state.busy).toBe(false);
    expect(h.state.finished).toBe(true);
    expect(h.disposed).toEqual(['foto-1.jpg', 'foto-2.jpg', 'foto-3.jpg']);
    expect(h.state.results.map((r) => r.filename)).toEqual(['pg-261124-001.jpg', 'pg-261124-002.jpg', 'pg-261124-003.jpg']);
    expect(h.state.view?.progress).toBe(1);
  });

  it('un error individual no detiene el resto, muestra su motivo y se puede reintentar', async () => {
    let failSecond = true;
    const h = harness({
      engine: {
        exportPhoto: async (p) => {
          if (p.name === 'foto-2.jpg' && failSecond) throw new Error('interno');
          return { blob: new Blob([new Uint8Array(100)], { type: 'image/jpeg' }), width: 1, height: 1, downscaled: false };
        }
      }
    });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await h.state.addFiles(photos(3));
    await h.state.start();
    expect(h.state.view?.items.map((i) => i.status)).toEqual(['done', 'error', 'done']);
    expect(h.state.view?.items[1].error).toBe('No se pudo procesar esta foto. Prueba con otro archivo.');
    expect(h.state.view?.canRetry).toBe(true);
    expect(h.disposed).toContain('foto-2.jpg'); // se liberó aunque falló

    failSecond = false;
    await h.state.retry();
    expect(h.state.view?.items.map((i) => i.status)).toEqual(['done', 'done', 'done']);
    expect(h.state.results.map((r) => r.filename)).toEqual(['pg-261124-001.jpg', 'pg-261124-002.jpg', 'pg-261124-003.jpg']);
    spy.mockRestore();
  });

  it('cancelar conserva los resultados terminados y las demás quedan canceladas; luego se pueden reintentar', async () => {
    const gates = Array.from({ length: 5 }, () => deferred());
    let call = 0;
    const h = harness({
      engine: {
        exportPhoto: async () => {
          await gates[call++].promise;
          return { blob: new Blob([new Uint8Array(100)], { type: 'image/jpeg' }), width: 1, height: 1, downscaled: false };
        }
      }
    });
    await h.state.addFiles(photos(4));
    const run = h.state.start();
    await tick();
    gates[0].resolve();
    await tick();
    await tick();
    h.state.cancel();
    gates[1].resolve();
    await run;
    expect(h.state.view?.items.map((i) => i.status)).toEqual(['done', 'cancelled', 'cancelled', 'cancelled']);
    expect(h.state.results).toHaveLength(1);
    expect(h.disposed).toEqual(['foto-1.jpg', 'foto-2.jpg']);

    // Reintentar procesa las canceladas con la misma configuración y conserva lo ya hecho.
    gates.slice(2).forEach((g) => g.resolve());
    await h.state.retry();
    expect(h.state.view?.items.map((i) => i.status)).toEqual(['done', 'done', 'done', 'done']);
  });

  it('un lote nuevo descarta resultados y selección, y no se puede mientras se procesa', async () => {
    const gate = deferred();
    const h = harness({ engine: { ensureFonts: async () => gate.promise } });
    await h.state.addFiles(photos(2));
    const run = h.state.start();
    h.state.newBatch();
    expect(h.state.started).toBe(true); // ignorado: sigue procesando
    gate.resolve();
    await run;
    h.state.newBatch();
    expect(h.state.started).toBe(false);
    expect(h.state.count).toBe(0);
    expect(h.state.results).toHaveLength(0);
  });
});

describe('BatchState: pausa por tamaño acumulado en memoria', () => {
  it('se pausa, exige entregar lo terminado, y al continuar libera esa memoria y sigue con las pendientes', async () => {
    const h = harness({ memoryLimit: 250 });
    await h.state.addFiles(photos(5));
    await h.state.start();
    expect(h.state.paused).toBe(true);
    expect(h.state.view?.counts).toMatchObject({ done: 3, pending: 2 });
    expect(h.state.canContinue).toBe(false);

    // Descargar solo algunas no basta.
    h.state.downloadOne(h.state.results[0].id);
    expect(h.state.canContinue).toBe(false);
    h.state.results.slice(1).forEach((r) => h.state.downloadOne(r.id));
    expect(h.state.canContinue).toBe(true);

    await h.state.continueAfterSaving();
    expect(h.state.view?.counts.done).toBe(5);
    expect(h.state.view?.items.slice(0, 3).every((i) => i.released)).toBe(true);
    expect(h.state.results).toHaveLength(2); // lo ya entregado se liberó de memoria
    expect(h.downloads).toHaveLength(3);
  });

  it('continuar sin haber entregado todo no hace nada', async () => {
    const h = harness({ memoryLimit: 250 });
    await h.state.addFiles(photos(5));
    await h.state.start();
    await h.state.continueAfterSaving();
    expect(h.state.paused).toBe(true);
  });
});

describe('BatchState: descarga individual y ZIP', () => {
  it('descarga una foto con su nombre único y no toca las demás', async () => {
    const h = harness();
    await h.state.addFiles(photos(2));
    await h.state.start();
    h.state.downloadOne(h.state.results[1].id);
    expect(h.downloads).toEqual([{ filename: 'pg-261124-002.jpg', size: 100, type: 'image/jpeg' }]);
  });

  it('un ZIP con todo: un solo archivo legible con las fotos y su contenido', async () => {
    const h = harness();
    await h.state.addFiles(photos(3));
    await h.state.start();
    await h.state.downloadZip();
    expect(h.state.zipParts).toHaveLength(1);
    expect(h.downloads).toHaveLength(1);
    expect(h.downloads[0]).toMatchObject({ filename: 'pg-lote-261124.zip', type: 'application/zip' });
    const bytes = new Uint8Array(await h.state.zipParts[0].blob.arrayBuffer());
    expect(Object.keys(unzipSync(bytes))).toEqual(['pg-261124-001.jpg', 'pg-261124-002.jpg', 'pg-261124-003.jpg']);
    expect(h.state.zipping).toBe(false);
  });

  it('si el tamaño acumulado lo exige, divide en varios ZIP y deja descargar cada parte', async () => {
    const h = harness({ zipMax: 250 }); // cada foto pesa 100 → 2 por parte
    await h.state.addFiles(photos(5));
    await h.state.start();
    await h.state.downloadZip();
    expect(h.state.zipParts.map((p) => p.name)).toEqual(['pg-lote-261124-parte-1-de-3.zip', 'pg-lote-261124-parte-2-de-3.zip', 'pg-lote-261124-parte-3-de-3.zip']);
    expect(h.downloads).toHaveLength(0); // con varias partes no se descarga solo: hay un botón por parte
    expect(h.state.notice).toMatch(/3 partes/);
    h.state.downloadZipPart(1);
    expect(h.downloads.map((d) => d.filename)).toEqual(['pg-lote-261124-parte-2-de-3.zip']);
    expect(h.state.delivered.size).toBe(2);
  });

  it('no incluye en el ZIP las fotos que fallaron ni las canceladas', async () => {
    const h = harness({
      engine: {
        exportPhoto: async (p) => {
          if (p.name === 'foto-2.jpg') throw new Error('x');
          return { blob: new Blob([new Uint8Array(100)], { type: 'image/jpeg' }), width: 1, height: 1, downscaled: false };
        }
      }
    });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await h.state.addFiles(photos(3));
    await h.state.start();
    await h.state.downloadZip();
    const files = unzipSync(new Uint8Array(await h.state.zipParts[0].blob.arrayBuffer()));
    expect(Object.keys(files)).toEqual(['pg-261124-001.jpg', 'pg-261124-003.jpg']);
    spy.mockRestore();
  });

  it('un error al crear el ZIP se explica y no rompe la pantalla', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const h = harness({
      buildZips: async () => {
        throw new Error('sin memoria');
      }
    });
    await h.state.addFiles(photos(2));
    await h.state.start();
    await h.state.downloadZip();
    expect(h.state.error).toBe('No se pudo crear el ZIP. Descarga las fotos una por una.');
    expect(h.state.error).not.toMatch(/memoria/);
    expect(h.state.zipping).toBe(false);
    expect(h.downloads).toHaveLength(0);
    spy.mockRestore();
  });
});
describe('BatchState: compartir en móviles (Web Share API)', () => {
  it("con soporte 'all' comparte todas las fotos en una sola llamada y avisa SIN afirmar que se guardaron", async () => {
    const h = harness({ mobile: true, support: 'all' });
    await h.state.addFiles(photos(3));
    await h.state.start();
    expect(h.state.shareMode).toBe('all');
    await h.state.shareAll();
    expect(h.shared).toHaveLength(1);
    expect(h.shared[0].map((f) => f.name)).toEqual(['pg-261124-001.jpg', 'pg-261124-002.jpg', 'pg-261124-003.jpg']);
    expect(h.shared[0].every((f) => f.type === 'image/jpeg')).toBe(true);
    expect(h.state.notice).toMatch(/PhotoGuard no puede comprobarlo/);
    expect(h.state.notice).not.toMatch(/se guardaron en (la )?galería|guardadas en (la )?galería|guardó/i);
    expect(h.state.delivered.size).toBe(3);
  });

  it("con soporte 'single' permite compartir una foto a la vez", async () => {
    const h = harness({ mobile: true, support: 'single' });
    await h.state.addFiles(photos(3));
    await h.state.start();
    expect(h.state.shareMode).toBe('single');
    await h.state.shareOne(h.state.results[2].id);
    expect(h.shared).toHaveLength(1);
    expect(h.shared[0].map((f) => f.name)).toEqual(['pg-261124-003.jpg']);
    expect(h.state.delivered.has(h.state.results[2].id)).toBe(true);
  });

  it("sin soporte ('none') el modo lo refleja y las alternativas siguen disponibles", async () => {
    const h = harness({ mobile: true, support: 'none' });
    await h.state.addFiles(photos(2));
    await h.state.start();
    expect(h.state.shareMode).toBe('none');
    await h.state.downloadZip();
    expect(h.downloads).toHaveLength(1);
  });

  it('si el usuario cierra el menú no se marca como entregada ni se muestra error', async () => {
    const h = harness({ mobile: true, support: 'all', shareOutcome: { status: 'cancelled' } });
    await h.state.addFiles(photos(2));
    await h.state.start();
    await h.state.shareAll();
    expect(h.state.error).toBeNull();
    expect(h.state.notice).toMatch(/sin elegir un destino/);
    expect(h.state.delivered.size).toBe(0);
  });

  it('los fallos de compartir muestran un mensaje comprensible', async () => {
    const failed = harness({ mobile: true, support: 'all', shareOutcome: { status: 'failed', message: 'No se pudo abrir el menú de compartir. Usa la descarga o el ZIP.' } });
    await failed.state.addFiles(photos(1));
    await failed.state.start();
    await failed.state.shareAll();
    expect(failed.state.error).toMatch(/descarga o el ZIP/);

    const unsupported = harness({ mobile: true, support: 'all', shareOutcome: { status: 'unsupported' } });
    await unsupported.state.addFiles(photos(1));
    await unsupported.state.start();
    await unsupported.state.shareAll();
    expect(unsupported.state.error).toMatch(/no permite compartir/);
  });
});

describe('sección «Por lotes»', () => {
  it('está habilitada en la aplicación', () => {
    expect(findSection('batch').ready).toBe(true);
  });

  it('el valor por defecto de la fuente es la configuración actual de Proteger', () => {
    expect(new BatchState().source).toBe(CURRENT_CONFIG);
  });
});
