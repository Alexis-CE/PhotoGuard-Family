import type { VideoCapabilities } from '$lib/services/videoCodec';
import { browserVideoEnv, detectBrowserVideoCapabilities, probeVideoFile, type ProbedVideo } from '$lib/services/videoEnv';
import { validateVideoMeta, verifyVideoContent, VIDEO_SNIFF_BYTES } from '$lib/services/videoFormats';
import {
  processVideo,
  VideoCancelledError,
  VideoProcessError,
  type ProcessVideoOptions,
  type ProcessVideoResult,
  type VideoProgress
} from '$lib/services/videoProcessor';
import { DEFAULT_CONFIG, type ProtectionConfig } from '$lib/types/watermark';
import { download } from '$lib/utils/download';
import { LAYERS_OFF_MESSAGE } from '$lib/utils/modes';

export interface VideoStateDeps {
  capabilities: () => VideoCapabilities;
  readHead: (file: File) => Promise<Uint8Array>;
  probe: (file: File) => Promise<ProbedVideo>;
  process: (options: ProcessVideoOptions) => Promise<ProcessVideoResult>;
  download: (blob: Blob, filename: string) => void;
  createObjectURL: (blob: Blob) => string;
  revokeObjectURL: (url: string) => void;
  /** Evita que la pantalla se apague durante el proceso (si el navegador lo permite). Devuelve cómo soltarlo. */
  keepAwake: () => Promise<() => void>;
  now: () => Date;
}

async function keepAwake(): Promise<() => void> {
  try {
    const nav = navigator as unknown as { wakeLock?: { request(type: 'screen'): Promise<{ release(): Promise<void> }> } };
    const lock = await nav.wakeLock?.request('screen');
    return () => void lock?.release().catch(() => undefined);
  } catch {
    return () => undefined;
  }
}

const defaultDeps: VideoStateDeps = {
  capabilities: detectBrowserVideoCapabilities,
  readHead: async (file) => new Uint8Array(await file.slice(0, VIDEO_SNIFF_BYTES).arrayBuffer()),
  probe: probeVideoFile,
  process: (options) => processVideo(options, browserVideoEnv()),
  download,
  createObjectURL: (blob) => URL.createObjectURL(blob),
  revokeObjectURL: (url) => URL.revokeObjectURL(url),
  keepAwake,
  now: () => new Date()
};

export type VideoPhase = 'idle' | 'ready' | 'processing' | 'done';

/**
 * Estado de la pantalla «Videos». Su configuración (`config`, `layersOff`) es PROPIA: no comparte nada con Proteger
 * ni con los presets de fotografías. No guarda videos ni resultados en IndexedDB: todo vive en memoria.
 */
export class VideoState {
  file = $state.raw<File | null>(null);
  info = $state.raw<ProbedVideo | null>(null);
  previewUrl = $state<string | null>(null);

  /** Marca de agua del video (independiente de Proteger). */
  config = $state<ProtectionConfig>(structuredClone(DEFAULT_CONFIG));
  /** Patrón y Emblema desactivados a la vez (misma regla que en Proteger): bloquea el procesamiento. */
  layersOff = $state(false);

  phase = $state<VideoPhase>('idle');
  loading = $state(false);
  progress = $state.raw<VideoProgress | null>(null);
  result = $state.raw<ProcessVideoResult | null>(null);
  resultUrl = $state<string | null>(null);
  error = $state<string | null>(null);
  notice = $state<string | null>(null);
  /** El usuario aceptó procesar sin audio porque este navegador no puede conservarlo. */
  allowNoAudio = $state(false);

  readonly #deps: VideoStateDeps;
  #controller: AbortController | null = null;
  #capabilities: VideoCapabilities | null = null;

  constructor(deps: Partial<VideoStateDeps> = {}) {
    this.#deps = { ...defaultDeps, ...deps };
  }

  // ----- Capacidades y audio -----------------------------------------------------------------

