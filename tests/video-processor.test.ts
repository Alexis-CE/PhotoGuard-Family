import { describe, expect, it, vi } from 'vitest';
import type { VideoFormat } from '../src/lib/services/videoCodec';
import {
  processVideo,
  VideoCancelledError,
  VideoProcessError,
  type ProcessVideoOptions,
  type VideoEnv,
  type VideoProgress
} from '../src/lib/services/videoProcessor';
import { DEFAULT_CONFIG } from '../src/lib/types/watermark';

const MP4: VideoFormat = { mimeType: 'video/mp4;codecs=avc1.640028,mp4a.40.2', container: 'mp4', extension: 'mp4', label: 'MP4 (H.264)' };
const NOW = new Date(2026, 10, 27, 9, 5, 7);
const flush = async (times = 4) => {
  for (let i = 0; i < times; i++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
};

// ---------------------------------------------------------------------------------------------
// Entorno falso: registra todo lo que se crea, se usa y se libera.
// ---------------------------------------------------------------------------------------------

class FakeVideo {
  listeners = new Map<string, Set<() => void>>();
  _src = '';
  preload = '';
  playsInline = false;
  currentTime = 0;
  duration = 10;
  videoWidth = 1280;
  videoHeight = 720;
  ended = false;
  paused = true;
  error: { code: number } | null = null;
  playImpl: () => Promise<void> = async () => undefined;
  autoMetadata: 'ok' | 'error' | 'none' = 'ok';
  log = { removedSrc: false, loaded: 0, pauses: 0, plays: 0 };
  requestVideoFrameCallback = undefined;
  captureStreamImpl: (() => FakeStream) | undefined = undefined;
  get src() {
    return this._src;
  }
  set src(value: string) {
    this._src = value;
    if (value && this.autoMetadata !== 'none') queueMicrotask(() => this.emit(this.autoMetadata === 'ok' ? 'loadedmetadata' : 'error'));
  }
  addEventListener(type: string, fn: () => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: () => void) {
    this.listeners.get(type)?.delete(fn);
  }
  emit(type: string) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn();
  }
  listenerCount() {
    return [...this.listeners.values()].reduce((n, s) => n + s.size, 0);
  }
  async play() {
    this.log.plays++;
    await this.playImpl();
    this.paused = false;
  }
  pause() {
    this.log.pauses++;
    this.paused = true;
  }
  load() {
    this.log.loaded++;
  }
  removeAttribute(name: string) {
    if (name === 'src') {
      this._src = '';
      this.log.removedSrc = true;
    }
  }
}

class FakeTrack {
  stopped = false;
  constructor(public kind: 'video' | 'audio' = 'video') {}
  stop() {
    this.stopped = true;
  }
}
class FakeStream {
  constructor(
    public video: FakeTrack[] = [],
    public audio: FakeTrack[] = []
  ) {}
  getVideoTracks() {
    return this.video;
  }
  getAudioTracks() {
    return this.audio;
  }
  getTracks() {
    return [...this.video, ...this.audio];
  }
}

class FakeCtx {
  calls: string[] = [];
  drawImage(source: unknown) {
    this.calls.push(source === overlayMarker ? 'overlay' : 'video');
  }
}
const overlayMarker = { overlay: true };

class FakeCanvas {
  ctx = new FakeCtx();
  stream = new FakeStream([new FakeTrack('video')]);
  frameRate: number | undefined;
  constructor(
    public width: number,
    public height: number
  ) {}
  getContext() {
    return this.ctx as unknown as CanvasRenderingContext2D;
  }
  captureStream(rate?: number) {
    this.frameRate = rate;
    return this.stream;
  }
}

class FakeRecorder {
  state = 'inactive';
  mimeType: string;
  chunkSize = 4000;
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onstop: (() => void) | null = null;
  log = { started: false, stopped: 0, paused: 0, resumed: 0 };
  startImpl: () => void = () => undefined;
  constructor(
    public stream: FakeStream,
    public options: { mimeType: string; videoBitsPerSecond: number; audioBitsPerSecond?: number }
  ) {
    this.mimeType = options.mimeType;
  }
  start() {
    this.startImpl();
    this.state = 'recording';
    this.log.started = true;
  }
  stop() {
    this.log.stopped++;
    this.state = 'inactive';
    // Un grabador real entrega el último fragmento y luego avisa.
    queueMicrotask(() => {
      if (this.chunkSize > 0) this.ondataavailable?.({ data: new Blob([new Uint8Array(this.chunkSize)]) });
      this.onstop?.();
    });
  }
  pause() {
    this.log.paused++;
    this.state = 'paused';
  }
  resume() {
    this.log.resumed++;
    this.state = 'recording';
  }
}

