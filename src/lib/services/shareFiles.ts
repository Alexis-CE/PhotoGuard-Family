/**
 * Compartir fotografías con la hoja nativa del sistema (Web Share API con archivos). Es la vía preferida en
 * móviles: desde ahí el usuario puede elegir «Guardar imagen» o su app de fotos.
 *
 * IMPORTANTE: esta API NO informa dónde terminaron los archivos. Un `share()` resuelto solo significa que la
 * hoja se mostró y se cerró sin error; nunca debe presentarse como «guardado en Galería».
 */

export type ShareSupport = 'all' | 'single' | 'none';

export interface ShareNavigator {
  share?: (data: ShareData) => Promise<void>;
  canShare?: (data?: ShareData) => boolean;
}

export type ShareOutcome =
  | { status: 'shared' }
  | { status: 'cancelled' }
  | { status: 'unsupported' }
  | { status: 'failed'; message: string };

function can(nav: ShareNavigator, files: File[]): boolean {
  try {
    return typeof nav.canShare === 'function' && nav.canShare({ files }) === true;
  } catch {
    return false;
  }
}

/**
 * ¿Qué admite este navegador? 'all': todas las fotos en una sola hoja · 'single': solo de una en una ·
 * 'none': no hay compartir con archivos. Comprueba `canShare({ files })`: no se asume que varios archivos funcionen.
 */
export function shareSupport(files: File[], nav: ShareNavigator = globalThis.navigator as ShareNavigator): ShareSupport {
  if (files.length === 0 || !nav || typeof nav.share !== 'function' || typeof nav.canShare !== 'function') return 'none';
  if (can(nav, files)) return 'all';
  if (files.length > 1 && can(nav, [files[0]])) return 'single';
  return 'none';
}

/** Convierte resultados en `File` (necesario para compartir). Se hace de forma síncrona para no perder el gesto del usuario. */
export function toShareFiles(items: readonly { blob: Blob; filename: string }[]): File[] {
  return items.map((item) => new File([item.blob], item.filename, { type: item.blob.type || 'application/octet-stream' }));
}

/** Abre la hoja de compartir. Debe llamarse directamente desde el gesto del usuario (toque en un botón). */
export async function shareFiles(files: File[], nav: ShareNavigator = globalThis.navigator as ShareNavigator): Promise<ShareOutcome> {
  if (!nav || typeof nav.share !== 'function' || !can(nav, files)) return { status: 'unsupported' };
  try {
    await nav.share({ files });
    return { status: 'shared' };
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    if (name === 'AbortError') return { status: 'cancelled' };
    if (name === 'NotAllowedError') {
      return { status: 'failed', message: 'El navegador no permitió abrir el menú de compartir. Vuelve a tocar el botón.' };
    }
    return { status: 'failed', message: 'No se pudo abrir el menú de compartir. Usa la descarga o el ZIP.' };
  }
}