  get capabilities(): VideoCapabilities {
    // Las capacidades del navegador no cambian durante la sesión: se detectan una sola vez.
    return (this.#capabilities ??= this.#deps.capabilities());
  }

  /** Aviso sobre el audio, que se muestra ANTES de procesar. */
  get audioMessage(): string | null {
    if (!this.info) return null;
    if (this.info.hasAudio === false) return 'Este video no tiene audio.';
    if (this.capabilities.audio === 'supported') {
      return this.info.hasAudio ? 'Se conservará el audio del video.' : 'Se conservará el audio si el video lo tiene.';
    }
    return 'Este navegador no puede conservar el audio: el video resultante NO tendrá sonido.';
  }

  /** Procesar exige confirmar explícitamente que el resultado saldrá sin sonido. */
  get needsNoAudioConsent(): boolean {
    return !!this.info && this.info.hasAudio !== false && this.capabilities.audio === 'unsupported';
  }

  // ----- Estado derivado ---------------------------------------------------------------------

  get busy(): boolean {
    return this.phase === 'processing' || this.loading;
  }

  get processing(): boolean {
    return this.phase === 'processing';
  }

  /** Motivo por el que no se puede procesar ahora, o null. */
  get blocker(): string | null {
    const caps = this.capabilities;
    if (!caps.canProcess) return caps.problems[0] ?? 'Este navegador no puede procesar videos.';
    if (!this.file) return 'Elige un video para empezar.';
    if (this.layersOff) return LAYERS_OFF_MESSAGE;
    if (this.needsNoAudioConsent && !this.allowNoAudio) return 'Confirma que aceptas el video sin sonido para continuar.';
    return null;
  }

  get canStart(): boolean {
    return (this.phase === 'ready' || this.phase === 'done') && this.blocker === null;
  }

  // ----- Selección ---------------------------------------------------------------------------

  /** Valida (formato, contenido, tamaño, duración y reproducibilidad) y deja el video listo. */
  async selectFile(file: File): Promise<void> {
    if (this.busy) return;
    this.loading = true;
    this.error = null;
    this.notice = null;
    try {
      const metaProblem = validateVideoMeta(file);
      if (metaProblem) {
        this.error = metaProblem;
        return;
      }
      let contentProblem: string | null;
      try {
        contentProblem = verifyVideoContent(file, await this.#deps.readHead(file));
      } catch {
        contentProblem = 'No se pudo leer el archivo.';
      }
      if (contentProblem) {
        this.error = contentProblem;
        return;
      }
      let probed: ProbedVideo;
      try {
        probed = await this.#deps.probe(file);
      } catch (error) {
        this.error = error instanceof Error ? error.message : 'No se pudo leer el video.';
        return;
      }
      this.#releaseUrls();
      this.file = file;
      this.info = probed;
      this.previewUrl = this.#deps.createObjectURL(file);
      this.result = null;
      this.progress = null;
      this.allowNoAudio = false;
      this.phase = 'ready';
    } finally {
      this.loading = false;
    }
  }

  /** Quita el video (y su resultado) y libera sus URL. La configuración de marca de agua se conserva. */
  clear(): void {
    if (this.processing) return;
    this.#releaseUrls();
    this.file = null;
    this.info = null;
    this.result = null;
    this.progress = null;
    this.error = null;
    this.notice = null;
    this.allowNoAudio = false;
    this.phase = 'idle';
  }

  resetConfig(): void {
    this.config = structuredClone(DEFAULT_CONFIG);
    this.layersOff = false;
  }

  // ----- Procesamiento -----------------------------------------------------------------------

  async start(): Promise<void> {
    if (!this.canStart || !this.file) {
      if (this.phase === 'ready' || this.phase === 'done') this.error = this.blocker;
      return;
    }
    const caps = this.capabilities;
    const format = caps.format;
    if (!format) return;
    const controller = new AbortController();
    this.#controller = controller;
    this.#revokeResultUrl();
    this.result = null;
    this.error = null;
    this.notice = null;
    this.progress = null;
    this.phase = 'processing';
    const releaseWake = await this.#deps.keepAwake();
    try {
      const result = await this.#deps.process({
        file: this.file,
        // Configuración congelada al iniciar: cambiarla durante el proceso no afecta a este video.
        config: structuredClone($state.snapshot(this.config)) as ProtectionConfig,
        format,
        keepAudio: caps.audio === 'supported',
        signal: controller.signal,
        durationHint: this.info?.duration,
        onProgress: (progress) => {
          this.progress = progress;
        },
        now: this.#deps.now()
      });
      this.result = result;
      this.resultUrl = this.#deps.createObjectURL(result.blob);
      this.phase = 'done';
      this.notice =
        result.audio === 'kept'
          ? this.info?.hasAudio === null
            ? 'Listo: el video lleva la marca de agua y se conservó su audio, si lo tenía.'
            : 'Listo: el video lleva la marca de agua y conserva el audio.'
          : this.info?.hasAudio === false
            ? 'Listo: el video lleva la marca de agua (el original no tenía audio).'
            : 'Listo: el video lleva la marca de agua, pero SIN audio.';
    } catch (error) {
      this.phase = 'ready';
      if (error instanceof VideoCancelledError) this.notice = 'Se canceló el procesamiento. No se guardó nada.';
      else if (error instanceof VideoProcessError) this.error = error.message;
      else {
        console.error(error);
        this.error = 'No se pudo procesar el video.';
      }
    } finally {
      releaseWake();
      this.progress = null;
      this.#controller = null;
    }
  }

  /** Cancela el procesamiento (el grabador se detiene y lo grabado se descarta). */
  cancel(): void {
    this.#controller?.abort();
  }

  download(): void {
    if (this.result) this.#deps.download(this.result.blob, this.result.filename);
  }

  dismissMessages(): void {
    this.error = null;
    this.notice = null;
  }

  // ----- Recursos ----------------------------------------------------------------------------

  #revokeResultUrl(): void {
    if (this.resultUrl) this.#deps.revokeObjectURL(this.resultUrl);
    this.resultUrl = null;
  }

  #releaseUrls(): void {
    if (this.previewUrl) this.#deps.revokeObjectURL(this.previewUrl);
    this.previewUrl = null;
    this.#revokeResultUrl();
  }
}

export const video = new VideoState();
