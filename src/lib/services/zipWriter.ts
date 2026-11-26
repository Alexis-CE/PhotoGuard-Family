import { Zip, ZipPassThrough } from 'fflate';

/**
 * Escritor de archivos ZIP para las fotografías ya procesadas. Servicio independiente: no usa DOM,
 * IndexedDB, BatchQueue ni el motor de imágenes. Todo ocurre en memoria, localmente.
 *
 * - Usa `fflate` (`Zip` + `ZipPassThrough`): método STORE (sin compresión), porque JPEG y PNG ya
 *   vienen comprimidos; el CRC32 y las cabeceras los calcula la librería.
 * - Valida los nombres (sin rutas, sin traversal, sin nombres inválidos en Windows/macOS/Linux) y evita
 *   duplicados dentro del archivo, antes de leer ningún dato.
 * - Comprueba cantidad y tamaños antes de generar. La partición automática en varios ZIP NO está aquí.
 */

/** Tope por defecto de archivos por ZIP. */
export const ZIP_MAX_ENTRIES = 1000;
/**
 * Tope por defecto de bytes de datos por ZIP (el ZIP se arma en memoria). El formato clásico (sin ZIP64) admite
 * hasta 4 GiB y 65 535 entradas: son los límites duros que ningún `option` puede superar.
 */
export const ZIP_MAX_TOTAL_BYTES = 1_000_000_000;
export const ZIP_FORMAT_MAX_ENTRIES = 65_535;
export const ZIP_FORMAT_MAX_BYTES = 0xffff_ffff;

/** Longitud máxima de un nombre, en bytes UTF-8 (límite habitual de los sistemas de archivos). */
export const ZIP_MAX_NAME_BYTES = 255;

const READ_CHUNK_BYTES = 1024 * 1024;

export type ZipErrorCode =
  | 'empty-input'
  | 'invalid-entry'
  | 'invalid-name'
  | 'duplicate-name'
  | 'too-many-files'
  | 'too-large'
  | 'read-failed'
  | 'aborted';

export class ZipError extends Error {
  constructor(
    readonly code: ZipErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'ZipError';
  }
}

export interface ZipInputEntry {
  /** Nombre del archivo dentro del ZIP (sin carpetas). */
  name: string;
  data: Blob;
}

export interface ZipOptions {
  /** Máximo de archivos (nunca más de 65 535). Por defecto ZIP_MAX_ENTRIES. */
  maxEntries?: number;
  /** Máximo de bytes de datos (nunca más de 4 GiB). Por defecto ZIP_MAX_TOTAL_BYTES. */
  maxTotalBytes?: number;
  /** 'rename' (por defecto): `foto.jpg`, `foto (2).jpg`… · 'error': rechaza el duplicado. */
  onDuplicate?: 'rename' | 'error';
  /** Fecha de modificación guardada en cada entrada. Por defecto, ahora. */
  now?: Date;
  signal?: AbortSignal;
}

export interface ZipEntryInfo {
  requestedName: string;
  /** Nombre final dentro del ZIP (distinto del pedido si se renombró por duplicado). */
  name: string;
  size: number;
  crc32: number;
}

export interface ZipResult {
  blob: Blob;
  entries: ZipEntryInfo[];
  /** Suma de los bytes de datos de las entradas. */
  totalBytes: number;
  /** Cuántos nombres hubo que cambiar por duplicados. */
  renamed: number;
}

// ---------------------------------------------------------------------------------------------
// Nombres
// ---------------------------------------------------------------------------------------------

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
/** Control C0/C1, DEL, y caracteres que Windows no admite en un nombre (incluye `/` y `\`). */
// eslint-disable-next-line no-control-regex
const FORBIDDEN_CHARS = /[\u0000-\u001f\u007f-\u009f<>:"/\\|?*]/;
/** Invisibles y de control bidireccional (permiten ocultar la extensión real de un archivo). */
const DECEPTIVE_CHARS = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else return true;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** Mensaje de error si el nombre no es aceptable como entrada de un ZIP plano; `null` si es válido. */
export function validateZipEntryName(name: unknown): string | null {
  if (typeof name !== 'string') return 'el nombre no es texto';
  if (name.trim() === '') return 'el nombre está vacío';
  if (name !== name.trim()) return 'el nombre empieza o termina con espacios';
  if (/^\.+$/.test(name)) return 'el nombre no puede ser «.» ni «..»';
  if (name.endsWith('.')) return 'el nombre no puede terminar en punto';
  if (name.includes('/') || name.includes('\\')) return 'no se permiten carpetas ni rutas';
  if (name.includes('..')) return 'no se permite «..» en el nombre';
  if (/^[a-zA-Z]:/.test(name)) return 'no se permiten letras de unidad';
  if (FORBIDDEN_CHARS.test(name)) return 'contiene caracteres no permitidos';
  if (DECEPTIVE_CHARS.test(name)) return 'contiene caracteres invisibles o de dirección de texto';
  if (hasLoneSurrogate(name)) return 'contiene caracteres Unicode inválidos';
  if (WINDOWS_RESERVED.test(name)) return 'es un nombre reservado del sistema';
  if (new TextEncoder().encode(name).length > ZIP_MAX_NAME_BYTES) return `supera ${ZIP_MAX_NAME_BYTES} bytes`;
  return null;
}

/** Clave de comparación: sin distinguir mayúsculas ni formas Unicode equivalentes (Windows y macOS no distinguen). */
function nameKey(name: string): string {
  return name.normalize('NFC').toLowerCase();
}

function splitExtension(name: string): { base: string; ext: string } {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || name.length - dot > 11) return { base: name, ext: '' };
  return { base: name.slice(0, dot), ext: name.slice(dot) };
}