function makeEnv(setup: { audioContext?: boolean; captureStreamAudio?: boolean; recorderMime?: string; fontsFail?: boolean } = {}) {
  const log = {
    urlsCreated: [] as string[],
    urlsRevoked: [] as string[],
    overlays: [] as { width: number; height: number; released: boolean }[],
    fontsCalls: 0,
    audioClosed: 0,
    sourceDisconnected: 0,
    audioConnected: 0,
    audioResumed: 0,
    recorderOptions: [] as FakeRecorder['options'][],
    intervals: [] as { fn: () => void; cleared: boolean }[],
    visibilityRemoved: 0
  };
  const video = new FakeVideo();
  const canvases: FakeCanvas[] = [];
  const recorders: FakeRecorder[] = [];
  const frameQueue = new Map<number, () => void>();
  let nextFrame = 1;
  let hidden = false;
  let visibilityListener: (() => void) | null = null;
  let clock = 0;
  const audioStream = new FakeStream([], [new FakeTrack('audio')]);
  video.captureStreamImpl = setup.captureStreamAudio ? () => new FakeStream([], [new FakeTrack('audio')]) : undefined;
  (video as unknown as { captureStream?: () => unknown }).captureStream = video.captureStreamImpl;

  const env: VideoEnv = {
    createVideo: () => video,
    createFrameCanvas: (w, h) => {
      const canvas = new FakeCanvas(w, h);
      canvases.push(canvas);
      return canvas as never;
    },
    createStream: (tracks) => {
      const all = tracks as FakeTrack[];
      return new FakeStream(all.filter((t) => t.kind === 'video'), all.filter((t) => t.kind === 'audio')) as never;
    },
    createRecorder: (stream, options) => {
      const recorder = new FakeRecorder(stream as unknown as FakeStream, options);
      if (setup.recorderMime) recorder.mimeType = setup.recorderMime;
      log.recorderOptions.push(options);
      recorders.push(recorder);
      return recorder;
    },
    createAudioContext: () =>
      setup.audioContext === false
        ? null
        : {
            createMediaElementSource: () => ({
              connect: () => void log.audioConnected++,
              disconnect: () => void log.sourceDisconnected++
            }),
            createMediaStreamDestination: () => ({ stream: audioStream }),
            resume: async () => void log.audioResumed++,
            close: async () => void log.audioClosed++
          },
    createObjectURL: () => {
      const url = `blob:video-${log.urlsCreated.length + 1}`;
      log.urlsCreated.push(url);
      return url;
    },
    revokeObjectURL: (url) => void log.urlsRevoked.push(url),
    createOverlay: (width, height) => {
      const entry = { width, height, released: false };
      log.overlays.push(entry);
      return { source: overlayMarker as unknown as CanvasImageSource, release: () => void (entry.released = true) };
    },
    ensureFonts: async () => {
      log.fontsCalls++;
      if (setup.fontsFail) throw new Error('No se pudo cargar la tipografía «inter».');
    },
    requestFrame: (callback) => {
      const id = nextFrame++;
      frameQueue.set(id, callback);
      return id;
    },
    cancelFrame: (id) => void frameQueue.delete(id),
    isHidden: () => hidden,
    onVisibilityChange: (listener) => {
      visibilityListener = listener;
      return () => {
        visibilityListener = null;
        log.visibilityRemoved++;
      };
    },
    every: (_ms, fn) => {
      const entry = { fn, cleared: false };
      log.intervals.push(entry);
      return () => void (entry.cleared = true);
    },
    now: () => clock
  };

  return {
    env,
    video,
    canvases,
    recorders,
    log,
    audioStream,
    /** Ejecuta los fotogramas pendientes: avanza el video y lo dibuja. */
    frame(time?: number) {
      if (time !== undefined) video.currentTime = time;
      const pending = [...frameQueue.entries()];
      frameQueue.clear();
      for (const [, cb] of pending) cb();
    },
    pendingFrames: () => frameQueue.size,
    end() {
      video.ended = true;
      video.emit('ended');
    },
    setHidden(value: boolean) {
      hidden = value;
      visibilityListener?.();
    },
    advanceClock(ms: number) {
      clock += ms;
    }
  };
}

