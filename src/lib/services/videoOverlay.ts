import { createCanvas, getContext, releaseCanvas } from '$lib/engines/canvas';
import type { Ctx2D } from '$lib/engines/canvas';
import { renderComposition } from '$lib/engines/render';
import type { ProtectionConfig } from '$lib/types/watermark';

/**
 * Dibuja SOLO la marca de agua (fondo transparente) con el mismo motor de composición que las fotos. Se usa
 * como capa que se superpone a cada fotograma del video y como vista previa sobre el reproductor.
 * No requiere tocar el motor: se «compone» sobre una fuente transparente de 1×1.
 */
export function renderWatermarkOverlay(target: Ctx2D, width: number, height: number, config: ProtectionConfig): void {
  const blank = createCanvas(1, 1);
  try {
    renderComposition(target, blank, width, height, config);
  } finally {
    releaseCanvas(blank);
  }
}

/** Capa transparente con la marca de agua a la resolución indicada. */
export function createWatermarkOverlay(
  width: number,
  height: number,
  config: ProtectionConfig
): { source: CanvasImageSource; release(): void } {
  const canvas = createCanvas(width, height);
  try {
    renderWatermarkOverlay(getContext(canvas), width, height, config);
  } catch (error) {
    releaseCanvas(canvas);
    throw error;
  }
  return { source: canvas as CanvasImageSource, release: () => releaseCanvas(canvas) };
}