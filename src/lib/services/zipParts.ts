import { createZip, ZIP_MAX_ENTRIES, type ZipInputEntry } from './zipWriter';

/**
 * División automática de los resultados en varios ZIP según su tamaño acumulado. Cada parte se crea con
 * `createZip` (STORE) y nunca supera `maxBytes` de datos, salvo una sola foto mayor que el tope, que
 * va sola en su parte. Servicio independiente de la interfaz y de BatchQueue.
 */

/** Tope de datos por ZIP en escritorio y en móvil (el ZIP se arma en memoria). */
export const ZIP_PART_MAX_BYTES_DESKTOP = 250_000_000;
export const ZIP_PART_MAX_BYTES_MOBILE = 100_000_000;

/** Agrupa en orden: abre otra parte cuando la siguiente foto no cabe (por bytes o por cantidad). Función pura. */
export function planZipParts<T extends { size: number }>(
  items: readonly T[],
  maxBytes: number,
  maxEntries: number = ZIP_MAX_ENTRIES
): T[][] {
  if (!(maxBytes > 0)) throw new RangeError('El tamaño máximo por ZIP debe ser mayor que 0.');
  if (!(maxEntries >= 1)) throw new RangeError('El máximo de archivos por ZIP debe ser al menos 1.');
  const parts: T[][] = [];
  let current: T[] = [];
  let currentBytes = 0;
  for (const item of items) {
    const overflows = current.length > 0 && (currentBytes + item.size > maxBytes || current.length >= maxEntries);
    if (overflows) {
      parts.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += item.size;
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

export interface ZipPartFile {
  /** Nombre del archivo ZIP, p. ej. `pg-lote-261124-parte-1-de-3.zip`. */
  name: string;
  blob: Blob;
  /** 1-based */
  part: number;
  parts: number;
  photoCount: number;
  /** Bytes del ZIP generado. */
  bytes: number;
  /** Nombres finales de las fotos que contiene. */
  entryNames: string[];
}

export interface BuildZipPartsOptions {
  /** Tope de datos por ZIP. */
  maxBytes: number;
  now?: Date;
  signal?: AbortSignal;
}

function dateTag(now: Date): string {
  const yy = String(now.getFullYear()).slice(2);
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  return `${yy}${mm}${dd}`;
}

export function zipPartName(part: number, parts: number, now: Date): string {
  const base = `pg-lote-${dateTag(now)}`;
  return parts === 1 ? `${base}.zip` : `${base}-parte-${part}-de-${parts}.zip`;
}

/** Crea uno o varios ZIP con las fotos indicadas, repartidas por tamaño acumulado. */
export async function buildZipParts(entries: readonly ZipInputEntry[], options: BuildZipPartsOptions): Promise<ZipPartFile[]> {
  const now = options.now ?? new Date();
  const groups = planZipParts(
    entries.map((entry) => ({ entry, size: entry.data.size })),
    options.maxBytes
  );
  const files: ZipPartFile[] = [];
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    const groupBytes = group.reduce((sum, item) => sum + item.size, 0);
    const zip = await createZip(
      group.map((item) => item.entry),
      { now, signal: options.signal, maxTotalBytes: Math.max(options.maxBytes, groupBytes) }
    );
    files.push({
      name: zipPartName(i + 1, groups.length, now),
      blob: zip.blob,
      part: i + 1,
      parts: groups.length,
      photoCount: group.length,
      bytes: zip.blob.size,
      entryNames: zip.entries.map((info) => info.name)
    });
  }
  return files;
}