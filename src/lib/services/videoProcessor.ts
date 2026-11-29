import type { ProtectionConfig } from '$lib/types/watermark';
import { containerFromMime, type VideoFormat } from './videoCodec';
import { buildVideoOutputName, chooseVideoBitrate, computeOutputSize } from './videoFrame';
import { validateVideoInfo } from './videoFormats';

/**
 * Procesamiento de un video: se REPRODUCE el original en un <video> oculto, cada fotograma se dibuja en un canvas
 * junto con la marca de agua ya renderizada, y `MediaRecorder` graba ese canvas (y el audio) en un archivo nuevo.
 * Todo ocurre en el dispositivo y en TIEMPO REAL (dura lo mismo que el video). No hay backend.
 *
 * Los recursos del navegador se reciben por inyección (`VideoEnv`) para poder probar todo sin navegador. Se liberan
 * SIEMPRE (éxito, error o cancelación): URL del archivo, pistas, grabador, contexto de audio, <video> y canvas.
 */

// ----- Contratos mínimos con el navegador ---------------------------------------------------------

export interface VideoLike {
  src: string;
  preload: string;
  playsInline: boolean;
  currentTime: number;
  readonly duration: number;
  readonly videoWidth: number;
  readonly videoHeight: number;
  readonly ended: boolean;
  readonly paused: boolean;
  readonly error: { code: number; message?: string } | null;
  play(): Promise<void>;
  pause(): void;
  load(): void;
  removeAttribute(name: string): void;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
  requestVideoFrameCallback?(callback: () => void): number;
  cancelVideoFrameCallback?(handle: number): void;
  captureStream?(): MediaStream;
}

export interface TrackLike {
  stop(): void;
}

export interface StreamLike {
  getVideoTracks(): TrackLike[];
  getAudioTracks(): TrackLike[];
  getTracks(): TrackLike[];
}

export interface FrameCanvasLike {
  width: number;
  height: number;
  getContext(type: '2d'): CanvasRenderingContext2D | null;
  captureStream(frameRate?: number): StreamLike;
}

