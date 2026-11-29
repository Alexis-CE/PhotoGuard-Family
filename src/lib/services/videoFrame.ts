import { VIDEO_MAX_OUTPUT_LONG_SIDE } from './videoFormats';

/** Tamaño de salida: conserva la proporción, no pasa del lado largo máximo y usa dimensiones PARES (H.264 lo exige). */
export function computeOutputSize(
  width: number,
  height: number,
  maxLongSide: number = VIDEO_MAX_OUTPUT_LONG_SIDE
): { width: number; height: number; downscaled: boolean } {
  if (!(width > 0) || !(height > 0)) throw new RangeError('Tamaño de video inválido.');
  const scale = Math.min(1, maxLongSide / Math.max(width, height));
  const even = (value: number) => Math.max(2, Math.round(value) - (Math.round(value) % 2));
  return { width: even(width * scale), height: even(height * scale), downscaled: scale < 1 };
}

/** Bits por segundo para el video exportado según su resolución (≈ 4 Mb/s en 1080p; entre 1,5 y 8 Mb/s). */
export function chooseVideoBitrate(width: number, height: number, fps = 30): number {
  const raw = width * height * fps * 0.07;
  return Math.round(Math.min(8_000_000, Math.max(1_500_000, raw)));
}

/** `pg-video-AAMMDD-HHMMSS.mp4`: identifica el resultado y su formato REAL. */
export function buildVideoOutputName(extension: 'mp4' | 'webm', now: Date = new Date()): string {
  const p = (n: number, len = 2) => String(n).padStart(len, '0');
  const date = `${String(now.getFullYear()).slice(2)}${p(now.getMonth() + 1)}${p(now.getDate())}`;
  const time = `${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return `pg-video-${date}-${time}.${extension}`;
}