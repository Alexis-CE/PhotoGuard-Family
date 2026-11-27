import { SNIFF_BYTES, validateFileMeta, verifyImageContent } from '$lib/utils/files';

/**
 * Validación de una foto ANTES de procesarla (al seleccionarla): nombre/extensión, tamaño y firma binaria.
 * Devuelve el motivo en español, o `null` si la foto es válida. Es la misma comprobación que usa Proteger.
 */
export async function validateImageFile(file: File): Promise<string | null> {
  const metaError = validateFileMeta(file);
  if (metaError) return metaError;
  try {
    const head = new Uint8Array(await file.slice(0, SNIFF_BYTES).arrayBuffer());
    return verifyImageContent(file, head);
  } catch {
    return 'No se pudo leer el archivo.';
  }
}
