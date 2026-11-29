import { describe, expect, it } from 'vitest';
import {
  detectVideoCapabilities,
  pickVideoFormat,
  containerFromMime,
  type VideoApiSupport
} from '../src/lib/services/videoCodec';
import { buildVideoOutputName, chooseVideoBitrate, computeOutputSize } from '../src/lib/services/videoFrame';
import {
  formatDuration,
  sniffVideoContainer,
  validateVideoInfo,
  validateVideoMeta,
  verifyVideoContent,
  VIDEO_MAX_BYTES,
  VIDEO_MAX_DURATION_S
} from '../src/lib/services/videoFormats';

const f = (name: string, size = 1000, type = '') => ({ name, size, type });
const MP4 = Uint8Array.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]); // ....ftypisom
const MOV_OLD = Uint8Array.from([0, 0, 0, 0x08, 0x77, 0x69, 0x64, 0x65, 0, 0, 0, 0]); // 'wide'
const WEBM = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]);

describe('validateVideoMeta: formato y tamaño', () => {
  it.each([
    ['clip.mp4', 'video/mp4'],
    ['clip.MOV', 'video/quicktime'],
    ['clip.m4v', 'video/x-m4v'],
    ['clip.webm', 'video/webm'],
    ['clip.mp4', ''] // algunos sistemas no informan el tipo
  ])('acepta %s (%s)', (name, type) => {
    expect(validateVideoMeta(f(name, 5000, type))).toBeNull();
  });

  it.each([
    ['foto.jpg', 'Formato no compatible'],
    ['video.avi', 'Formato no compatible'],
    ['video.mkv', 'Formato no compatible'],
    ['video', 'Formato no compatible'],
    ['video.exe', 'Formato no compatible']
  ])('rechaza la extensión de %s', (name, message) => {
    expect(validateVideoMeta(f(name))).toContain(message);
  });

  it('rechaza un tipo MIME que no es de video aunque la extensión sea válida', () => {
    expect(validateVideoMeta(f('clip.mp4', 1000, 'application/pdf'))).toMatch(/no es un video compatible/);
  });

  it('rechaza archivos vacíos y demasiado grandes con el tamaño en el mensaje', () => {
    expect(validateVideoMeta(f('clip.mp4', 0))).toMatch(/vacío/);
    expect(validateVideoMeta(f('clip.mp4', VIDEO_MAX_BYTES))).toBeNull();
    expect(validateVideoMeta(f('clip.mp4', VIDEO_MAX_BYTES + 1))).toMatch(/máximo es 500 MB/);
  });
});

describe('sniffVideoContainer / verifyVideoContent: no se confía solo en la extensión', () => {
  it('reconoce MP4/MOV (ftyp y átomos antiguos de QuickTime) y WebM', () => {
    expect(sniffVideoContainer(MP4)).toBe('mp4');
    expect(sniffVideoContainer(MOV_OLD)).toBe('mp4');
    expect(sniffVideoContainer(WEBM)).toBe('webm');
    expect(sniffVideoContainer(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]))).toBeNull(); // JPEG
    expect(sniffVideoContainer(new Uint8Array(3))).toBeNull();
  });

  it('acepta cuando el contenido coincide con la extensión', () => {
    expect(verifyVideoContent({ name: 'a.mp4' }, MP4)).toBeNull();
    expect(verifyVideoContent({ name: 'a.mov' }, MOV_OLD)).toBeNull();
    expect(verifyVideoContent({ name: 'a.webm' }, WEBM)).toBeNull();
  });

  it('rechaza un archivo renombrado o dañado', () => {
    expect(verifyVideoContent({ name: 'a.mp4' }, Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]))).toMatch(/no parece un video/);
    expect(verifyVideoContent({ name: 'a.webm' }, MP4)).toMatch(/su contenido es MP4/);
    expect(verifyVideoContent({ name: 'a.mp4' }, WEBM)).toMatch(/su contenido es WEBM/);
  });
});

