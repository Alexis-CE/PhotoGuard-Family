import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportPhoto, ImageImportError, loadPhoto, PREVIEW_MAX_SIDE } from '../src/lib/engines/image';
import { DEFAULT_CONFIG } from '../src/lib/types/watermark';

// Sin navegador no hay document.fonts: aquí solo importa el flujo de carga/exportación.
vi.mock('../src/lib/engines/fontLoader', () => ({
  ensureFontsLoaded: vi.fn(async () => undefined),
  FontLoadError: class FontLoadError extends Error {}
}));

interface FakeBitmap {
  width: number;
  height: number;
  close: ReturnType<typeof vi.fn>;
}

/** Registro de lo que ocurre con canvas y bitmaps, para comprobar creación y liberación. */
const canvases: FakeOffscreenCanvas[] = [];
const bitmaps: FakeBitmap[] = [];
let failPreviewDraw = false;
const decodeCalls: unknown[][] = [];

class FakeOffscreenCanvas {
  released = false;
  constructor(
    private w: number,
    private h: number
  ) {
    canvases.push(this);
  }
  get width() {
    return this.w;
  }
  set width(value: number) {
    this.w = value;
    if (value === 0) this.released = true;
  }
  get height() {
    return this.h;
  }
  set height(value: number) {
    this.h = value;
  }
  getContext() {
    const isPreviewCanvas = this === canvases[0];
    return new Proxy(
      {},
      {
        get: (_t, key) => {
          if (key === 'measureText') return (text: string) => ({ width: text.length * 10 });
          if (key === 'drawImage' && failPreviewDraw && isPreviewCanvas) {
            return () => {
              throw new Error('fallo al dibujar la vista previa');
            };
          }
          return () => undefined;
        },
        set: () => true
      }
    );
  }
  async convertToBlob(options: { type: string }) {
    return new Blob(['x'], { type: options.type });
  }
}

/** JPEG mínimo: solo importa la firma FF D8 FF; el decodificador es falso. */
const jpeg = (name = 'foto.jpg') => new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 1])], name, { type: 'image/jpeg' });

function stubDecoder(width: number, height: number) {
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (...args: unknown[]) => {
      decodeCalls.push(args);
      const bitmap: FakeBitmap = { width, height, close: vi.fn() };
      bitmaps.push(bitmap);
      return bitmap;
    })
  );
}

beforeEach(() => {
  canvases.length = 0;
  bitmaps.length = 0;
  decodeCalls.length = 0;
  failPreviewDraw = false;
  vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);
});
afterEach(() => vi.unstubAllGlobals());

describe('loadPhoto: flujo individual (con vista previa) sin cambios', () => {
  it('por defecto crea el canvas de vista previa de ≤1600 px y conserva el contrato de LoadedPhoto', async () => {
    stubDecoder(4000, 3000);
    const photo = await loadPhoto(jpeg());
    expect(canvases).toHaveLength(1);
    expect([photo.width, photo.height]).toEqual([4000, 3000]);
    expect([photo.previewWidth, photo.previewHeight]).toEqual([1600, 1200]);
    expect(Math.max(canvases[0].width, canvases[0].height)).toBe(PREVIEW_MAX_SIDE);
    expect(photo.preview).toBe(canvases[0]);
    expect(photo.full).toBe(bitmaps[0]);
    expect(photo.name).toBe('foto.jpg');
  });

  it('preview: true explícito se comporta igual que el valor por defecto', async () => {
    stubDecoder(1000, 500);
    const photo = await loadPhoto(jpeg(), { preview: true });
    expect(canvases).toHaveLength(1);
    expect([photo.previewWidth, photo.previewHeight]).toEqual([1000, 500]); // no se amplía
  });

  it('dispose cierra el bitmap y pone a 0 el canvas de vista previa', async () => {
    stubDecoder(4000, 3000);
    const photo = await loadPhoto(jpeg());
    photo.dispose();
    expect(bitmaps[0].close).toHaveBeenCalledTimes(1);
    expect(canvases[0].released).toBe(true);
  });
});

