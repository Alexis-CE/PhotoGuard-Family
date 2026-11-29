<script lang="ts">
  import ControlPanel from '$lib/components/ControlPanel.svelte';
  import ModeToggles from '$lib/components/ModeToggles.svelte';
  import VideoPreview from '$lib/components/VideoPreview.svelte';
  import {
    formatDuration,
    VIDEO_ACCEPT,
    VIDEO_MAX_BYTES,
    VIDEO_MAX_DURATION_S,
    VIDEO_MAX_OUTPUT_LONG_SIDE
  } from '$lib/services/videoFormats';
  import { video } from '$lib/state/video.svelte';
  import { formatBytes } from '$lib/utils/format';

  const uid = $props.id();

  let input = $state<HTMLInputElement | null>(null);
  let dragging = $state(false);

  const caps = $derived(video.capabilities);
  const info = $derived(video.info);
  const progressPercent = $derived(video.progress ? Math.round(video.progress.ratio * 100) : 0);

  function onPick(event: Event): void {
    const el = event.currentTarget as HTMLInputElement;
    const file = el.files?.[0];
    if (file) void video.selectFile(file);
    el.value = '';
  }

  function onDrop(event: DragEvent): void {
    event.preventDefault();
    dragging = false;
    const file = event.dataTransfer?.files?.[0];
    if (file) void video.selectFile(file);
  }
</script>

<input bind:this={input} type="file" accept={VIDEO_ACCEPT} hidden onchange={onPick} />