type Rig = ReturnType<typeof makeEnv>;

function options(extra: Partial<ProcessVideoOptions> = {}): ProcessVideoOptions {
  return { file: new File([new Uint8Array(10)], 'clip.mp4', { type: 'video/mp4' }), config: structuredClone(DEFAULT_CONFIG), format: MP4, keepAudio: true, now: NOW, ...extra };
}

/** Empieza a procesar y espera a que el video esté reproduciéndose. Devuelve la promesa SIN esperarla. */
async function begin(rig: Rig, extra: Partial<ProcessVideoOptions> = {}) {
  const promise = processVideo(options(extra), rig.env);
  promise.catch(() => undefined);
  await flush();
  return { promise };
}

/** Procesa sin esperar nada intermedio (para fallos tempranos). */
function run(rig: Rig, extra: Partial<ProcessVideoOptions> = {}) {
  return processVideo(options(extra), rig.env);
}

/** Comprueba que NADA quedó abierto. */
function expectAllReleased(rig: Rig) {
  expect(rig.log.urlsRevoked).toEqual(rig.log.urlsCreated); // URL del archivo
  expect(rig.video.log.removedSrc).toBe(true); // <video> vaciado
  expect(rig.video.log.loaded).toBeGreaterThan(0);
  expect(rig.video.paused).toBe(true);
  expect(rig.video.listenerCount()).toBe(0); // sin oyentes colgando
  expect(rig.canvases.every((c) => c.width === 0 && c.height === 0)).toBe(true); // canvas liberado
  expect(rig.log.overlays.every((o) => o.released)).toBe(true); // capa de marca de agua
  expect(rig.canvases.every((c) => c.stream.getTracks().every((t) => t.stopped))).toBe(true); // pistas del canvas
  expect(rig.recorders.every((r) => r.state === 'inactive')).toBe(true); // grabador detenido
  expect(rig.log.intervals.every((i) => i.cleared)).toBe(true); // vigilante detenido
  expect(rig.log.visibilityRemoved).toBe(1); // oyente de visibilidad
  expect(rig.pendingFrames()).toBe(0); // bucle de fotogramas detenido
}

describe('processVideo: éxito', () => {
  it('graba el video con la marca de agua en cada fotograma y devuelve un archivo real', async () => {
    const rig = makeEnv();
    const progress: VideoProgress[] = [];
    const { promise } = await begin(rig, { onProgress: (p) => progress.push(p) });
    rig.frame(2.5);
    rig.advanceClock(500);
    rig.frame(5);
    rig.advanceClock(500);
    rig.frame(9.9);
    rig.end();
    const result = await promise;

    expect(result.blob.size).toBe(4000);
    expect(result.blob.type).toBe(MP4.mimeType);
    expect(result.container).toBe('mp4');
    expect(result.filename).toBe('pg-video-261127-090507.mp4');
    expect(result).toMatchObject({ width: 1280, height: 720, duration: 10, downscaled: false, audio: 'kept' });
    // Cada fotograma dibuja el video y DESPUÉS la marca de agua: queda integrada en el archivo exportado.
    const calls = rig.canvases[0].ctx.calls;
    expect(calls.length).toBeGreaterThanOrEqual(8);
    for (let i = 0; i < calls.length; i += 2) expect([calls[i], calls[i + 1]]).toEqual(['video', 'overlay']);
    // Progreso creciente.
    expect(progress.length).toBeGreaterThan(2);
    const ratios = progress.map((p) => p.ratio);
    expect([...ratios].sort((a, b) => a - b)).toEqual(ratios);
    expect(ratios.at(-1)).toBeGreaterThan(0.9);
    expectAllReleased(rig);
  });

  it('la marca de agua se renderiza UNA vez (no por fotograma) y a la resolución de salida', async () => {
    const rig = makeEnv();
    const { promise } = await begin(rig);
    rig.frame(1);
    rig.frame(2);
    rig.frame(3);
    rig.end();
    await promise;
    expect(rig.log.overlays).toHaveLength(1);
    expect(rig.log.overlays[0]).toMatchObject({ width: 1280, height: 720 });
  });

  it('prepara las tipografías antes de abrir el video', async () => {
    const rig = makeEnv();
    const { promise } = await begin(rig);
    rig.end();
    await promise;
    expect(rig.log.fontsCalls).toBe(1);
  });

  it('un video 4K se exporta reducido a 1920 de lado largo y con dimensiones pares', async () => {
    const rig = makeEnv();
    rig.video.videoWidth = 3840;
    rig.video.videoHeight = 2160;
    const { promise } = await begin(rig);
    rig.end();
    const result = await promise;
    expect([result.width, result.height, result.downscaled]).toEqual([1920, 1080, true]);
    expect([rig.canvases[0].width, rig.canvases[0].height]).toEqual([0, 0]); // liberado tras usarlo
  });

  it('configura el grabador con el MIME elegido y un bitrate razonable', async () => {
    const rig = makeEnv();
    const { promise } = await begin(rig, { frameRate: 30 });
    rig.end();
    await promise;
    expect(rig.log.recorderOptions[0].mimeType).toBe(MP4.mimeType);
    expect(rig.log.recorderOptions[0].videoBitsPerSecond).toBeGreaterThanOrEqual(1_500_000);
    expect(rig.log.recorderOptions[0].videoBitsPerSecond).toBeLessThanOrEqual(8_000_000);
    expect(rig.log.recorderOptions[0].audioBitsPerSecond).toBe(128_000);
    expect(rig.canvases[0].frameRate).toBe(30);
  });

  it('el nombre y el contenedor salen del MIME REAL del grabador, no de lo que se pidió', async () => {
    const rig = makeEnv({ recorderMime: 'video/webm;codecs=vp9,opus' });
    const { promise } = await begin(rig); // se pidió MP4
    rig.end();
    const result = await promise;
    expect(result.container).toBe('webm');
    expect(result.filename.endsWith('.webm')).toBe(true);
    expect(result.blob.type).toBe('video/webm;codecs=vp9,opus');
  });
});

