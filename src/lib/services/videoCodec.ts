/**
 * Selección del formato de salida y detección de capacidades. Todo se decide con las API REALES del
 * navegador (`MediaRecorder.isTypeSupported`): nunca se promete MP4 si el navegador solo puede generar WebM.
 */

export interface VideoFormat {
  /** Tipo MIME (con códecs) que se pasa a MediaRecorder. */
  mimeType: string;
  container: 'mp4' | 'webm';
  extension: 'mp4' | 'webm';
  /** Texto para el usuario. */
  label: string;
}

/** En orden de preferencia: MP4 (H.264 + AAC) se abre en cualquier teléfono y app; WebM es el respaldo. */
const CANDIDATES: readonly VideoFormat[] = [
  { mimeType: 'video/mp4;codecs=avc1.640028,mp4a.40.2', container: 'mp4', extension: 'mp4', label: 'MP4 (H.264)' },
  { mimeType: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', container: 'mp4', extension: 'mp4', label: 'MP4 (H.264)' },
  { mimeType: 'video/mp4;codecs=avc1,mp4a.40.2', container: 'mp4', extension: 'mp4', label: 'MP4 (H.264)' },
  { mimeType: 'video/mp4', container: 'mp4', extension: 'mp4', label: 'MP4' },
  { mimeType: 'video/webm;codecs=vp9,opus', container: 'webm', extension: 'webm', label: 'WebM (VP9)' },
  { mimeType: 'video/webm;codecs=vp8,opus', container: 'webm', extension: 'webm', label: 'WebM (VP8)' },
  { mimeType: 'video/webm;codecs=vp9', container: 'webm', extension: 'webm', label: 'WebM (VP9)' },
  { mimeType: 'video/webm;codecs=vp8', container: 'webm', extension: 'webm', label: 'WebM (VP8)' },
  { mimeType: 'video/webm', container: 'webm', extension: 'webm', label: 'WebM' }
];

/** Primer formato de la lista que el navegador sabe grabar, o `null` si no puede grabar ninguno. */
export function pickVideoFormat(isTypeSupported: (mimeType: string) => boolean): VideoFormat | null {
  for (const candidate of CANDIDATES) {
    try {
      if (isTypeSupported(candidate.mimeType)) return candidate;
    } catch {
      // Un navegador que lanza ante un MIME desconocido: se prueba el siguiente.
    }
  }
  return null;
}

/** Contenedor real de un MIME ya producido por el grabador (p. ej. `video/webm;codecs=vp9,opus`). */
export function containerFromMime(mimeType: string): 'mp4' | 'webm' | null {
  const base = mimeType.split(';')[0].trim().toLowerCase();
  if (base === 'video/mp4') return 'mp4';
  if (base === 'video/webm') return 'webm';
  return null;
}

export interface VideoApiSupport {
  mediaRecorder: { isTypeSupported(mimeType: string): boolean } | null;
  /** `HTMLCanvasElement.captureStream` */
  canvasCapture: boolean;
  /** `AudioContext.createMediaElementSource` + `createMediaStreamDestination` */
  webAudio: boolean;
  /** `HTMLMediaElement.captureStream` */
  mediaElementCapture: boolean;
}

export interface VideoCapabilities {
  canProcess: boolean;
  /** Formato de salida REAL que este navegador puede generar. */
  format: VideoFormat | null;
  /** ¿Puede conservarse el audio del video original? */
  audio: 'supported' | 'unsupported';
  /** Motivos (en español) por los que no se puede procesar. */
  problems: string[];
}

export function detectVideoCapabilities(api: VideoApiSupport): VideoCapabilities {
  const problems: string[] = [];
  const format = api.mediaRecorder ? pickVideoFormat((mime) => api.mediaRecorder!.isTypeSupported(mime)) : null;
  if (!api.mediaRecorder) {
    problems.push('Este navegador no puede crear videos (no tiene MediaRecorder). Prueba con Chrome, Edge, Firefox o Safari actualizados.');
  } else if (!format) {
    problems.push('Este navegador no puede grabar ningún formato de video compatible.');
  }
  if (!api.canvasCapture) {
    problems.push('Este navegador no permite capturar el video con la marca de agua (falta captureStream). Prueba con otro navegador.');
  }
  return {
    canProcess: problems.length === 0,
    format,
    audio: api.webAudio || api.mediaElementCapture ? 'supported' : 'unsupported',
    problems
  };
}