<div class="wrap videos">
  <header>
    <h2>Videos</h2>
    <p class="lead">Pon tu marca de agua en un video. Todo se procesa en este dispositivo: el video no se sube a ningún sitio.</p>
  </header>

  {#if !caps.canProcess}
    <div class="banner error" role="alert">
      <span>{caps.problems[0]}</span>
    </div>
  {/if}
  {#if video.error}
    <div class="banner error" role="alert">
      <span>{video.error}</span>
      <button type="button" class="x" aria-label="Cerrar aviso" onclick={() => video.dismissMessages()}>×</button>
    </div>
  {/if}
  {#if video.notice}
    <div class="banner" role="status">
      <span>{video.notice}</span>
      <button type="button" class="x" aria-label="Cerrar aviso" onclick={() => video.dismissMessages()}>×</button>
    </div>
  {/if}

  <!-- 1. Video -->
  <div
    class="box drop"
    class:dragging
    role="region"
    aria-labelledby="{uid}-v1"
    ondragover={(event) => {
      event.preventDefault();
      dragging = true;
    }}
    ondragleave={() => (dragging = false)}
    ondrop={onDrop}
  >
    <h3 id="{uid}-v1">1. Elige el video</h3>
    {#if video.file && info}
      <p class="fileinfo">
        <strong>{video.file.name}</strong>
        <span>{formatDuration(info.duration)} · {info.width}×{info.height} · {formatBytes(video.file.size)}</span>
      </p>
      <div class="actions">
        <button type="button" class="btn" disabled={video.busy} onclick={() => input?.click()}>Cambiar video</button>
        <button type="button" class="btn ghost" disabled={video.busy} onclick={() => video.clear()}>Quitar</button>
      </div>
    {:else}
      <div class="actions">
        <button type="button" class="btn primary" disabled={video.busy} onclick={() => input?.click()}>
          {video.loading ? 'Revisando el video…' : 'Elegir video'}
        </button>
      </div>
    {/if}
    <p class="note">
      MP4, MOV, M4V o WEBM · hasta {formatDuration(VIDEO_MAX_DURATION_S)} y {Math.round(VIDEO_MAX_BYTES / 1_000_000)} MB. También puedes arrastrarlo aquí.
    </p>
  </div>

  {#if video.file && info && video.phase !== 'idle'}
    {#if !video.processing}
      <!-- Vista previa con la marca de agua superpuesta -->
      {#if video.previewUrl}
        <section class="box" aria-label="Vista previa">
          <VideoPreview url={video.previewUrl} width={info.width} height={info.height} config={video.config} layersOff={video.layersOff} />
          <p class="note">La marca de agua que ves sobre el video es la que se grabará en el archivo.</p>
        </section>
      {/if}

      <!-- 2. Marca de agua -->
      <section class="box" aria-labelledby="{uid}-v2">
        <h3 id="{uid}-v2">2. Configura la marca de agua</h3>
        <p class="note">Esta configuración es solo para videos: no cambia Proteger ni tus presets de fotos.</p>
        <ModeToggles model={video} />
        <ControlPanel model={video} showExport={false} />
      </section>
    {/if}

    <!-- 3. Procesar -->
    <section class="box" aria-labelledby="{uid}-v3">
      <h3 id="{uid}-v3">3. Procesa el video</h3>

      {#if caps.format}
        <p class="note">
          Se guardará como <strong>{caps.format.container === 'mp4' ? 'MP4' : 'WebM'}</strong> ({caps.format.label}), el formato que este navegador puede crear. Se reduce a {VIDEO_MAX_OUTPUT_LONG_SIDE}
          píxeles de lado largo si es más grande.
        </p>
      {/if}

      {#if video.audioMessage}
        <p class="note" class:warn={video.needsNoAudioConsent}>{video.audioMessage}</p>
      {/if}
      {#if video.needsNoAudioConsent && !video.processing}
        <label class="check">
          <input type="checkbox" bind:checked={video.allowNoAudio} />
          <span>Entiendo que el video saldrá sin sonido</span>
        </label>
      {/if}

      {#if video.processing}
        <div
          class="progress"
          role="progressbar"
          aria-valuemin="0"
          aria-valuemax="100"
          aria-valuenow={progressPercent}
          aria-label="Progreso del video"
        >
          <div class="bar" style:width="{progressPercent}%"></div>
        </div>
        <p class="summary" aria-live="polite">
          {#if video.progress?.paused}
            En pausa: vuelve a esta pestaña para continuar.
          {:else if video.progress}
            {progressPercent}% · {formatDuration(video.progress.currentTime)} de {formatDuration(video.progress.duration)}
          {:else}
            Preparando…
          {/if}
        </p>
        <p class="note">El proceso dura lo mismo que el video. Mantén esta pestaña abierta y visible hasta que termine.</p>
        <div class="actions">
          <button type="button" class="btn" onclick={() => video.cancel()}>Cancelar</button>
        </div>
      {:else}
        <div class="actions">
          <button type="button" class="btn primary" disabled={!video.canStart} onclick={() => void video.start()}>
            {video.phase === 'done' ? 'Procesar de nuevo' : 'Procesar video'}
          </button>
        </div>
        {#if video.blocker}<p class="note warn">{video.blocker}</p>{/if}
      {/if}
    </section>

    <!-- Resultado -->
    {#if video.phase === 'done' && video.result && video.resultUrl}
      <section class="box" aria-labelledby="{uid}-v4">
        <h3 id="{uid}-v4">Tu video protegido</h3>
        <!-- svelte-ignore a11y_media_has_caption -->
        <video class="result" src={video.resultUrl} controls playsinline preload="metadata"></video>
        <p class="summary">
          <strong>{video.result.container === 'mp4' ? 'MP4' : 'WebM'}</strong> · {video.result.width}×{video.result.height} · {formatDuration(video.result.duration)} ·
          {formatBytes(video.result.blob.size)} · {video.result.audio === 'kept' ? 'con audio' : 'sin audio'}
        </p>
        <div class="actions">
          <button type="button" class="btn primary" onclick={() => video.download()}>Descargar {video.result.filename}</button>
        </div>
      </section>
    {/if}
  {/if}
</div>

<style>
  .wrap { max-width: 720px; margin: 0 auto; padding: 28px 18px calc(48px + var(--safe-bottom)); display: flex; flex-direction: column; gap: 16px; }
  h2 { font-size: 26px; margin-bottom: 4px; }
  h3 { font-size: 16px; font-weight: 650; }
  .lead, .note { color: var(--muted); }
  .note { font-size: 13px; }
  .note.warn { color: #ffd2a3; }
  .summary { font-size: 14px; }
  .box { display: flex; flex-direction: column; gap: 10px; padding: 14px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); }
  .box.drop.dragging { border-color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); }
  .actions { display: flex; gap: 8px; flex-wrap: wrap; }
  .banner { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 12px; border: 1px solid var(--border); background: var(--surface); border-radius: 8px; font-size: 13.5px; }
  .banner span { flex: 1; }
  .banner.error { border-color: var(--danger); color: #ffd2cc; }
  .x { flex: none; width: 32px; height: 32px; line-height: 1; background: transparent; border: 0; color: inherit; font-size: 20px; }
  .fileinfo { display: flex; flex-direction: column; gap: 2px; font-size: 14px; }
  .fileinfo strong { overflow-wrap: anywhere; }
  .fileinfo span { color: var(--muted); font-size: 13px; }
  .check { display: flex; align-items: center; gap: 10px; font-size: 14px; cursor: pointer; }
  .check input { width: 20px; height: 20px; accent-color: var(--accent); }
  .progress { height: 10px; background: var(--bg); border: 1px solid var(--border); border-radius: 99px; overflow: hidden; }
  .bar { height: 100%; background: var(--accent); transition: width 0.2s; }
  .result { width: 100%; max-height: min(55vh, 480px); max-height: min(55dvh, 480px); background: #000; border-radius: 8px; }
  @media (max-width: 520px) {
    .wrap { padding-top: 18px; }
    .actions .btn { flex: 1 1 100%; }
  }
</style>
