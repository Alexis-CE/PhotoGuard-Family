import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { VideoCapabilities } from '../src/lib/services/videoCodec';
import type { ProbedVideo } from '../src/lib/services/videoEnv';
import { VideoCancelledError, VideoProcessError, type ProcessVideoOptions, type ProcessVideoResult } from '../src/lib/services/videoProcessor';
import { VideoState, type VideoStateDeps } from '../src/lib/state/video.svelte';
import { DEFAULT_CONFIG } from '../src/lib/types/watermark';
import { LAYERS_OFF_MESSAGE } from '../src/lib/utils/modes';
import { findSection } from '../src/lib/sections';

const MP4_HEAD = Uint8Array.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
const MP4_FORMAT = { mimeType: 'video/mp4;codecs=avc1.640028,mp4a.40.2', container: 'mp4', extension: 'mp4', label: 'MP4 (H.264)' } as const;
const WEBM_FORMAT = { mimeType: 'video/webm;codecs=vp9,opus', container: 'webm', extension: 'webm', label: 'WebM (VP9)' } as const;

const caps = (over: Partial<VideoCapabilities> = {}): VideoCapabilities => ({ canProcess: true, format: MP4_FORMAT, audio: 'supported', problems: [], ...over });

function clip(name = 'familia.mp4', size = 5_000_000, type = 'video/mp4'): File {
  const file = new File([new Uint8Array(8)], name, { type, lastModified: 1 });
  Object.defineProperty(file, 'size', { value: size });
  return file;
}
const probed = (over: Partial<ProbedVideo> = {}): ProbedVideo => ({ width: 1280, height: 720, duration: 42, hasAudio: true, ...over });
const result = (over: Partial<ProcessVideoResult> = {}): ProcessVideoResult => ({
  blob: new Blob([new Uint8Array(1234)], { type: 'video/mp4' }),
  filename: 'pg-video-261127-090507.mp4',
  mimeType: 'video/mp4',
  container: 'mp4',
  width: 1280,
  height: 720,
  duration: 42,
  downscaled: false,
  audio: 'kept',
  ...over
});

function harness(over: Partial<VideoStateDeps> & { probeResult?: ProbedVideo; head?: Uint8Array } = {}) {
  const { probeResult, head, ...rest } = over;
  const urls = { created: [] as string[], revoked: [] as string[] };
  const downloads: { name: string; size: number }[] = [];
  const calls: ProcessVideoOptions[] = [];
  const wake = { acquired: 0, released: 0 };
  const deps: Partial<VideoStateDeps> = {
    capabilities: () => caps(),
    readHead: async () => head ?? MP4_HEAD,
    probe: async () => probeResult ?? probed(),
    process: async (options) => {
      calls.push(options);
      return result();
    },
    download: (blob, name) => void downloads.push({ name, size: blob.size }),
    createObjectURL: () => {
      const url = `blob:v${urls.created.length + 1}`;
      urls.created.push(url);
      return url;
    },
    revokeObjectURL: (url) => void urls.revoked.push(url),
    keepAwake: async () => {
      wake.acquired++;
      return () => void wake.released++;
    },
    now: () => new Date(2026, 10, 27, 9, 5, 7),
    ...rest
  };
  return { state: new VideoState(deps), urls, downloads, calls, wake };
}

/** Deja correr las microtareas para que `start()` llegue a esperar el proceso. */
const settle = async () => {
  for (let i = 0; i < 4; i++) await Promise.resolve();
};

