import { describe, expect, it, vi } from 'vitest';
import { buildBatchOutputName, buildOutputName } from '../src/lib/utils/files';

const day = new Date(2026, 10, 24); // 24 nov 2026

describe('buildBatchOutputName: nombres únicos dentro del lote', () => {
  it('formato pg-AAMMDD-001.jpg, -002, …', () => {
    expect(buildBatchOutputName(1, 'jpeg', day)).toBe('pg-261124-001.jpg');
    expect(buildBatchOutputName(2, 'jpeg', day)).toBe('pg-261124-002.jpg');
    expect(buildBatchOutputName(50, 'jpeg', day)).toBe('pg-261124-050.jpg');
  });

  it('usa la extensión del formato exportado', () => {
    expect(buildBatchOutputName(7, 'png', day)).toBe('pg-261124-007.png');
  });

  it('rellena mes y día con cero', () => {
    expect(buildBatchOutputName(1, 'jpeg', new Date(2027, 0, 5))).toBe('pg-270105-001.jpg');
  });

  it('las 50 posiciones de un lote son consecutivas y sin colisiones', () => {
    const names = Array.from({ length: 50 }, (_, i) => buildBatchOutputName(i + 1, 'jpeg', day));
    expect(new Set(names).size).toBe(50);
    expect(names[0]).toBe('pg-261124-001.jpg');
    expect(names[49]).toBe('pg-261124-050.jpg');
    // consecutivos: el sufijo numérico crece de uno en uno
    const numbers = names.map((n) => Number(/-(\d{3})\./.exec(n)![1]));
    expect(numbers).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  });

  it('es determinista: la misma posición da siempre el mismo nombre (un reintento conserva el nombre)', () => {
    expect(buildBatchOutputName(3, 'jpeg', day)).toBe(buildBatchOutputName(3, 'jpeg', day));
  });

  it('no usa azar', () => {
    const random = vi.spyOn(Math, 'random');
    buildBatchOutputName(1, 'jpeg', day);
    expect(random).not.toHaveBeenCalled();
    random.mockRestore();
  });

  it('seguiría siendo único por encima de 999 (4 dígitos)', () => {
    expect(buildBatchOutputName(1000, 'jpeg', day)).toBe('pg-261124-1000.jpg');
    expect(buildBatchOutputName(999, 'jpeg', day)).not.toBe(buildBatchOutputName(1000, 'jpeg', day));
  });

  it('rechaza posiciones inválidas', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => buildBatchOutputName(bad, 'jpeg', day)).toThrow(RangeError);
    }
  });
});

describe('buildOutputName (flujo individual) no cambia', () => {
  it('mantiene el formato con sufijo aleatorio de 3 caracteres', () => {
    expect(buildOutputName('jpeg', day)).toMatch(/^pg-261124-[0-9a-z]{3}\.jpg$/);
    expect(buildOutputName('png', day)).toMatch(/^pg-261124-[0-9a-z]{3}\.png$/);
  });

  it('sigue usando azar (no es el nombre de lote)', () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const first = buildOutputName('jpeg', day);
    expect(random).toHaveBeenCalled();
    random.mockRestore();
    expect(first).toMatch(/^pg-261124-[0-9a-z]{3}\.jpg$/);
  });
});
