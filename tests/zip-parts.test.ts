import { unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { buildZipParts, planZipParts, ZIP_PART_MAX_BYTES_DESKTOP, ZIP_PART_MAX_BYTES_MOBILE, zipPartName } from '../src/lib/services/zipParts';

const NOW = new Date(2026, 10, 24);
const sized = (...sizes: number[]) => sizes.map((size, i) => ({ name: `f${i + 1}.jpg`, size }));
const entry = (name: string, size: number, fill = 7) => ({ name, data: new Blob([new Uint8Array(size).fill(fill)], { type: 'image/jpeg' }) });

describe('planZipParts: reparto por tamaño acumulado', () => {
  it('todo cabe en una parte', () => {
    expect(planZipParts(sized(10, 20, 30), 100).map((part) => part.map((i) => i.size))).toEqual([[10, 20, 30]]);
  });

  it('abre otra parte cuando la siguiente foto no cabe, conservando el orden', () => {
    const parts = planZipParts(sized(40, 40, 40, 40, 40), 100);
    expect(parts.map((p) => p.map((i) => i.name))).toEqual([['f1.jpg', 'f2.jpg'], ['f3.jpg', 'f4.jpg'], ['f5.jpg']]);
  });

  it('una parte puede llenarse exactamente hasta el tope', () => {
    expect(planZipParts(sized(50, 50, 50), 100).map((p) => p.length)).toEqual([2, 1]);
  });

  it('una foto mayor que el tope va sola en su parte', () => {
    const parts = planZipParts(sized(10, 500, 10), 100);
    expect(parts.map((p) => p.map((i) => i.size))).toEqual([[10], [500], [10]]);
  });

  it('también divide por cantidad de archivos', () => {
    expect(planZipParts(sized(1, 1, 1, 1, 1), 1000, 2).map((p) => p.length)).toEqual([2, 2, 1]);
  });

  it('no pierde ni duplica fotos', () => {
    const items = sized(...Array.from({ length: 50 }, (_, i) => 10 + i));
    const flat = planZipParts(items, 300).flat();
    expect(flat).toEqual(items);
  });

  it('sin fotos no hay partes; parámetros inválidos se rechazan', () => {
    expect(planZipParts([], 100)).toEqual([]);
    expect(() => planZipParts(sized(1), 0)).toThrow(RangeError);
    expect(() => planZipParts(sized(1), 100, 0)).toThrow(RangeError);
  });

  it('los topes por defecto: 250 MB en escritorio y 100 MB en móvil', () => {
    expect(ZIP_PART_MAX_BYTES_DESKTOP).toBe(250_000_000);
    expect(ZIP_PART_MAX_BYTES_MOBILE).toBe(100_000_000);
  });
});

describe('zipPartName', () => {
  it('un solo ZIP: pg-lote-AAMMDD.zip', () => {
    expect(zipPartName(1, 1, NOW)).toBe('pg-lote-261124.zip');
  });
  it('varios: parte N de M', () => {
    expect(zipPartName(2, 3, NOW)).toBe('pg-lote-261124-parte-2-de-3.zip');
  });
});

describe('buildZipParts: ZIP reales divididos por tamaño', () => {
  it('un lote pequeño genera un solo ZIP legible con todas las fotos', async () => {
    const entries = [entry('pg-261124-001.jpg', 300, 1), entry('pg-261124-002.png', 500, 2)];
    const parts = await buildZipParts(entries, { maxBytes: 10_000, now: NOW });
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({ name: 'pg-lote-261124.zip', part: 1, parts: 1, photoCount: 2 });
    expect(parts[0].blob.type).toBe('application/zip');
    expect(parts[0].bytes).toBe(parts[0].blob.size);
    const files = unzipSync(new Uint8Array(await parts[0].blob.arrayBuffer()));
    expect(Object.keys(files)).toEqual(['pg-261124-001.jpg', 'pg-261124-002.png']);
    expect(files['pg-261124-001.jpg']).toEqual(new Uint8Array(300).fill(1));
    expect(files['pg-261124-002.png']).toEqual(new Uint8Array(500).fill(2));
  });

  it('divide automáticamente en varios ZIP cuando el tamaño acumulado lo exige', async () => {
    const entries = Array.from({ length: 5 }, (_, i) => entry(`pg-261124-00${i + 1}.jpg`, 400, i + 1));
    const parts = await buildZipParts(entries, { maxBytes: 1000, now: NOW });
    expect(parts.map((p) => p.name)).toEqual(['pg-lote-261124-parte-1-de-3.zip', 'pg-lote-261124-parte-2-de-3.zip', 'pg-lote-261124-parte-3-de-3.zip']);
    expect(parts.map((p) => p.photoCount)).toEqual([2, 2, 1]);
    // Los datos de cada parte no superan el tope y no se pierde ninguna foto.
    const all: string[] = [];
    for (const part of parts) {
      const files = unzipSync(new Uint8Array(await part.blob.arrayBuffer()));
      const dataBytes = Object.values(files).reduce((sum, f) => sum + f.length, 0);
      expect(dataBytes).toBeLessThanOrEqual(1000);
      all.push(...Object.keys(files));
      expect(Object.keys(files)).toEqual(part.entryNames);
    }
    expect(all).toEqual(entries.map((e) => e.name));
  });

  it('el contenido de cada foto es idéntico tras repartirlo en partes', async () => {
    const entries = [entry('a.jpg', 700, 9), entry('b.jpg', 700, 8), entry('c.jpg', 100, 7)];
    const parts = await buildZipParts(entries, { maxBytes: 800 });
    expect(parts).toHaveLength(2);
    const second = unzipSync(new Uint8Array(await parts[1].blob.arrayBuffer()));
    expect(second['b.jpg']).toEqual(new Uint8Array(700).fill(8));
    expect(second['c.jpg']).toEqual(new Uint8Array(100).fill(7));
  });

  it('una foto mayor que el tope se zipea sola sin error', async () => {
    const parts = await buildZipParts([entry('grande.jpg', 5000), entry('chica.jpg', 10)], { maxBytes: 1000 });
    expect(parts.map((p) => p.photoCount)).toEqual([1, 1]);
  });

  it('sin fotos no genera ZIP', async () => {
    expect(await buildZipParts([], { maxBytes: 1000 })).toEqual([]);
  });

  it('respeta la cancelación', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(buildZipParts([entry('a.jpg', 10)], { maxBytes: 1000, signal: controller.signal })).rejects.toMatchObject({ code: 'aborted' });
  });

  it('un nombre inválido se rechaza con ZipError', async () => {
    await expect(buildZipParts([entry('../mal.jpg', 10)], { maxBytes: 1000 })).rejects.toMatchObject({ code: 'invalid-name' });
  });
});