describe('VideoState: selección y validación', () => {
  it('acepta un video válido: lo deja listo con su información y una vista previa', async () => {
    const h = harness();
    await h.state.selectFile(clip());
    expect(h.state.phase).toBe('ready');
    expect(h.state.info).toMatchObject({ width: 1280, height: 720, duration: 42 });
    expect(h.state.previewUrl).toBe('blob:v1');
    expect(h.state.error).toBeNull();
  });

  it.each([
    ['foto.jpg', 'Formato no compatible'],
    ['clip.avi', 'Formato no compatible']
  ])('rechaza %s por formato', async (name, message) => {
    const h = harness();
    await h.state.selectFile(new File([new Uint8Array(8)], name));
    expect(h.state.error).toContain(message);
    expect(h.state.phase).toBe('idle');
    expect(h.urls.created).toHaveLength(0);
  });

  it('rechaza un video demasiado pesado antes de leerlo', async () => {
    const readHead = vi.fn(async () => MP4_HEAD);
    const h = harness({ readHead });
    await h.state.selectFile(clip('grande.mp4', 600_000_000));
    expect(h.state.error).toMatch(/máximo es 500 MB/);
    expect(readHead).not.toHaveBeenCalled();
  });

  it('rechaza un archivo cuyo contenido no es de video aunque tenga extensión de video', async () => {
    const h = harness({ head: Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]) });
    await h.state.selectFile(clip());
    expect(h.state.error).toMatch(/no parece un video/);
    expect(h.state.phase).toBe('idle');
  });

  it('muestra el motivo si el navegador no puede reproducirlo o dura demasiado', async () => {
    const h = harness({
      probe: async () => {
        throw new Error('El video dura 8:00 y el máximo es 5:00. Córtalo en partes más cortas.');
      }
    });
    await h.state.selectFile(clip());
    expect(h.state.error).toMatch(/máximo es 5:00/);
    expect(h.state.phase).toBe('idle');
  });

  it('elegir otro video libera la URL de la vista previa anterior', async () => {
    const h = harness();
    await h.state.selectFile(clip('a.mp4'));
    await h.state.selectFile(clip('b.mp4'));
    expect(h.urls.revoked).toEqual(['blob:v1']);
    expect(h.state.previewUrl).toBe('blob:v2');
  });

  it('un fallo al leer el archivo se explica', async () => {
    const h = harness({
      readHead: async () => {
        throw new Error('io');
      }
    });
    await h.state.selectFile(clip());
    expect(h.state.error).toBe('No se pudo leer el archivo.');
  });
});

describe('VideoState: capacidades, formato y audio', () => {
  it('si el navegador no puede procesar videos, lo explica y bloquea', async () => {
    const h = harness({ capabilities: () => caps({ canProcess: false, format: null, problems: ['Este navegador no puede crear videos (no tiene MediaRecorder).'] }) });
    await h.state.selectFile(clip());
    expect(h.state.blocker).toMatch(/MediaRecorder/);
    expect(h.state.canStart).toBe(false);
    await h.state.start();
    expect(h.calls).toHaveLength(0);
  });

  it('con soporte de audio avisa ANTES de procesar que se conservará', async () => {
    const h = harness();
    await h.state.selectFile(clip());
    expect(h.state.audioMessage).toBe('Se conservará el audio del video.');
    expect(h.state.needsNoAudioConsent).toBe(false);
    expect(h.state.canStart).toBe(true);
  });

  it('si el navegador no puede conservar el audio, avisa y exige aceptarlo explícitamente (no lo pierde en silencio)', async () => {
    const h = harness({ capabilities: () => caps({ audio: 'unsupported' }) });
    await h.state.selectFile(clip());
    expect(h.state.audioMessage).toMatch(/NO tendrá sonido/);
    expect(h.state.needsNoAudioConsent).toBe(true);
    expect(h.state.canStart).toBe(false);
    expect(h.state.blocker).toMatch(/sin sonido/);
    await h.state.start();
    expect(h.calls).toHaveLength(0);

    h.state.allowNoAudio = true;
    expect(h.state.canStart).toBe(true);
    await h.state.start();
    expect(h.calls[0].keepAudio).toBe(false);
  });

  it('si el video no tiene audio no hace falta consentimiento aunque el navegador no pueda conservarlo', async () => {
    const h = harness({ capabilities: () => caps({ audio: 'unsupported' }), probeResult: probed({ hasAudio: false }) });
    await h.state.selectFile(clip());
    expect(h.state.audioMessage).toBe('Este video no tiene audio.');
    expect(h.state.needsNoAudioConsent).toBe(false);
    expect(h.state.canStart).toBe(true);
  });

  it('si no se sabe si hay audio, dice que se conservará si existe', async () => {
    const h = harness({ probeResult: probed({ hasAudio: null }) });
    await h.state.selectFile(clip());
    expect(h.state.audioMessage).toBe('Se conservará el audio si el video lo tiene.');
  });

  it('procesa con el formato REAL elegido por el navegador (WebM si no hay MP4)', async () => {
    const h = harness({ capabilities: () => caps({ format: WEBM_FORMAT }) });
    await h.state.selectFile(clip());
    await h.state.start();
    expect(h.calls[0].format).toEqual(WEBM_FORMAT);
    expect(h.calls[0].keepAudio).toBe(true);
  });
});