export interface RecorderLike {
  readonly state: string;
  readonly mimeType: string;
  ondataavailable: ((event: { data: Blob }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onstop: (() => void) | null;
  start(timeslice?: number): void;
  stop(): void;
  pause(): void;
  resume(): void;
}

export interface AudioContextLike {
  createMediaElementSource(video: VideoLike): { connect(destination: unknown): void; disconnect(): void };
  createMediaStreamDestination(): { stream: StreamLike };
  resume(): Promise<void>;
  close(): Promise<void>;
}

export interface OverlayLike {
  source: CanvasImageSource;
  release(): void;
}

export interface VideoEnv {
  createVideo(): VideoLike;
  createFrameCanvas(width: number, height: number): FrameCanvasLike;
  createStream(tracks: TrackLike[]): StreamLike;
  createRecorder(
    stream: StreamLike,
    options: { mimeType: string; videoBitsPerSecond: number; audioBitsPerSecond?: number }
  ): RecorderLike;
  createAudioContext(): AudioContextLike | null;
  createObjectURL(blob: Blob): string;
  revokeObjectURL(url: string): void;
  /** Dibuja SOLO la marca de agua (transparente) a la resolución indicada. */
  createOverlay(width: number, height: number, config: ProtectionConfig): OverlayLike;
  ensureFonts(config: ProtectionConfig): Promise<void>;
  requestFrame(callback: () => void): number;
  cancelFrame(handle: number): void;
  isHidden(): boolean;
  onVisibilityChange(listener: () => void): () => void;
  /** Ejecuta `fn` cada `ms`; devuelve cómo detenerlo. */
  every(ms: number, fn: () => void): () => void;
  now(): number;
}

// ----- Errores ------------------------------------------------------------------------------------

export type VideoErrorCode = 'decode' | 'unsupported' | 'play' | 'recorder' | 'stalled' | 'empty' | 'limits' | 'canvas' | 'fonts';

export class VideoProcessError extends Error {
  constructor(
    readonly code: VideoErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'VideoProcessError';
  }
}

export class VideoCancelledError extends Error {
  constructor() {
    super('Se canceló el procesamiento del video.');
    this.name = 'VideoCancelledError';
  }
}

// ----- API ----------------------------------------------------------------------------------------

export interface VideoProgress {
  /** 0..1 */
  ratio: number;
  currentTime: number;
  duration: number;
  /** El proceso está en pausa porque la pestaña quedó oculta. */
  paused: boolean;
}

export interface ProcessVideoOptions {
  file: File;
  config: ProtectionConfig;
  format: VideoFormat;
  /** Conservar el audio del video original. */
  keepAudio: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: VideoProgress) => void;
  now?: Date;
  /** Fotogramas por segundo del video exportado. */
  frameRate?: number;
  /** Duración conocida (de la lectura previa): se usa si el navegador informa una duración infinita (p. ej. WebM sin índice). */
  durationHint?: number;
}

export interface ProcessVideoResult {
  blob: Blob;
  filename: string;
  /** MIME real producido por el grabador. */
  mimeType: string;
  container: 'mp4' | 'webm';
  width: number;
  height: number;
  duration: number;
  downscaled: boolean;
  /** 'kept': se grabó junto con el audio · 'off': el resultado no lleva audio. */
  audio: 'kept' | 'off';
}

const METADATA_TIMEOUT_MS = 20_000;
const STALL_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 15_000;
const PROGRESS_INTERVAL_MS = 150;

function describeMediaError(video: VideoLike): VideoProcessError {
  // MEDIA_ERR_SRC_NOT_SUPPORTED = 4, MEDIA_ERR_DECODE = 3
  if (video.error?.code === 4) {
    return new VideoProcessError(
      'unsupported',
      'Este navegador no puede reproducir este video. Algunos videos HEVC/H.265 (p. ej. de iPhone) solo se abren en Safari; prueba con otro formato o navegador.'
    );
  }
  return new VideoProcessError('decode', 'No se pudo leer el video: puede estar dañado o usar un formato que este navegador no entiende.');
}

/**
 * Procesa un video y devuelve el archivo con la marca de agua grabada en cada fotograma.
 * Rechaza con `VideoCancelledError` si se cancela y con `VideoProcessError` ante cualquier fallo.
 */
export async function processVideo(options: ProcessVideoOptions, env: VideoEnv): Promise<ProcessVideoResult> {
  const { file, config, format, signal } = options;
  const frameRate = options.frameRate ?? 30;
  const cleanups: (() => void)[] = [];
  const runCleanups = () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        fn();
      } catch {
        // La limpieza nunca debe ocultar el error original.
      }
    }
  };
  const throwIfAborted = () => {
    if (signal?.aborted) throw new VideoCancelledError();
  };

  let recorder: RecorderLike | null = null;
  try {
    throwIfAborted();
    try {
      await env.ensureFonts(config);
    } catch (error) {
      throw new VideoProcessError('fonts', error instanceof Error ? error.message : 'No se pudo cargar la tipografía.');
    }
    throwIfAborted();

    // 1. Abrir el video (el archivo se lee en streaming; no se copia a memoria).
    const url = env.createObjectURL(file);
    cleanups.push(() => env.revokeObjectURL(url));
    const video = env.createVideo();
    video.preload = 'auto';
    video.playsInline = true;
    cleanups.push(() => {
      video.pause();
      video.removeAttribute('src');
      video.load();
    });
    video.src = url;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => finish(new VideoProcessError('decode', 'El video tardó demasiado en abrirse.')), METADATA_TIMEOUT_MS);
      const onLoaded = () => finish();
      const onError = () => finish(describeMediaError(video));
      const onAbort = () => finish(new VideoCancelledError());
      function finish(error?: Error) {
        clearTimeout(timer);
        video.removeEventListener('loadedmetadata', onLoaded);
        video.removeEventListener('error', onError);
        signal?.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve();
      }
      video.addEventListener('loadedmetadata', onLoaded);
      video.addEventListener('error', onError);
      signal?.addEventListener('abort', onAbort);
    });
    throwIfAborted();

    const duration = Number.isFinite(video.duration) ? video.duration : (options.durationHint ?? video.duration);
    const info = { width: video.videoWidth, height: video.videoHeight, duration };
    const limitProblem = validateVideoInfo(info);
    if (limitProblem) throw new VideoProcessError('limits', limitProblem);

    // 2. Lienzo de salida y marca de agua (se renderiza UNA vez; por fotograma solo se superpone).
    const size = computeOutputSize(info.width, info.height);
    const canvas = env.createFrameCanvas(size.width, size.height);
    cleanups.push(() => {
      canvas.width = 0;
      canvas.height = 0;
    });
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new VideoProcessError('canvas', 'No se pudo preparar el lienzo para procesar el video.');
    const overlay = env.createOverlay(size.width, size.height, config);
    cleanups.push(() => overlay.release());

    // 3. Pistas: video del lienzo + (opcional) audio del original vía Web Audio, sin reproducirlo en voz alta.
    const canvasStream = canvas.captureStream(frameRate);
    cleanups.push(() => canvasStream.getTracks().forEach((track) => track.stop()));
    const tracks: TrackLike[] = [...canvasStream.getVideoTracks()];
    let audio: 'kept' | 'off' = 'off';
    if (options.keepAudio) {
      const audioContext = env.createAudioContext();
      if (audioContext) {
        const source = audioContext.createMediaElementSource(video);
        const destination = audioContext.createMediaStreamDestination();
        source.connect(destination);
        cleanups.push(() => {
          source.disconnect();
          void audioContext.close();
        });
        cleanups.push(() => destination.stream.getTracks().forEach((track) => track.stop()));
        await audioContext.resume();
        const audioTracks = destination.stream.getAudioTracks();
        tracks.push(...audioTracks);
        audio = audioTracks.length > 0 ? 'kept' : 'off';
      } else if (video.captureStream) {
        const captured = video.captureStream() as unknown as StreamLike;
        cleanups.push(() => captured.getTracks().forEach((track) => track.stop()));
        const audioTracks = captured.getAudioTracks();
        tracks.push(...audioTracks);
        audio = audioTracks.length > 0 ? 'kept' : 'off';
      }
    }
    throwIfAborted();

    // 4. Grabador.
    const chunks: Blob[] = [];
    const bitrate = chooseVideoBitrate(size.width, size.height, frameRate);
    try {
      recorder = env.createRecorder(env.createStream(tracks), {
        mimeType: format.mimeType,
        videoBitsPerSecond: bitrate,
        audioBitsPerSecond: audio === 'kept' ? 128_000 : undefined
      });
    } catch {
      throw new VideoProcessError('recorder', 'El navegador no pudo preparar la grabación del video. Prueba con otro navegador.');
    }
    const activeRecorder = recorder;
    activeRecorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) chunks.push(event.data);
    };

    // 5. Resultado de la reproducción: terminó, falló o se canceló.
    let fail!: (error: Error) => void;
    let succeed!: () => void;
    const outcome = new Promise<void>((resolve, reject) => {
      succeed = resolve;
      fail = reject;
    });
    outcome.catch(() => undefined); // evita «unhandled rejection» si falla antes de esperarlo
    const onEnded = () => succeed();
    const onVideoError = () => fail(describeMediaError(video));
    const onAbort = () => fail(new VideoCancelledError());
    video.addEventListener('ended', onEnded);
    video.addEventListener('error', onVideoError);
    signal?.addEventListener('abort', onAbort);
    activeRecorder.onerror = () => fail(new VideoProcessError('recorder', 'El navegador no pudo grabar el video. Prueba con un video más corto o con otro navegador.'));
    cleanups.push(() => {
      video.removeEventListener('ended', onEnded);
      video.removeEventListener('error', onVideoError);
      signal?.removeEventListener('abort', onAbort);
    });

    // 6. Dibujar cada fotograma + marca de agua.
    let stopped = false;
    let lastProgressAt = -Infinity;
    let lastTime = -1;
    let lastTimeChangeAt = env.now();
    let hiddenPause = false;
    let frameHandle: number | null = null;

    const emitProgress = (force = false) => {
      const now = env.now();
      if (!force && now - lastProgressAt < PROGRESS_INTERVAL_MS) return;
      lastProgressAt = now;
      options.onProgress?.({
        ratio: Math.min(1, Math.max(0, video.currentTime / duration)),
        currentTime: video.currentTime,
        duration,
        paused: hiddenPause
      });
    };
    const draw = () => {
      ctx.drawImage(video as unknown as CanvasImageSource, 0, 0, size.width, size.height);
      ctx.drawImage(overlay.source, 0, 0);
    };
    const scheduleNext = () => {
      if (stopped) return;
      frameHandle = video.requestVideoFrameCallback ? video.requestVideoFrameCallback(onFrame) : env.requestFrame(onFrame);
    };
    function onFrame() {
      if (stopped) return;
      draw();
      if (video.currentTime !== lastTime) {
        lastTime = video.currentTime;
        lastTimeChangeAt = env.now();
      }
      emitProgress();
      scheduleNext();
    }
    cleanups.push(() => {
      stopped = true;
      if (frameHandle !== null) {
        if (video.requestVideoFrameCallback && video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(frameHandle);
        else env.cancelFrame(frameHandle);
      }
    });

    // Si la pestaña se oculta, el navegador frena los fotogramas: se pausa todo para no grabar huecos.
    cleanups.push(
      env.onVisibilityChange(() => {
        if (stopped) return;
        if (env.isHidden()) {
          hiddenPause = true;
          video.pause();
          if (activeRecorder.state === 'recording') activeRecorder.pause();
          emitProgress(true);
        } else if (hiddenPause) {
          hiddenPause = false;
          lastTimeChangeAt = env.now();
          if (activeRecorder.state === 'paused') activeRecorder.resume();
          void video.play().catch(() => fail(new VideoProcessError('play', 'No se pudo reanudar el video.')));
          emitProgress(true);
        }
      })
    );
    // Vigilante: si el tiempo del video no avanza en mucho rato, algo se atascó.
    cleanups.push(
      env.every(2_000, () => {
        if (stopped || hiddenPause) return;
        if (env.now() - lastTimeChangeAt > STALL_TIMEOUT_MS) {
          fail(new VideoProcessError('stalled', 'El procesamiento se detuvo (el video dejó de avanzar). Mantén esta pestaña visible y vuelve a intentarlo.'));
        }
      })
    );

    try {
      activeRecorder.start(1000);
    } catch {
      throw new VideoProcessError('recorder', 'El navegador no pudo empezar a grabar el video. Prueba con otro navegador.');
    }
    video.currentTime = 0;
    try {
      await video.play();
    } catch {
      throw new VideoProcessError('play', 'El navegador no permitió reproducir el video para procesarlo. Vuelve a tocar «Procesar».');
    }
    draw();
    emitProgress(true);
    scheduleNext();

    await outcome;
    throwIfAborted();

    // 7. Cerrar: último fotograma, detener el grabador y esperar el último fragmento.
    stopped = true;
    draw();
    emitProgress(true);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new VideoProcessError('recorder', 'El navegador tardó demasiado en terminar el archivo.')), STOP_TIMEOUT_MS);
      if (activeRecorder.state === 'inactive') {
        clearTimeout(timer);
        resolve();
        return;
      }
      activeRecorder.onstop = () => {
        clearTimeout(timer);
        resolve();
      };
      activeRecorder.stop();
    });

    const mimeType = activeRecorder.mimeType || format.mimeType;
    const blob = new Blob(chunks, { type: mimeType });
    chunks.length = 0;
    if (blob.size === 0) throw new VideoProcessError('empty', 'El navegador generó un video vacío. Prueba con otro navegador o con un video más corto.');
    const container = containerFromMime(mimeType) ?? format.container;
    return {
      blob,
      filename: buildVideoOutputName(container, options.now),
      mimeType,
      container,
      width: size.width,
      height: size.height,
      duration,
      downscaled: size.downscaled,
      audio
    };
  } catch (error) {
    // Cancelación o fallo: se detiene el grabador (sin esperar su resultado) y se descarta lo grabado.
    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.ondataavailable = null;
        recorder.onerror = null;
        recorder.stop();
      } catch {
        // ya detenido
      }
    }
    if (error instanceof VideoCancelledError || error instanceof VideoProcessError) throw error;
    console.error(error);
    throw new VideoProcessError('decode', 'No se pudo procesar el video.');
  } finally {
    runCleanups();
  }
}