describe('validateVideoInfo: duración y resolución', () => {
  const ok = { width: 1920, height: 1080, duration: 60 };
  it('acepta un video normal y el límite exacto', () => {
    expect(validateVideoInfo(ok)).toBeNull();
    expect(validateVideoInfo({ ...ok, duration: VIDEO_MAX_DURATION_S })).toBeNull();
    expect(validateVideoInfo({ width: 3840, height: 2160, duration: 10 })).toBeNull();
  });

  it('rechaza duraciones inválidas o demasiado largas', () => {
    expect(validateVideoInfo({ ...ok, duration: Number.POSITIVE_INFINITY })).toMatch(/duración/);
    expect(validateVideoInfo({ ...ok, duration: Number.NaN })).toMatch(/duración/);
    expect(validateVideoInfo({ ...ok, duration: 0 })).toMatch(/duración/);
    expect(validateVideoInfo({ ...ok, duration: 301 })).toMatch(/5:00/);
  });

  it('rechaza resolución desconocida o por encima de 4K', () => {
    expect(validateVideoInfo({ ...ok, width: 0 })).toMatch(/tamaño/);
    expect(validateVideoInfo({ width: 7680, height: 4320, duration: 10 })).toMatch(/demasiado alta/);
  });
});

describe('formatDuration', () => {
  it('formatea minutos y horas', () => {
    expect(formatDuration(7)).toBe('0:07');
    expect(formatDuration(205)).toBe('3:25');
    expect(formatDuration(300)).toBe('5:00');
    expect(formatDuration(3729)).toBe('1:02:09');
    expect(formatDuration(-4)).toBe('0:00');
  });
});

// ---------------------------------------------------------------------------------------------

describe('pickVideoFormat: solo lo que el navegador realmente soporta', () => {
  const supports = (...supported: string[]) => (mime: string) => supported.includes(mime);

  it('prefiere MP4 (H.264 + AAC) cuando el navegador lo puede grabar', () => {
    const format = pickVideoFormat(supports('video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/webm;codecs=vp9,opus'));
    expect(format).toMatchObject({ container: 'mp4', extension: 'mp4' });
  });

  it('prueba las variantes de MP4 en orden', () => {
    expect(pickVideoFormat(supports('video/mp4;codecs=avc1.42E01E,mp4a.40.2'))?.mimeType).toBe('video/mp4;codecs=avc1.42E01E,mp4a.40.2');
    expect(pickVideoFormat(supports('video/mp4'))).toMatchObject({ container: 'mp4', label: 'MP4' });
  });

  it('NO promete MP4 si solo puede generar WebM', () => {
    const format = pickVideoFormat(supports('video/webm;codecs=vp9,opus', 'video/webm', 'video/webm;codecs=vp8,opus'));
    expect(format).toMatchObject({ container: 'webm', extension: 'webm', mimeType: 'video/webm;codecs=vp9,opus' });
  });

  it('cae a VP8 y a WebM genérico', () => {
    expect(pickVideoFormat(supports('video/webm;codecs=vp8,opus'))?.mimeType).toBe('video/webm;codecs=vp8,opus');
    expect(pickVideoFormat(supports('video/webm'))?.mimeType).toBe('video/webm');
  });

  it('null si no soporta ninguno, y tolera que isTypeSupported lance', () => {
    expect(pickVideoFormat(() => false)).toBeNull();
    expect(
      pickVideoFormat((mime) => {
        if (mime.startsWith('video/mp4')) throw new TypeError('boom');
        return mime === 'video/webm';
      })?.mimeType
    ).toBe('video/webm');
  });

  it('containerFromMime lee el contenedor real del MIME producido', () => {
    expect(containerFromMime('video/mp4;codecs=avc1.42E01E,mp4a.40.2')).toBe('mp4');
    expect(containerFromMime('video/webm;codecs=vp9,opus')).toBe('webm');
    expect(containerFromMime('VIDEO/WEBM')).toBe('webm');
    expect(containerFromMime('application/octet-stream')).toBeNull();
    expect(containerFromMime('')).toBeNull();
  });
});