describe('processVideo: audio', () => {
  it('conecta el audio del original al grabador mediante Web Audio, sin reproducirlo en voz alta', async () => {
    const rig = makeEnv();
    const { promise } = await begin(rig);
    rig.end();
    const result = await promise;
    expect(result.audio).toBe('kept');
    expect(rig.log.audioConnected).toBe(1);
    expect(rig.log.audioResumed).toBe(1);
    expect(rig.recorders[0].stream.getAudioTracks()).toHaveLength(1);
    expect(rig.log.audioClosed).toBe(1);
    expect(rig.log.sourceDisconnected).toBe(1);
  });

  it('con keepAudio: false no toca el audio y el resultado lo declara', async () => {
    const rig = makeEnv();
    const { promise } = await begin(rig, { keepAudio: false });
    rig.end();
    const result = await promise;
    expect(result.audio).toBe('off');
    expect(rig.log.audioConnected).toBe(0);
    expect(rig.recorders[0].stream.getAudioTracks()).toHaveLength(0);
    expect(rig.log.recorderOptions[0].audioBitsPerSecond).toBeUndefined();
  });

  it('sin Web Audio ni captureStream NO finge conservar el audio: el resultado dice «off»', async () => {
    const rig = makeEnv({ audioContext: false });
    const { promise } = await begin(rig);
    rig.end();
    expect((await promise).audio).toBe('off');
  });

  it('sin Web Audio usa captureStream del elemento si existe', async () => {
    const rig = makeEnv({ audioContext: false, captureStreamAudio: true });
    const { promise } = await begin(rig);
    rig.end();
    expect((await promise).audio).toBe('kept');
  });
});

