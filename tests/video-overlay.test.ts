import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWatermarkOverlay, renderWatermarkOverlay } from '../src/lib/services/videoOverlay';
import { DEFAULT_CONFIG, type CompositionMode, type ProtectionConfig } from '../src/lib/types/watermark';

const canvases: FakeOffscreenCanvas[] = [];

class FakeOffscreenCanvas {
  released = false;
  calls: string[] = [];
  constructor(
    private w: number,
    private h: number
  ) {
    canvases.push(this);
  }
  get width() {
    return this.w;
  }
  set width(v: number) {
    this.w = v;
    if (v === 0) this.released = true;
  }
  get height() {
    return this.h;
  }
  set height(v: number) {
    this.h = v;
  }
  getContext() {
    const calls = this.calls;
    return new Proxy(
      {},
      {
        get: (_t, key) => {
          if (key === 'measureText') return (text: string) => ({ width: text.length * 10 });
          return () => {
            calls.push(String(key));
          };
        },
        set: () => true
      }
    );
  }
}

beforeEach(() => {
  canvases.length = 0;
  vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);
});
afterEach(() => vi.unstubAllGlobals());

const cfg = (mode: CompositionMode): ProtectionConfig => ({ ...structuredClone(DEFAULT_CONFIG), mode });

/** Contexto de destino que registra qué se dibuja sobre él. */
function target() {
  const calls: { op: string; args: unknown[] }[] = [];
  const ctx = new Proxy(
    {},
    {
      get: (_t, key) => (key === 'measureText' ? (text: string) => ({ width: text.length * 10 }) : (...args: unknown[]) => void calls.push({ op: String(key), args })),
      set: () => true
    }
  );
  return { ctx: ctx as never, calls };
}

describe('renderWatermarkOverlay: solo la marca de agua, sin foto ni video', () => {
  it('compone sobre una fuente transparente de 1×1 y la libera al terminar', () => {
    const t = target();
    renderWatermarkOverlay(t.ctx, 1280, 720, cfg('both'));
    const blank = canvases[0];
    expect([blank.released]).toEqual([true]);
    // Lo primero que se dibuja es esa fuente mínima (transparente), estirada al tamaño de salida.
    const firstDraw = t.calls.find((c) => c.op === 'drawImage');
    expect(firstDraw?.args[0]).toBe(blank);
    expect(firstDraw?.args.slice(1)).toEqual([0, 0, 1280, 720]);
  });

  it('usa el mismo motor que las fotos: Patrón + Emblema dibuja las dos capas', () => {
    const t = target();
    renderWatermarkOverlay(t.ctx, 800, 450, cfg('both'));
    const layerDraws = t.calls.filter((c) => c.op === 'drawImage').length - 1; // menos la fuente transparente
    expect(layerDraws).toBe(2);
  });

  it.each([
    ['pattern', 1],
    ['emblem', 1],
    ['both', 2]
  ] as const)('el modo %s dibuja %i capa(s)', (mode, layers) => {
    const t = target();
    renderWatermarkOverlay(t.ctx, 800, 450, cfg(mode));
    expect(t.calls.filter((c) => c.op === 'drawImage').length - 1).toBe(layers);
  });

  it('una capa sin texto no dibuja nada (la marca de agua queda vacía)', () => {
    const empty = cfg('both');
    empty.pattern.text = '';
    empty.emblem.text = '';
    const t = target();
    renderWatermarkOverlay(t.ctx, 800, 450, empty);
    expect(t.calls.filter((c) => c.op === 'drawImage')).toHaveLength(1); // solo la fuente transparente
  });

  it('libera la fuente transparente aunque el motor falle', () => {
    const broken = new Proxy({}, { get: () => () => { throw new Error('canvas roto'); }, set: () => true });
    expect(() => renderWatermarkOverlay(broken as never, 100, 100, cfg('both'))).toThrow('canvas roto');
    expect(canvases[0].released).toBe(true);
  });
});

describe('createWatermarkOverlay', () => {
  it('crea un canvas del tamaño pedido con la marca de agua y lo libera con release()', () => {
    const overlay = createWatermarkOverlay(640, 360, cfg('pattern'));
    const canvas = canvases.find((c) => c.width === 640);
    expect(canvas).toBeDefined();
    expect(canvas!.calls.length).toBeGreaterThan(0);
    expect(overlay.source).toBe(canvas);
    overlay.release();
    expect(canvas!.released).toBe(true);
  });
});
