import { describe, expect, it } from 'vitest';
import type { Canvas2D, Ctx2D } from '../src/lib/engines/canvas';
import { renderComposition } from '../src/lib/engines/render';
import { parseProtectionConfig } from '../src/lib/services/presetValidation';
import { DEFAULT_CONFIG, type CompositionMode } from '../src/lib/types/watermark';
import { layerState, toggleLayer, withoutLayers, type LayerTarget } from '../src/lib/utils/modes';

describe('layerState: dos checkboxes reflejan config.mode', () => {
  it.each([
    ['pattern', false, { pattern: true, emblem: false }],
    ['emblem', false, { pattern: false, emblem: true }],
    ['both', false, { pattern: true, emblem: true }],
    // «Ninguno» conserva el último modo, pero ambos checkboxes se ven desmarcados.
    ['both', true, { pattern: false, emblem: false }],
    ['pattern', true, { pattern: false, emblem: false }]
  ] as [CompositionMode, boolean, { pattern: boolean; emblem: boolean }][])('%s (off=%s)', (mode, off, expected) => {
    expect(layerState(mode, off)).toEqual(expected);
  });
});

describe('toggleLayer: transiciones', () => {
  it.each([
    // [modo, off, componente, marcado] → [modo, off]
    ['pattern', false, 'emblem', true, 'both', false],
    ['emblem', false, 'pattern', true, 'both', false],
    ['both', false, 'pattern', false, 'emblem', false],
    ['both', false, 'emblem', false, 'pattern', false],
    ['pattern', false, 'pattern', false, 'pattern', true],
    ['emblem', false, 'emblem', false, 'emblem', true],
    ['emblem', true, 'pattern', true, 'pattern', false],
    ['pattern', true, 'emblem', true, 'emblem', false]
  ] as [CompositionMode, boolean, LayerTarget, boolean, CompositionMode, boolean][])(
    '%s off=%s, %s=%s → %s off=%s',
    (mode, off, target, checked, expectedMode, expectedOff) => {
      expect(toggleLayer(mode, off, target, checked)).toEqual({ mode: expectedMode, layersOff: expectedOff });
    }
  );

  it('al dejar ambos desactivados se conserva el último modo válido (para que siga siendo guardable)', () => {
    const step = toggleLayer('both', false, 'pattern', false); // solo emblema
    const off = toggleLayer(step.mode, step.layersOff, 'emblem', false);
    expect(off).toEqual({ mode: 'emblem', layersOff: true });
  });

  it('desactivar y volver a activar un componente regresa a la combinación híbrida', () => {
    const a = toggleLayer('both', false, 'pattern', false);
    expect(toggleLayer(a.mode, a.layersOff, 'pattern', true)).toEqual({ mode: 'both', layersOff: false });
  });

  it('el modo resultante siempre es uno de los tres válidos en presets', () => {
    for (const mode of ['pattern', 'emblem', 'both'] as const) {
      for (const off of [false, true]) {
        for (const target of ['pattern', 'emblem'] as const) {
          for (const checked of [true, false]) {
            const next = toggleLayer(mode, off, target, checked);
            expect(['pattern', 'emblem', 'both']).toContain(next.mode);
          }
        }
      }
    }
  });
});

describe('compatibilidad con presets que guardaron el modo híbrido', () => {
  it("un preset con mode 'both' sigue siendo válido y se ve como Patrón + Emblema marcados", () => {
    const parsed = parseProtectionConfig(structuredClone({ ...DEFAULT_CONFIG, mode: 'both' }));
    expect(parsed.mode).toBe('both');
    expect(layerState(parsed.mode, false)).toEqual({ pattern: true, emblem: true });
  });

  it('aplicar la configuración no deja el editor en «ninguno» ni pierde estilos', () => {
    const parsed = parseProtectionConfig(structuredClone(DEFAULT_CONFIG));
    expect(parsed.pattern).toEqual(DEFAULT_CONFIG.pattern);
    expect(parsed.emblem).toEqual(DEFAULT_CONFIG.emblem);
  });
});

describe('withoutLayers: ninguna capa de protección', () => {
  function fakeCtx() {
    const calls: string[] = [];
    const ctx = new Proxy(
      {},
      {
        get: (_t, key) =>
          key === 'measureText'
            ? (text: string) => ({ width: text.length * 10 })
            : () => {
                calls.push(String(key));
              },
        set: () => true
      }
    );
    return { ctx: ctx as unknown as Ctx2D, calls };
  }

  it('no muta la configuración original', () => {
    const original = structuredClone(DEFAULT_CONFIG);
    withoutLayers(original);
    expect(original).toEqual(DEFAULT_CONFIG);
  });

  it('el motor dibuja solo la foto: sin capas, sin texto', () => {
    const target = fakeCtx();
    const layer = fakeCtx();
    const fakeLayer = { width: 100, height: 100, getContext: () => layer.ctx } as unknown as Canvas2D;
    renderComposition(target.ctx, {} as CanvasImageSource, 600, 400, withoutLayers({ ...DEFAULT_CONFIG, mode: 'both' }), {
      layerFactory: () => fakeLayer
    });
    expect(target.calls.filter((c) => c === 'drawImage')).toHaveLength(1);
    expect(layer.calls).toHaveLength(0);
  });

  it('con capas activas, el mismo render sí dibuja las dos capas (control)', () => {
    const target = fakeCtx();
    const layer = fakeCtx();
    const fakeLayer = { width: 100, height: 100, getContext: () => layer.ctx } as unknown as Canvas2D;
    renderComposition(target.ctx, {} as CanvasImageSource, 600, 400, { ...structuredClone(DEFAULT_CONFIG), mode: 'both' }, {
      layerFactory: () => fakeLayer
    });
    expect(target.calls.filter((c) => c === 'drawImage')).toHaveLength(3);
  });
});
