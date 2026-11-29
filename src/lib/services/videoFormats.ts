/**
 * Formatos, límites y validación de los videos de entrada. Funciones puras: no tocan el DOM.
 */

export const VIDEO_EXTENSIONS = ['.mp4', '.m4v', '.mov', '.webm'] as const;
export const VIDEO_MIME_TYPES = ['video/mp4', 'video/x-m4v', 'video/quicktime', 'video/webm'] as const;
/** Atributo `accept` del selector de videos. */
export const VIDEO_ACCEPT = '.mp4,.m4v,.mov,.webm,video/mp4,video/quicktime,video/webm';

/** Tamaño máximo del archivo de entrada (se lee en streaming desde el disco, no se copia a memoria). */
export const VIDEO_MAX_BYTES = 500_000_000;
/** Duración máxima: el proceso se hace en tiempo real, así que dura lo mismo que el video. */
export const VIDEO_MAX_DURATION_S = 300;
/** Resolución máxima de entrada (4K UHD). Por encima, algunos dispositivos no pueden decodificar con fluidez. */
export const VIDEO_MAX_INPUT_PIXELS = 3840 * 2160;
/** El video exportado se reduce para que su lado largo no pase de esto. */
export const VIDEO_MAX_OUTPUT_LONG_SIDE = 1920;
/** Bytes iniciales que se leen para comprobar el contenedor. */
export const VIDEO_SNIFF_BYTES = 16;

export type VideoContainer = 'mp4' | 'webm';

export interface VideoInfo {
  width: number;
  height: number;
  /** Segundos */
  duration: number;
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot).toLowerCase();
}

function megabytes(bytes: number): string {
  return `${Math.round(bytes / 1_000_000)} MB`;
}

/** Valida nombre, tipo y tamaño. Devuelve el motivo en español o `null` si es aceptable. */
export function validateVideoMeta(file: Pick<File, 'name' | 'type' | 'size'>): string | null {
  const extension = extensionOf(file.name);
  if (!(VIDEO_EXTENSIONS as readonly string[]).includes(extension)) {
    return `Formato no compatible${extension ? ` (${extension})` : ''}. Usa un video MP4, MOV, M4V o WEBM.`;
  }
  if (file.type && !(VIDEO_MIME_TYPES as readonly string[]).includes(file.type.toLowerCase())) {
    return `El tipo de archivo (${file.type}) no es un video compatible. Usa MP4, MOV, M4V o WEBM.`;
  }
  if (file.size === 0) return 'El archivo está vacío.';
  if (file.size > VIDEO_MAX_BYTES) {
    return `El video pesa ${megabytes(file.size)} y el máximo es ${megabytes(VIDEO_MAX_BYTES)}.`;
  }
  return null;
}

/** Contenedor real según los primeros bytes (no se confía solo en la extensión). */
export function sniffVideoContainer(head: Uint8Array): VideoContainer | null {
  // WebM / Matroska: cabecera EBML 1A 45 DF A3.
  if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return 'webm';
  // MP4 / MOV: un «átomo» con tipo en los bytes 4–8. `ftyp` es lo habitual; QuickTime antiguo empieza por otros átomos.
  if (head.length >= 8) {
    const type = String.fromCharCode(head[4], head[5], head[6], head[7]);
    if (['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot'].includes(type)) return 'mp4';
  }
  return null;
}

/** Comprueba que el contenido coincida con la extensión. */
export function verifyVideoContent(file: Pick<File, 'name'>, head: Uint8Array): string | null {
  const container = sniffVideoContainer(head);
  const extension = extensionOf(file.name);
  if (container === null) return 'El contenido no parece un video (MP4, MOV o WEBM). El archivo puede estar dañado.';
  if (extension === '.webm' && container !== 'webm') return 'El archivo se llama .webm, pero su contenido es MP4/MOV.';
  if (extension !== '.webm' && container === 'webm') return `El archivo se llama ${extension}, pero su contenido es WEBM.`;
  return null;
}

/** Valida las propiedades reales del video (tras leer sus metadatos). */
export function validateVideoInfo(info: VideoInfo): string | null {
  if (!Number.isFinite(info.duration) || info.duration <= 0) {
    return 'No se pudo conocer la duración del video. Puede estar dañado o ser una transmisión en vivo.';
  }
  if (!(info.width > 0) || !(info.height > 0)) return 'No se pudo leer el tamaño de las imágenes del video.';
  if (info.duration > VIDEO_MAX_DURATION_S) {
    return `El video dura ${formatDuration(info.duration)} y el máximo es ${formatDuration(VIDEO_MAX_DURATION_S)}. Córtalo en partes más cortas.`;
  }
  if (info.width * info.height > VIDEO_MAX_INPUT_PIXELS) {
    return `La resolución (${info.width}×${info.height}) es demasiado alta. El máximo es 4K (3840×2160).`;
  }
  return null;
}

/** «0:07», «3:25», «1:02:09» */
export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