describe('VideoState: configuración propia, independiente de Proteger y de los presets', () => {
  it('parte de los valores por defecto sin compartir objeto con ellos', () => {
    const a = new VideoState();
    expect(a.config).toEqual(DEFAULT_CONFIG);
    a.config.pattern.text = 'SOLO VIDEO';
    a.config.mode = 'emblem';
    expect(DEFAULT_CONFIG.pattern.text).not.toBe('SOLO VIDEO');
    expect(DEFAULT_CONFIG.mode).toBe('both');
    expect(new VideoState().config.pattern.text).toBe(DEFAULT_CONFIG.pattern.text);
  });

  it('su estado y sus servicios no importan Proteger, los presets ni IndexedDB, ni la usan', () => {
    const files = [
      '../src/lib/state/video.svelte.ts',
      ...['videoProcessor', 'videoEnv', 'videoCodec', 'videoFormats', 'videoFrame', 'videoOverlay'].map((name) => `../src/lib/services/${name}.ts`)
    ];
    for (const file of files) {
      const text = readFileSync(new URL(file, import.meta.url), 'utf8');
      const imports = [...text.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
      expect(imports.filter((i) => /workspace|presets|presetStore|^idb$/.test(i)), file).toEqual([]);
      expect(text, file).not.toMatch(/indexedDB\.|openDB\(/);
    }
  });
  it('resetConfig restaura solo la configuración de video', () => {
    const a = new VideoState();
    a.config.pattern.text = 'X';
    a.layersOff = true;
    a.resetConfig();
    expect(a.config).toEqual(DEFAULT_CONFIG);
    expect(a.layersOff).toBe(false);
  });

  it('sin ninguna capa activa no se puede procesar', async () => {
    const h = harness();
    await h.state.selectFile(clip());
    h.state.layersOff = true;
    expect(h.state.blocker).toBe(LAYERS_OFF_MESSAGE);
    expect(h.state.canStart).toBe(false);
    await h.state.start();
    expect(h.calls).toHaveLength(0);
    expect(h.state.error).toBe(LAYERS_OFF_MESSAGE);
  });

  it('la configuración se congela al iniciar: cambiarla durante el proceso no afecta a ese video', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const calls: ProcessVideoOptions[] = [];
    const h = harness({
      process: async (options) => {
        calls.push(options);
        await gate;
        return result();
      }
    });
    await h.state.selectFile(clip());
    h.state.config.pattern.text = 'ANTES';
    const run = h.state.start();
    await settle();
    h.state.config.pattern.text = 'DESPUÉS';
    release();
    await run;
    expect(calls[0].config.pattern.text).toBe('ANTES');
    expect(h.state.config.pattern.text).toBe('DESPUÉS');
  });
});

describe('VideoState: procesamiento, cancelación, errores y descarga', () => {
  it('procesa, muestra el resultado con su formato real y permite descargarlo', async () => {
    const h = harness();
    await h.state.selectFile(clip());
    await h.state.start();
    expect(h.state.phase).toBe('done');
    expect(h.state.result?.filename).toBe('pg-video-261127-090507.mp4');
    expect(h.state.resultUrl).toBe('blob:v2'); // v1 es la vista previa del original
    expect(h.state.notice).toBe('Listo: el video lleva la marca de agua y conserva el audio.');
    h.state.download();
    expect(h.downloads).toEqual([{ name: 'pg-video-261127-090507.mp4', size: 1234 }]);
    expect(h.wake).toEqual({ acquired: 1, released: 1 });
    expect(h.state.progress).toBeNull();
  });

  it('pasa al proceso la duración conocida y no afirma que había audio cuando no se sabe', async () => {
    const h = harness({ probeResult: probed({ hasAudio: null, duration: 33 }) });
    await h.state.selectFile(clip());
    await h.state.start();
    expect(h.calls[0].durationHint).toBe(33);
    expect(h.state.notice).toBe('Listo: el video lleva la marca de agua y se conservó su audio, si lo tenía.');
  });

  it('si el resultado no lleva audio lo dice claramente', async () => {
    const h = harness({ process: async () => result({ audio: 'off' }) });
    await h.state.selectFile(clip());
    await h.state.start();
    expect(h.state.notice).toMatch(/SIN audio/);

    const silent = harness({ process: async () => result({ audio: 'off' }), probeResult: probed({ hasAudio: false }) });
    await silent.state.selectFile(clip());
    await silent.state.start();
    expect(silent.state.notice).toMatch(/no tenía audio/);
  });

  it('reenvía el progreso a la interfaz mientras procesa', async () => {
    const seen: number[] = [];
    let state: VideoState | null = null;
    const h = harness({
      process: async (options) => {
        options.onProgress?.({ ratio: 0.25, currentTime: 10, duration: 40, paused: false });
        seen.push(state?.progress?.ratio ?? -1);
        options.onProgress?.({ ratio: 0.75, currentTime: 30, duration: 40, paused: false });
        seen.push(state?.progress?.ratio ?? -1);
        return result();
      }
    });
    state = h.state;
    await h.state.selectFile(clip());
    await h.state.start();
    expect(seen).toEqual([0.25, 0.75]);
  });

  it('cancelar aborta el proceso, no deja resultado y se puede volver a intentar', async () => {
    const h = harness({
      process: (options) =>
        new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject(new VideoCancelledError()));
        })
    });
    await h.state.selectFile(clip());
    const run = h.state.start();
    await settle();
    expect(h.state.processing).toBe(true);
    h.state.cancel();
    await run;
    expect(h.state.phase).toBe('ready');
    expect(h.state.result).toBeNull();
    expect(h.state.resultUrl).toBeNull();
    expect(h.state.notice).toBe('Se canceló el procesamiento. No se guardó nada.');
    expect(h.state.error).toBeNull();
    expect(h.wake.released).toBe(1);
    expect(h.state.canStart).toBe(true);
  });

  it('un error de procesamiento se muestra con su mensaje y deja intentarlo otra vez', async () => {
    const h = harness({
      process: async () => {
        throw new VideoProcessError('unsupported', 'Este navegador no puede reproducir este video.');
      }
    });
    await h.state.selectFile(clip());
    await h.state.start();
    expect(h.state.error).toBe('Este navegador no puede reproducir este video.');
    expect(h.state.phase).toBe('ready');
    expect(h.state.canStart).toBe(true);
    expect(h.wake.released).toBe(1);
  });

  it('un error desconocido da un mensaje genérico', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const h = harness({
      process: async () => {
        throw new TypeError('x is undefined');
      }
    });
    await h.state.selectFile(clip());
    await h.state.start();
    expect(h.state.error).toBe('No se pudo procesar el video.');
    spy.mockRestore();
  });

  it('mientras procesa no se puede cambiar de video ni quitarlo', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const h = harness({
      process: async () => {
        await gate;
        return result();
      }
    });
    await h.state.selectFile(clip('uno.mp4'));
    const run = h.state.start();
    await settle();
    await h.state.selectFile(clip('dos.mp4'));
    h.state.clear();
    expect(h.state.file?.name).toBe('uno.mp4');
    expect(h.state.busy).toBe(true);
    release();
    await run;
    expect(h.state.busy).toBe(false);
  });

  it('procesar de nuevo libera la URL del resultado anterior', async () => {
    const h = harness();
    await h.state.selectFile(clip());
    await h.state.start();
    const first = h.state.resultUrl;
    await h.state.start();
    expect(h.urls.revoked).toContain(first);
    expect(h.state.resultUrl).not.toBe(first);
  });

  it('quitar el video libera la vista previa y el resultado', async () => {
    const h = harness();
    await h.state.selectFile(clip());
    await h.state.start();
    h.state.clear();
    expect([...h.urls.revoked].sort()).toEqual(['blob:v1', 'blob:v2']);
    expect(h.state.file).toBeNull();
    expect(h.state.result).toBeNull();
    expect(h.state.phase).toBe('idle');
  });
});

describe('sección «Videos»', () => {
  it('está habilitada y accesible desde Inicio y la navegación', () => {
    expect(findSection('video')).toMatchObject({ label: 'Videos', ready: true });
  });
});