describe('processVideo: cancelación', () => {
  it('cancelar a mitad detiene el grabador, descarta lo grabado y libera todo', async () => {
    const rig = makeEnv();
    const controller = new AbortController();
    const { promise } = await begin(rig, { signal: controller.signal });
    rig.frame(2);
    controller.abort();
    await expect(promise).rejects.toBeInstanceOf(VideoCancelledError);
    expect(rig.recorders[0].log.stopped).toBeGreaterThanOrEqual(1);
    expectAllReleased(rig);
    await flush();
    // Nada se entrega: el grabador ya no puede producir datos aprovechables.
    expect(rig.recorders[0].ondataavailable).toBeNull();
  });

  it('cancelar antes de empezar no abre nada', async () => {
    const rig = makeEnv();
    const controller = new AbortController();
    controller.abort();
    await expect(processVideo(options({ signal: controller.signal }), rig.env)).rejects.toBeInstanceOf(VideoCancelledError);
    expect(rig.log.urlsCreated).toHaveLength(0);
    expect(rig.log.fontsCalls).toBe(0);
  });

  it('cancelar mientras se abre el video libera la URL y el elemento', async () => {
    const rig = makeEnv();
    rig.video.autoMetadata = 'none';
    const controller = new AbortController();
    const { promise } = await begin(rig, { signal: controller.signal });
    controller.abort();
    await expect(promise).rejects.toBeInstanceOf(VideoCancelledError);
    expect(rig.log.urlsRevoked).toEqual(rig.log.urlsCreated);
    expect(rig.video.log.removedSrc).toBe(true);
    expect(rig.video.listenerCount()).toBe(0);
    expect(rig.recorders).toHaveLength(0);
  });

  it('cancelar justo mientras el navegador decide si reproduce también termina limpio', async () => {
    const rig = makeEnv();
    const controller = new AbortController();
    rig.video.playImpl = () => new Promise((resolve) => setTimeout(resolve, 5));
    const { promise } = await begin(rig, { signal: controller.signal });
    controller.abort();
    await expect(promise).rejects.toBeInstanceOf(VideoCancelledError);
    expectAllReleased(rig);
  });
});

describe('processVideo: errores (siempre con recursos liberados)', () => {
  const expectCode = async (promise: Promise<unknown>, code: string, message?: RegExp) => {
    const error = await promise.then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(VideoProcessError);
    expect((error as VideoProcessError).code).toBe(code);
    if (message) expect((error as VideoProcessError).message).toMatch(message);
  };

  it('códec no compatible (código 4): mensaje claro sobre HEVC', async () => {
    const rig = makeEnv();
    rig.video.error = { code: 4 };
    rig.video.autoMetadata = 'error';
    await expectCode(run(rig), 'unsupported', /HEVC/);
    expect(rig.log.urlsRevoked).toEqual(rig.log.urlsCreated);
    expect(rig.video.log.removedSrc).toBe(true);
  });

  it('video dañado (otro código al abrir): decode', async () => {
    const rig = makeEnv();
    rig.video.error = { code: 3 };
    rig.video.autoMetadata = 'error';
    await expectCode(run(rig), 'decode', /dañado/);
  });

  it('error de reproducción a mitad de camino: se detiene, se libera y se explica', async () => {
    const rig = makeEnv();
    const { promise } = await begin(rig);
    rig.frame(3);
    rig.video.error = { code: 3 };
    rig.video.emit('error');
    await expectCode(promise, 'decode');
    expectAllReleased(rig);
  });

  it('el grabador falla: recorder', async () => {
    const rig = makeEnv();
    const { promise } = await begin(rig);
    rig.recorders[0].onerror?.({});
    await expectCode(promise, 'recorder', /no pudo grabar/);
    expectAllReleased(rig);
  });

  it('el navegador no puede crear o iniciar el grabador: recorder, sin dejar nada abierto', async () => {
    const rig = makeEnv();
    const original = rig.env.createRecorder;
    rig.env.createRecorder = () => {
      throw new Error('NotSupportedError');
    };
    await expectCode(processVideo(options(), rig.env), 'recorder', /grabación/);
    expect(rig.log.urlsRevoked).toEqual(rig.log.urlsCreated);
    expect(rig.canvases.every((c) => c.width === 0)).toBe(true);
    rig.env.createRecorder = original;

    const rig2 = makeEnv();
    const originalCreate = rig2.env.createRecorder;
    rig2.env.createRecorder = (stream, opts) => {
      const recorder = originalCreate(stream, opts) as unknown as FakeRecorder;
      recorder.startImpl = () => {
        throw new Error('InvalidStateError');
      };
      return recorder;
    };
    await expectCode(processVideo(options(), rig2.env), 'recorder', /empezar a grabar/);
    expect(rig2.log.urlsRevoked).toEqual(rig2.log.urlsCreated);
  });

  it('el navegador no deja reproducir (play rechazado): play', async () => {
    const rig = makeEnv();
    rig.video.playImpl = async () => {
      throw new DOMException('no', 'NotAllowedError');
    };
    await expectCode(run(rig), 'play', /Vuelve a tocar/);
    expectAllReleased(rig);
  });

  it('resultado vacío: empty', async () => {
    const rig = makeEnv();
    const { promise } = await begin(rig);
    rig.recorders[0].chunkSize = 0;
    rig.end();
    await expectCode(promise, 'empty', /vacío/);
    expectAllReleased(rig);
  });

  it('un video demasiado largo se rechaza antes de grabar nada', async () => {
    const rig = makeEnv();
    rig.video.duration = 400;
    await expectCode(run(rig), 'limits', /5:00/);
    expect(rig.recorders).toHaveLength(0);
    expect(rig.log.urlsRevoked).toEqual(rig.log.urlsCreated);
  });

  it('si el navegador informa duración infinita pero se conoce por la lectura previa, se usa esa y el progreso sigue siendo válido', async () => {
    const rig = makeEnv();
    rig.video.duration = Number.POSITIVE_INFINITY;
    const progress: VideoProgress[] = [];
    const { promise } = await begin(rig, { durationHint: 8, onProgress: (p) => progress.push(p) });
    rig.frame(4);
    rig.end();
    const result = await promise;
    expect(result.duration).toBe(8);
    expect(progress.some((p) => p.ratio === 0.5)).toBe(true);
  });

  it('una duración infinita (transmisión) sin dato previo se rechaza', async () => {
    const rig = makeEnv();
    rig.video.duration = Number.POSITIVE_INFINITY;
    await expectCode(run(rig), 'limits', /duración/);
  });

  it('si falla la tipografía no se abre el video ni se crea ninguna URL', async () => {
    const rig = makeEnv({ fontsFail: true });
    await expectCode(processVideo(options(), rig.env), 'fonts', /tipografía/);
    expect(rig.log.urlsCreated).toHaveLength(0);
  });

  it('un error inesperado se traduce a un mensaje genérico sin detalles técnicos', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const rig = makeEnv();
    rig.env.createOverlay = () => {
      throw new TypeError('Cannot read properties of undefined');
    };
    const error = (await processVideo(options(), rig.env).catch((e) => e)) as VideoProcessError;
    expect(error).toBeInstanceOf(VideoProcessError);
    expect(error.message).toBe('No se pudo procesar el video.');
    expect(rig.log.urlsRevoked).toEqual(rig.log.urlsCreated);
    spy.mockRestore();
  });
});