describe('loadPhoto: { preview: false } (lotes)', () => {
  it('no crea ningún canvas y devuelve solo lo necesario para exportar', async () => {
    stubDecoder(4000, 3000);
    const photo = await loadPhoto(jpeg(), { preview: false });
    expect(canvases).toHaveLength(0);
    expect(Object.keys(photo).sort()).toEqual(['dispose', 'full', 'height', 'name', 'width']);
    expect([photo.width, photo.height]).toEqual([4000, 3000]);
    expect(photo.full).toBe(bitmaps[0]);
  });

  it('dispose cierra el bitmap', async () => {
    stubDecoder(4000, 3000);
    const photo = await loadPhoto(jpeg(), { preview: false });
    photo.dispose();
    expect(bitmaps[0].close).toHaveBeenCalledTimes(1);
  });

  it('respeta la orientación EXIF igual que el flujo individual', async () => {
    stubDecoder(800, 600);
    await loadPhoto(jpeg('a.jpg'), { preview: false });
    await loadPhoto(jpeg('b.jpg'));
    expect(decodeCalls).toHaveLength(2);
    for (const call of decodeCalls) expect(call[1]).toEqual({ imageOrientation: 'from-image' });
  });

  it('mantiene la validación binaria y de tamaño: no llega a decodificar', async () => {
    stubDecoder(800, 600);
    const png = new File([new Uint8Array(20)], 'falsa.png', { type: 'image/png' }); // firma inválida
    await expect(loadPhoto(png, { preview: false })).rejects.toBeInstanceOf(ImageImportError);
    const mislabeled = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1])], 'engaño.png', { type: 'image/png' });
    await expect(loadPhoto(mislabeled, { preview: false })).rejects.toThrow(/contenido es JPEG/);
    await expect(loadPhoto(new File([], 'vacia.jpg'), { preview: false })).rejects.toThrow(/vacío/);
    await expect(loadPhoto(new File(['x'], 'doc.pdf'), { preview: false })).rejects.toThrow(/no compatible/);
    expect(decodeCalls).toHaveLength(0);
    expect(bitmaps).toHaveLength(0);
  });
});

describe('liberación de recursos en error', () => {
  it('una imagen demasiado grande cierra el bitmap y no crea canvas (con y sin vista previa)', async () => {
    stubDecoder(20000, 10000); // 200 MP > 150 MP
    await expect(loadPhoto(jpeg())).rejects.toThrow(/demasiado grande/);
    await expect(loadPhoto(jpeg(), { preview: false })).rejects.toThrow(/demasiado grande/);
    expect(bitmaps).toHaveLength(2);
    for (const bitmap of bitmaps) expect(bitmap.close).toHaveBeenCalledTimes(1);
    expect(canvases).toHaveLength(0);
  });

  it('si falla el dibujo de la vista previa se cierra el bitmap y se libera el canvas', async () => {
    stubDecoder(4000, 3000);
    failPreviewDraw = true;
    await expect(loadPhoto(jpeg())).rejects.toThrow(/vista previa/);
    expect(bitmaps[0].close).toHaveBeenCalledTimes(1);
    expect(canvases[0].released).toBe(true);
  });

  it('si no se puede decodificar, ImageImportError y nada queda abierto', async () => {
    vi.stubGlobal('createImageBitmap', vi.fn(async () => {
      throw new Error('decode');
    }));
    vi.stubGlobal('Image', class {
      decoding = '';
      src = '';
      naturalWidth = 0;
      naturalHeight = 0;
      async decode() {
        throw new Error('dañada');
      }
    });
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:x', revokeObjectURL: vi.fn() });
    await expect(loadPhoto(jpeg(), { preview: false })).rejects.toBeInstanceOf(ImageImportError);
    expect(canvases).toHaveLength(0);
  });
});

describe('exportPhoto con fotos cargadas sin vista previa', () => {
  it.each([
    [3072, 4080, 3072, 4080],
    [6000, 4000, 5016, 3344] // 24 MP: se limita igual que en el flujo individual
  ])('exporta %i×%i → %i×%i', async (w, h, expectedW, expectedH) => {
    stubDecoder(w, h);
    const lean = await loadPhoto(jpeg(), { preview: false });
    const result = await exportPhoto(lean, structuredClone(DEFAULT_CONFIG));
    expect([result.width, result.height]).toEqual([expectedW, expectedH]);
    expect(result.blob.type).toBe('image/jpeg');
    // Ningún canvas de vista previa: todos los creados son de trabajo de la exportación y quedan liberados.
    expect(canvases.every((canvas) => canvas.released)).toBe(true);
  });

  it('da el mismo resultado que con la foto cargada con vista previa', async () => {
    stubDecoder(4000, 3000);
    const lean = await loadPhoto(jpeg(), { preview: false });
    const full = await loadPhoto(jpeg());
    const previewCanvases = canvases.length; // solo el de la foto con vista previa
    expect(previewCanvases).toBe(1);
    const a = await exportPhoto(lean, structuredClone(DEFAULT_CONFIG));
    const afterLean = canvases.length;
    const b = await exportPhoto(full, structuredClone(DEFAULT_CONFIG));
    expect([a.width, a.height, a.downscaled]).toEqual([b.width, b.height, b.downscaled]);
    // Exportar crea los mismos canvas de trabajo con cualquiera de las dos fotos.
    expect(canvases.length - afterLean).toBe(afterLean - previewCanvases);
  });
});
