import { describe, expect, it, vi } from 'vitest';
import { shareFiles, shareSupport, toShareFiles, type ShareNavigator } from '../src/lib/services/shareFiles';
import { formatBytes } from '../src/lib/utils/format';

const file = (name: string, size = 5, type = 'image/jpeg') => new File([new Uint8Array(size)], name, { type });
const files = (n: number) => Array.from({ length: n }, (_, i) => file(`pg-261124-00${i + 1}.jpg`));

/** Navegador falso con las capacidades indicadas. */
function nav(options: { share?: ShareNavigator['share'] | null; canShare?: ShareNavigator['canShare'] | null }): ShareNavigator {
  const result: ShareNavigator = {};
  if (options.share !== null) result.share = options.share ?? (async () => undefined);
  if (options.canShare !== null && options.canShare !== undefined) result.canShare = options.canShare;
  return result;
}
const domError = (name: string) => Object.assign(new Error(name), { name });

describe('shareSupport: comprueba canShare({ files }) antes de ofrecer compartir', () => {
  it("'all' cuando el navegador admite compartir todos los archivos a la vez", () => {
    expect(shareSupport(files(5), nav({ canShare: () => true }))).toBe('all');
  });

  it("'single' cuando solo admite un archivo por vez (no se asume que funcionen varios)", () => {
    const canShare = vi.fn((data?: ShareData) => (data?.files?.length ?? 0) === 1);
    expect(shareSupport(files(4), nav({ canShare }))).toBe('single');
    expect(canShare).toHaveBeenCalledTimes(2);
  });

  it("'none' sin Web Share API, sin canShare o sin archivos", () => {
    expect(shareSupport(files(2), nav({ share: null, canShare: () => true }))).toBe('none');
    expect(shareSupport(files(2), nav({}))).toBe('none');
    expect(shareSupport([], nav({ canShare: () => true }))).toBe('none');
    expect(shareSupport(files(2), {} as ShareNavigator)).toBe('none');
  });

  it("'none' si canShare rechaza archivos o lanza", () => {
    expect(shareSupport(files(3), nav({ canShare: () => false }))).toBe('none');
    expect(
      shareSupport(files(3), nav({
        canShare: () => {
          throw new TypeError('no');
        }
      }))
    ).toBe('none');
  });

  it("con una sola foto 'single' no aplica: o se puede o no", () => {
    expect(shareSupport(files(1), nav({ canShare: () => false }))).toBe('none');
    expect(shareSupport(files(1), nav({ canShare: () => true }))).toBe('all');
  });
});

describe('shareFiles', () => {
  it("comparte los archivos y responde 'shared' (la hoja se cerró sin error: no confirma dónde se guardaron)", async () => {
    const share = vi.fn(async () => undefined);
    const list = files(3);
    const outcome = await shareFiles(list, nav({ share, canShare: () => true }));
    expect(outcome).toEqual({ status: 'shared' });
    expect(share).toHaveBeenCalledWith({ files: list });
  });

  it("comprueba canShare otra vez y responde 'unsupported' sin llamar a share", async () => {
    const share = vi.fn(async () => undefined);
    expect(await shareFiles(files(2), nav({ share, canShare: () => false }))).toEqual({ status: 'unsupported' });
    expect(await shareFiles(files(2), nav({ share: null, canShare: () => true }))).toEqual({ status: 'unsupported' });
    expect(share).not.toHaveBeenCalled();
  });

  it("AbortError (el usuario cerró el menú) → 'cancelled', no es un error", async () => {
    const outcome = await shareFiles(files(1), nav({ share: async () => Promise.reject(domError('AbortError')), canShare: () => true }));
    expect(outcome).toEqual({ status: 'cancelled' });
  });

  it("NotAllowedError (sin gesto del usuario) → mensaje claro", async () => {
    const outcome = await shareFiles(files(1), nav({ share: async () => Promise.reject(domError('NotAllowedError')), canShare: () => true }));
    expect(outcome).toMatchObject({ status: 'failed' });
    expect((outcome as { message: string }).message).toMatch(/Vuelve a tocar/);
  });

  it('cualquier otro error → mensaje genérico con la alternativa, sin detalles técnicos', async () => {
    const outcome = await shareFiles(files(1), nav({ share: async () => Promise.reject(new TypeError('boom')), canShare: () => true }));
    expect(outcome).toMatchObject({ status: 'failed' });
    expect((outcome as { message: string }).message).toMatch(/descarga o el ZIP/);
    expect((outcome as { message: string }).message).not.toMatch(/boom|TypeError/);
  });
});

describe('toShareFiles', () => {
  it('convierte resultados en File con su nombre y tipo, de forma síncrona', () => {
    const [jpeg, png] = toShareFiles([
      { blob: new Blob(['a'], { type: 'image/jpeg' }), filename: 'pg-261124-001.jpg' },
      { blob: new Blob(['bb'], { type: 'image/png' }), filename: 'pg-261124-002.png' }
    ]);
    expect([jpeg.name, jpeg.type, jpeg.size]).toEqual(['pg-261124-001.jpg', 'image/jpeg', 1]);
    expect([png.name, png.type, png.size]).toEqual(['pg-261124-002.png', 'image/png', 2]);
  });
});

describe('formatBytes', () => {
  it('formatea con unidades legibles', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(950)).toBe('950 B');
    expect(formatBytes(1500)).toMatch(/^1[.,]5 KB$/);
    expect(formatBytes(38_400_000)).toMatch(/^38[.,]4 MB$/);
    expect(formatBytes(1_200_000_000)).toMatch(/^1[.,]2 GB$/);
    expect(formatBytes(-5)).toBe('0 B');
    expect(formatBytes(Number.NaN)).toBe('0 B');
  });
});