describe('processVideo: pestaña oculta y atascos', () => {
  it('si la pestaña se oculta se pausa el video y el grabador; al volver se reanuda', async () => {
    const rig = makeEnv();
    const progress: VideoProgress[] = [];
    const { promise } = await begin(rig, { onProgress: (p) => progress.push(p) });
    rig.frame(2);
    rig.setHidden(true);
    expect(rig.video.paused).toBe(true);
    expect(rig.recorders[0].state).toBe('paused');
    expect(progress.at(-1)?.paused).toBe(true);
    rig.setHidden(false);
    await flush();
    expect(rig.recorders[0].state).toBe('recording');
    expect(rig.video.paused).toBe(false);
    expect(progress.at(-1)?.paused).toBe(false);
    rig.end();
    await promise;
  });

  it('el vigilante detecta un video que dejó de avanzar y falla con un mensaje claro', async () => {
    const rig = makeEnv();
    const { promise } = await begin(rig);
    rig.frame(1);
    rig.advanceClock(31_000);
    rig.log.intervals[0].fn();
    const error = (await promise.catch((e) => e)) as VideoProcessError;
    expect(error.code).toBe('stalled');
    expect(error.message).toMatch(/pestaña visible/);
    expectAllReleased(rig);
  });

  it('el vigilante no dispara mientras el video avanza ni durante la pausa por pestaña oculta', async () => {
    const rig = makeEnv();
    const { promise } = await begin(rig);
    rig.frame(1);
    rig.advanceClock(20_000);
    rig.frame(2);
    rig.advanceClock(20_000);
    rig.log.intervals[0].fn(); // 20 s desde el último avance: sigue vivo
    rig.setHidden(true);
    rig.advanceClock(120_000);
    rig.log.intervals[0].fn(); // en pausa por pestaña oculta: no cuenta
    rig.setHidden(false);
    await flush();
    rig.end();
    await expect(promise).resolves.toMatchObject({ audio: 'kept' });
  });
});
