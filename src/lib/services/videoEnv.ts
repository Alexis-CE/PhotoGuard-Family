import { ensureFontsLoaded } from '$lib/engines/fontLoader';
import { detectVideoCapabilities, type VideoCapabilities } from './videoCodec';
import { validateVideoInfo, type VideoInfo } from './videoFormats';
import { createWatermarkOverlay } from './videoOverlay';
import type { AudioContextLike, FrameCanvasLike, RecorderLike, StreamLike, TrackLike, VideoEnv, VideoLike } from './videoProcessor';

/** Adaptador con las API reales del navegador (solo se usa en la aplicación; las pruebas inyectan un entorno falso). */
export function browserVideoEnv(): VideoEnv {
  return {
    createVideo: () => {
      const video = document.createElement('video');
      video.muted = false;
      return video as unknown as VideoLike;
    },
    createFrameCanvas: (width, height) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      return canvas as unknown as FrameCanvasLike;
    },
    createStream: (tracks: TrackLike[]) => new MediaStream(tracks as unknown as MediaStreamTrack[]) as unknown as StreamLike,
    createRecorder: (stream, options) => new MediaRecorder(stream as unknown as MediaStream, options) as unknown as RecorderLike,
    createAudioContext: () => {
      const w = window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
      const Ctor = w.AudioContext ?? w.webkitAudioContext;
      if (!Ctor || typeof Ctor.prototype.createMediaElementSource !== 'function' || typeof Ctor.prototype.createMediaStreamDestination !== 'function') return null;
      return new Ctor() as unknown as AudioContextLike;
    },
    createObjectURL: (blob) => URL.createObjectURL(blob),
    revokeObjectURL: (url) => URL.revokeObjectURL(url),
    createOverlay: (width, height, config) => createWatermarkOverlay(width, height, config),
    ensureFonts: (config) => ensureFontsLoaded(config),
    requestFrame: (callback) => requestAnimationFrame(() => callback()),
    cancelFrame: (handle) => cancelAnimationFrame(handle),
    isHidden: () => document.hidden,
    onVisibilityChange: (listener) => {
      document.addEventListener('visibilitychange', listener);
      return () => document.removeEventListener('visibilitychange', listener);
    },
    every: (ms, fn) => {
      const id = window.setInterval(fn, ms);
      return () => window.clearInterval(id);
    },
    now: () => performance.now()
  };
}

/** Qué puede hacer ESTE navegador (según sus API reales). */
export function detectBrowserVideoCapabilities(): VideoCapabilities {
  const hasRecorder = typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function';
  const w = typeof window === 'undefined' ? {} : (window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext });
  const AudioCtor = w.AudioContext ?? w.webkitAudioContext;
  return detectVideoCapabilities({
    mediaRecorder: hasRecorder ? MediaRecorder : null,
    canvasCapture: typeof HTMLCanvasElement !== 'undefined' && typeof HTMLCanvasElement.prototype.captureStream === 'function',
    webAudio:
      !!AudioCtor &&
      typeof AudioCtor.prototype.createMediaElementSource === 'function' &&
      typeof AudioCtor.prototype.createMediaStreamDestination === 'function',
    mediaElementCapture: typeof HTMLMediaElement !== 'undefined' && typeof (HTMLMediaElement.prototype as { captureStream?: unknown }).captureStream === 'function'
  });
}

export interface ProbedVideo extends VideoInfo {
  /** `true`/`false` si el navegador lo sabe antes de reproducir; `null` si no se puede saber. */
  hasAudio: boolean | null;
}

/** Lee los metadatos de un video (duración, tamaño) y comprueba que el navegador pueda reproducirlo. */
export function probeVideoFile(file: Blob): Promise<ProbedVideo> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    let settled = false;
    const finish = (result: ProbedVideo | Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    const timer = setTimeout(() => finish(new Error('El video tardó demasiado en abrirse.')), 20_000);
    video.preload = 'metadata';
    const conclude = () => {
      const anyVideo = video as unknown as { mozHasAudio?: boolean; audioTracks?: { length: number } };
      const hasAudio = typeof anyVideo.mozHasAudio === 'boolean' ? anyVideo.mozHasAudio : anyVideo.audioTracks ? anyVideo.audioTracks.length > 0 : null;
      const info: VideoInfo = { width: video.videoWidth, height: video.videoHeight, duration: video.duration };
      const problem = validateVideoInfo(info);
      finish(problem ? new Error(problem) : { ...info, hasAudio });
    };
    video.onloadedmetadata = () => {
      if (video.duration !== Number.POSITIVE_INFINITY) return conclude();
      // Algunos archivos (WebM grabados en el navegador) no traen su duración: saltar al final obliga a calcularla.
      video.ondurationchange = () => {
        if (Number.isFinite(video.duration)) {
          video.ondurationchange = null;
          video.currentTime = 0;
          conclude();
        }
      };
      video.currentTime = 1e101;
    };
    video.onerror = () =>
      finish(
        new Error(
          video.error?.code === 4
            ? 'Este navegador no puede reproducir este video. Algunos videos HEVC/H.265 (p. ej. de iPhone) solo se abren en Safari; prueba con otro formato o navegador.'
            : 'No se pudo leer el video: puede estar dañado o usar un formato que este navegador no entiende.'
        )
      );
    video.src = url;
  });
}