/**
 * Nombres finales sin duplicados, conservando el orden. Un duplicado se renombra `base (2).ext`, `base (3).ext`…
 * comprobando también contra los nombres que ya existen o vendrán después. Función pura.
 */
export function uniqueZipNames(names: readonly string[], onDuplicate: 'rename' | 'error' = 'rename'): string[] {
  const reserved = new Set(names.map(nameKey));
  const used = new Set<string>();
  const result: string[] = [];
  for (const name of names) {
    let candidate = name;
    if (used.has(nameKey(candidate))) {
      if (onDuplicate === 'error') {
        throw new ZipError('duplicate-name', `El nombre «${name}» está repetido.`);
      }
      const { base, ext } = splitExtension(name);
      for (let n = 2; ; n++) {
        candidate = `${base} (${n})${ext}`;
        const key = nameKey(candidate);
        if (!used.has(key) && !reserved.has(key)) break;
      }
    }
    used.add(nameKey(candidate));
    result.push(candidate);
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Generación
// ---------------------------------------------------------------------------------------------

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new ZipError('aborted', 'Se canceló la creación del ZIP.');
}

/** Valida todo ANTES de leer datos: lista, nombres, duplicados, cantidad y tamaños. */
function plan(entries: readonly ZipInputEntry[], options: ZipOptions): { names: string[]; totalBytes: number } {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new ZipError('empty-input', 'No hay archivos para el ZIP.');
  }
  const maxEntries = Math.min(options.maxEntries ?? ZIP_MAX_ENTRIES, ZIP_FORMAT_MAX_ENTRIES);
  const maxTotalBytes = Math.min(options.maxTotalBytes ?? ZIP_MAX_TOTAL_BYTES, ZIP_FORMAT_MAX_BYTES);
  if (entries.length > maxEntries) {
    throw new ZipError('too-many-files', `Demasiados archivos para un ZIP (${entries.length}; máximo ${maxEntries}).`);
  }

  let totalBytes = 0;
  for (const entry of entries) {
    if (!entry || !(entry.data instanceof Blob)) {
      throw new ZipError('invalid-entry', 'Cada entrada del ZIP debe tener un nombre y un Blob.');
    }
    const problem = validateZipEntryName(entry.name);
    if (problem) {
      throw new ZipError('invalid-name', `Nombre no válido para el ZIP («${String(entry.name)}»): ${problem}.`);
    }
    if (entry.data.size > ZIP_FORMAT_MAX_BYTES) {
      throw new ZipError('too-large', `«${entry.name}» es demasiado grande para un ZIP.`);
    }
    totalBytes += entry.data.size;
  }
  if (totalBytes > maxTotalBytes) {
    throw new ZipError('too-large', `El contenido del ZIP (${totalBytes} bytes) supera el máximo de ${maxTotalBytes} bytes.`);
  }

  return { names: uniqueZipNames(entries.map((entry) => entry.name), options.onDuplicate ?? 'rename'), totalBytes };
}

/**
 * Crea un ZIP (método STORE) con las entradas indicadas. Rechaza con `ZipError` si algo no es válido,
 * sin haber leído ningún dato. Lee cada Blob por tramos de 1 MiB.
 */
export async function createZip(entries: readonly ZipInputEntry[], options: ZipOptions = {}): Promise<ZipResult> {
  const { signal } = options;
  throwIfAborted(signal);
  const { names, totalBytes } = plan(entries, options);
  const now = options.now ?? new Date();

  const parts: Blob[] = [];
  let pending: Uint8Array[] = [];
  let failure: Error | null = null;

  /** Lo ya generado pasa a un Blob (el navegador puede alojarlo fuera del heap de JavaScript). */
  const flush = () => {
    if (pending.length > 0) {
      parts.push(new Blob(pending as BlobPart[]));
      pending = [];
    }
  };

  const zip = new Zip((error, chunk) => {
    if (error) failure = error;
    else pending.push(chunk);
  });

  const infos: ZipEntryInfo[] = [];
  try {
    for (let i = 0; i < entries.length; i++) {
      throwIfAborted(signal);
      const { data } = entries[i];
      const file = new ZipPassThrough(names[i]);
      file.mtime = now;
      zip.add(file);

      try {
        if (data.size === 0) {
          file.push(new Uint8Array(0), true);
        } else {
          for (let offset = 0; offset < data.size; offset += READ_CHUNK_BYTES) {
            throwIfAborted(signal);
            const end = Math.min(offset + READ_CHUNK_BYTES, data.size);
            const bytes = new Uint8Array(await data.slice(offset, end).arrayBuffer());
            file.push(bytes, end === data.size);
          }
        }
      } catch (error) {
        if (error instanceof ZipError) throw error;
        throw new ZipError('read-failed', `No se pudo leer «${entries[i].name}».`);
      }
      if (failure) throw failure;
      flush();
      infos.push({ requestedName: entries[i].name, name: names[i], size: data.size, crc32: file.crc >>> 0 });
    }
    zip.end();
    if (failure) throw failure;
    flush();
  } finally {
    zip.terminate();
  }

  return {
    blob: new Blob(parts, { type: 'application/zip' }),
    entries: infos,
    totalBytes,
    renamed: infos.filter((info) => info.requestedName !== info.name).length
  };
}