describe('detectVideoCapabilities', () => {
  const full = (over: Partial<VideoApiSupport> = {}): VideoApiSupport => ({
    mediaRecorder: { isTypeSupported: (m) => m === 'video/webm' },
    canvasCapture: true,
    webAudio: true,
    mediaElementCapture: false,
    ...over
  });

  it('un navegador completo puede procesar y conservar el audio', () => {
    const caps = detectVideoCapabilities(full());
    expect(caps).toMatchObject({ canProcess: true, audio: 'supported', problems: [] });
    expect(caps.format?.container).toBe('webm');
  });

  it('sin MediaRecorder no puede procesar y lo explica', () => {
    const caps = detectVideoCapabilities(full({ mediaRecorder: null }));
    expect(caps.canProcess).toBe(false);
    expect(caps.format).toBeNull();
    expect(caps.problems[0]).toMatch(/MediaRecorder/);
  });

  it('sin ningún formato grabable no puede procesar', () => {
    const caps = detectVideoCapabilities(full({ mediaRecorder: { isTypeSupported: () => false } }));
    expect(caps.canProcess).toBe(false);
    expect(caps.problems[0]).toMatch(/ningún formato/);
  });

  it('sin captureStream del canvas no puede procesar', () => {
    const caps = detectVideoCapabilities(full({ canvasCapture: false }));
    expect(caps.canProcess).toBe(false);
    expect(caps.problems.join(' ')).toMatch(/captureStream/);
  });

  it('el audio solo se promete si hay Web Audio o captureStream del elemento', () => {
    expect(detectVideoCapabilities(full({ webAudio: false, mediaElementCapture: true })).audio).toBe('supported');
    expect(detectVideoCapabilities(full({ webAudio: false, mediaElementCapture: false })).audio).toBe('unsupported');
    // Sin audio sigue pudiendo procesar (el usuario debe aceptarlo explícitamente en la interfaz).
    expect(detectVideoCapabilities(full({ webAudio: false, mediaElementCapture: false })).canProcess).toBe(true);
  });
});

describe('computeOutputSize / chooseVideoBitrate / nombre de salida', () => {
  it('conserva la proporción, usa dimensiones pares y reduce lo que pasa de 1920', () => {
    expect(computeOutputSize(1280, 720)).toEqual({ width: 1280, height: 720, downscaled: false });
    expect(computeOutputSize(3840, 2160)).toEqual({ width: 1920, height: 1080, downscaled: true });
    expect(computeOutputSize(2160, 3840)).toEqual({ width: 1080, height: 1920, downscaled: true });
    const odd = computeOutputSize(1001, 563);
    expect(odd.width % 2).toBe(0);
    expect(odd.height % 2).toBe(0);
    expect(computeOutputSize(1, 1)).toMatchObject({ width: 2, height: 2 });
    expect(() => computeOutputSize(0, 100)).toThrow(RangeError);
  });

  it('el bitrate crece con la resolución y se mantiene entre 1,5 y 8 Mb/s', () => {
    const small = chooseVideoBitrate(640, 360);
    const hd = chooseVideoBitrate(1920, 1080);
    const huge = chooseVideoBitrate(7680, 4320);
    expect(small).toBe(1_500_000);
    expect(hd).toBeGreaterThan(small);
    expect(hd).toBeLessThan(huge);
    expect(huge).toBe(8_000_000);
  });

  it('el nombre identifica el resultado y su formato REAL', () => {
    const now = new Date(2026, 10, 27, 9, 5, 7);
    expect(buildVideoOutputName('mp4', now)).toBe('pg-video-261127-090507.mp4');
    expect(buildVideoOutputName('webm', now)).toBe('pg-video-261127-090507.webm');
  });
});
