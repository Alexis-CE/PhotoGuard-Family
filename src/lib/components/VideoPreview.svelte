<script lang="ts">
  import { ensureFontsLoaded } from '$lib/engines/fontLoader';
  import { renderWatermarkOverlay } from '$lib/services/videoOverlay';
  import type { ProtectionConfig } from '$lib/types/watermark';

  let {
    url,
    width,
    height,
    config,
    layersOff
  }: { url: string; width: number; height: number; config: ProtectionConfig; layersOff: boolean } = $props();

  let overlay = $state<HTMLCanvasElement | null>(null);

  /** La vista previa de la marca de agua usa un lienzo reducido: las medidas son relativas, así que se ve igual que en la exportación. */
  const overlayWidth = $derived(Math.min(width, 960));
  const overlayHeight = $derived(Math.max(1, Math.round((overlayWidth * height) / width)));

  $effect(() => {
    const canvas = overlay;
    const snapshot = $state.snapshot(config) as ProtectionConfig;
    const off = layersOff;
    const w = overlayWidth;
    const h = overlayHeight;
    if (!canvas) return;
    let cancelled = false;
    const frame = requestAnimationFrame(async () => {
      try {
        await ensureFontsLoaded(snapshot);
      } catch {
        // Si falta una tipografía se dibuja con la de respaldo: la vista previa no debe romperse.
      }
      if (cancelled) return;
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, w, h);
      if (!off) renderWatermarkOverlay(ctx, w, h, snapshot);
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  });
</script>

<div class="stage" style:--ar={width / height}>
  <!-- svelte-ignore a11y_media_has_caption -->
  <video src={url} controls playsinline preload="metadata"></video>
  <canvas bind:this={overlay} class="overlay" aria-hidden="true"></canvas>
</div>

<style>
  .stage {
    position: relative;
    aspect-ratio: var(--ar);
    width: min(100%, calc(min(55vh, 480px) * var(--ar)));
    width: min(100%, calc(min(55dvh, 480px) * var(--ar)));
    margin: 0 auto;
    background: #000;
    border-radius: 8px;
    overflow: hidden;
  }

  video {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: contain;
    background: #000;
  }

  .overlay {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    pointer-events: none;
  }
</style>
