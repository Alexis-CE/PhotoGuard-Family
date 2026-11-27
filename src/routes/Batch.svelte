<script lang="ts">
  import MultiFilePicker from '$lib/components/MultiFilePicker.svelte';
  import { MAX_BATCH_FILES } from '$lib/services/batchQueue';
  import { batch, CURRENT_CONFIG } from '$lib/state/batch.svelte';
  import { formatBytes } from '$lib/utils/format';

  const uid = $props.id();

  let picker = $state<ReturnType<typeof MultiFilePicker> | null>(null);
  let dragging = $state(false);

  const view = $derived(batch.view);
  const results = $derived(batch.results);
  const resultBytes = $derived(results.reduce((sum, photo) => sum + photo.size, 0));
  const shareMode = $derived(batch.shareMode);
  const counts = $derived(view?.counts);
  const retryCount = $derived((counts?.error ?? 0) + (counts?.cancelled ?? 0));
  const progressPercent = $derived(view ? Math.round(view.progress * 100) : 0);
  const canShareHere = $derived(batch.isMobile && shareMode !== 'none');

  function onDrop(event: DragEvent): void {
    event.preventDefault();
    dragging = false;
    if (batch.started) return;
    void batch.addFiles(Array.from(event.dataTransfer?.files ?? []));
  }

  function statusText(item: { status: string; error: string | null; released: boolean }): string {
    switch (item.status) {
      case 'pending':
        return 'En espera';
      case 'processing':
        return 'Procesando…';
      case 'done':
        return item.released ? 'Entregada' : 'Lista';
      case 'error':
        return item.error ?? 'No se pudo procesar';
      default:
        return 'Cancelada';
    }
  }
</script>

<MultiFilePicker bind:this={picker} onpick={(files) => void batch.addFiles(files)} />

<div class="wrap batch">
  <header>
    <h2>Por lotes</h2>
    <p class="lead">Protege muchas fotos de una vez. Todo se procesa en este dispositivo y las fotos no se suben a ningún sitio.</p>
  </header>

  {#if batch.error}
    <div class="banner error" role="alert">
      <span>{batch.error}</span>
      <button type="button" class="x" aria-label="Cerrar aviso" onclick={() => batch.dismissMessages()}>×</button>
    </div>
  {/if}
  {#if batch.notice}
    <div class="banner" role="status">
      <span>{batch.notice}</span>
      <button type="button" class="x" aria-label="Cerrar aviso" onclick={() => batch.dismissMessages()}>×</button>
    </div>
  {/if}

  {#if !batch.started}
    <!-- 1. Fotos -->
    <div
      class="box drop"
      class:dragging
      aria-labelledby="{uid}-fotos"
      role="region"
      ondragover={(event) => {
        event.preventDefault();
        dragging = true;
      }}
      ondragleave={() => (dragging = false)}
      ondrop={onDrop}
    >
      <h3 id="{uid}-fotos">1. Elige las fotos</h3>
      <div class="actions">
        <button type="button" class="btn primary" disabled={batch.adding} onclick={() => picker?.open('gallery')}>Elegir de la galería</button>
        <button type="button" class="btn" disabled={batch.adding} onclick={() => picker?.open('files')}>Elegir archivos</button>
      </div>
      <p class="note">Hasta {MAX_BATCH_FILES} fotos por lote · JPG, JFIF, PNG o WEBP. También puedes arrastrarlas aquí.</p>

      {#if batch.adding}
        <p class="loading"><span class="spinner" aria-hidden="true"></span> Revisando las fotos…</p>
      {/if}

      {#if batch.count > 0}
        <p class="summary" aria-live="polite">
          <strong>{batch.count} {batch.count === 1 ? 'foto' : 'fotos'}</strong> · {formatBytes(batch.selectedBytes)} en total
        </p>
        <ul class="list" aria-label="Fotos seleccionadas">
          {#each batch.files as item (item.id)}
            <li>
              <span class="name">{item.name}</span>
              <span class="size">{formatBytes(item.size)}</span>
              <button type="button" class="x" aria-label="Quitar {item.name}" onclick={() => batch.removeFile(item.id)}>×</button>
            </li>
          {/each}
        </ul>
        <div class="actions">
          <button type="button" class="btn ghost" onclick={() => batch.clearFiles()}>Quitar todas</button>
        </div>
      {/if}

      {#if batch.rejected.length > 0}
        <div class="rejected" role="alert">
          <p><strong>No se agregaron {batch.rejected.length} {batch.rejected.length === 1 ? 'archivo' : 'archivos'}:</strong></p>
          <ul>
            {#each batch.rejected as item, index (index)}
              <li><span class="name">{item.name}</span> — {item.reason}</li>
            {/each}
          </ul>
          <button type="button" class="btn ghost" onclick={() => batch.dismissRejected()}>Entendido</button>
        </div>
      {/if}
    </div>

    <!-- 2. Configuración -->
    <section class="box" aria-labelledby="{uid}-config">
      <h3 id="{uid}-config">2. Elige la marca de agua</h3>
      <label for="{uid}-source">Configuración</label>
      <select id="{uid}-source" bind:value={batch.source}>
        <option value={CURRENT_CONFIG}>La configuración actual de Proteger</option>
        {#each batch.presetOptions as option (option.id)}
          <option value={option.id}>Preset: {option.label}</option>
        {/each}
      </select>
      {#if batch.configProblem}
        <p class="note warn" role="alert">{batch.configProblem}</p>
      {:else}
        <p class="note">La configuración se fija al empezar: si luego la cambias en Proteger, este lote no se ve afectado.</p>
      {/if}
    </section>

    <!-- 3. Procesar -->
    <section class="box" aria-labelledby="{uid}-go">
      <h3 id="{uid}-go">3. Procesa el lote</h3>
      <div class="actions">
        <button
          type="button"
          class="btn primary"
          disabled={batch.count === 0 || batch.configProblem !== null || batch.adding}
          onclick={() => void batch.start()}
        >
          {batch.count > 0 ? `Procesar ${batch.count} ${batch.count === 1 ? 'foto' : 'fotos'}` : 'Procesar fotos'}
        </button>
      </div>
      {#if batch.count === 0}
        <p class="note">Elige al menos una foto para empezar.</p>
      {/if}
    </section>
  {:else if view}
    <!-- Progreso -->
    <section class="box" aria-labelledby="{uid}-prog">
      <h3 id="{uid}-prog">
        {#if batch.running && view.phase !== 'cancelling'}Procesando…{:else if view.phase === 'cancelling'}Cancelando…{:else if batch.paused}En pausa{:else}Lote terminado{/if}
      </h3>
      {#if batch.summary}<p class="note">Con la {batch.summary}.</p>{/if}
      <div
        class="progress"
        role="progressbar"
        aria-valuemin="0"
        aria-valuemax={view.total}
        aria-valuenow={view.completed}
        aria-label="Progreso del lote"
      >
        <div class="bar" style:width="{progressPercent}%"></div>
      </div>
      <p class="summary" aria-live="polite">
        {view.completed} de {view.total} · {counts?.done ?? 0} {(counts?.done ?? 0) === 1 ? 'lista' : 'listas'}{#if (counts?.error ?? 0) > 0}
          · {counts?.error} con error{/if}{#if (counts?.cancelled ?? 0) > 0} · {counts?.cancelled} canceladas{/if}
      </p>

      {#if view.prepareError}
        <p class="note warn" role="alert">{view.prepareError}</p>
      {/if}

      {#if batch.paused}
        <div class="pause" role="status">
          <p>
            <strong>Pausa para cuidar la memoria.</strong> Guarda o comparte las fotos ya listas y luego pulsa «Continuar»: se libera su memoria y el lote sigue
            con las que faltan.
          </p>
          <button type="button" class="btn primary" disabled={!batch.canContinue} onclick={() => void batch.continueAfterSaving()}>Continuar</button>
          {#if !batch.canContinue}<p class="note">Se activa cuando hayas descargado o compartido todas las fotos listas.</p>{/if}
        </div>
      {/if}

      <div class="actions">
        {#if batch.running || batch.paused}
          <button type="button" class="btn" disabled={view.phase === 'cancelling'} onclick={() => batch.cancel()}>Cancelar</button>
        {/if}
        {#if batch.finished && retryCount > 0}
          <button type="button" class="btn" onclick={() => void batch.retry()}>
            Reintentar {retryCount} {retryCount === 1 ? 'foto' : 'fotos'}
          </button>
        {/if}
        {#if batch.finished}
          <button type="button" class="btn ghost" onclick={() => batch.newBatch()}>Nuevo lote</button>
        {/if}
      </div>
      {#if batch.finished && (counts?.cancelled ?? 0) > 0 && (counts?.done ?? 0) > 0}
        <p class="note">Se canceló el lote: las fotos ya procesadas se conservan y puedes descargarlas.</p>
      {/if}
      {#if batch.running && !batch.paused}
        <p class="note">Puedes cambiar de sección: el lote sigue procesándose. No cierres la aplicación hasta que termine.</p>
      {/if}
    </section>

    <!-- Estado de cada foto -->
    <section class="box" aria-label="Estado de cada foto">
      <ul class="list status" aria-label="Fotos del lote">
        {#each view.items as item (item.id)}
          {@const finished = results.find((photo) => photo.id === item.id)}
          <li class={item.status}>
            <span class="name">{item.name}</span>
            <span class="state" class:bad={item.status === 'error'}>{statusText(item)}</span>
            {#if finished}
              <span class="size">{formatBytes(finished.size)}</span>
              <span class="row-actions">
                <button type="button" class="btn small" onclick={() => batch.downloadOne(item.id)}>Descargar</button>
                {#if canShareHere}
                  <button type="button" class="btn small" onclick={() => void batch.shareOne(item.id)}>Compartir</button>
                {/if}
              </span>
            {/if}
          </li>
        {/each}
      </ul>
    </section>

    <!-- Resultados -->
    {#if results.length > 0}
      <section class="box" aria-labelledby="{uid}-res">
        <h3 id="{uid}-res">Tus fotos protegidas</h3>
        <p class="summary">{results.length} {results.length === 1 ? 'foto lista' : 'fotos listas'} · {formatBytes(resultBytes)}</p>

        {#if batch.isMobile}
          {#if shareMode === 'all'}
            <div class="actions">
              <button type="button" class="btn primary" onclick={() => void batch.shareAll()}>Compartir o guardar fotos</button>
            </div>
            <p class="note">Se abre el menú de tu teléfono: elige «Guardar imagen» o tu app de fotos. Así no necesitas descomprimir nada.</p>
          {:else if shareMode === 'single'}
            <p class="note">Tu navegador solo permite compartir una foto a la vez: toca «Compartir» en cada foto, o descarga todo en un ZIP.</p>
          {:else}
            <p class="note">Este navegador no abre el menú de compartir. Descarga las fotos una por una o todas en un ZIP.</p>
          {/if}
        {/if}

        <div class="actions">
          <button
            type="button"
            class="btn"
            class:primary={!batch.isMobile || shareMode !== 'all'}
            disabled={batch.zipping}
            onclick={() => void batch.downloadZip()}
          >
            {batch.zipping ? 'Preparando ZIP…' : 'Descargar todo (ZIP)'}
          </button>
        </div>

        {#if batch.zipParts.length > 1}
          <ul class="list parts" aria-label="Partes del ZIP">
            {#each batch.zipParts as part, index (part.name)}
              <li>
                <span class="name">Parte {part.part} de {part.parts} · {part.photoCount} fotos</span>
                <span class="size">{formatBytes(part.bytes)}</span>
                <button type="button" class="btn small" onclick={() => batch.downloadZipPart(index)}>Descargar</button>
              </li>
            {/each}
          </ul>
        {/if}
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
  label { font-size: 13px; color: var(--muted); }
  .box { display: flex; flex-direction: column; gap: 10px; padding: 14px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); }
  .box.drop.dragging { border-color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); }
  .actions { display: flex; gap: 8px; flex-wrap: wrap; }
  .banner { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 12px; border: 1px solid var(--border); background: var(--surface); border-radius: 8px; font-size: 13.5px; }
  .banner span { flex: 1; }
  .banner.error { border-color: var(--danger); color: #ffd2cc; }
  .x { flex: none; width: 32px; height: 32px; line-height: 1; background: transparent; border: 0; color: inherit; font-size: 20px; }
  .list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; max-height: 360px; overflow-y: auto; }
  .list li { display: flex; align-items: center; gap: 10px; padding: 6px 4px 6px 10px; background: var(--bg); border: 1px solid var(--border); border-radius: 8px; font-size: 13.5px; flex-wrap: wrap; }
  .list.status { max-height: none; }
  .name { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  .size { color: var(--muted); font-size: 12.5px; white-space: nowrap; }
  .state { color: var(--muted); font-size: 12.5px; }
  .state.bad { color: #ffd2cc; }
  li.done .state { color: var(--accent); }
  .row-actions { display: flex; gap: 6px; }
  .btn.small { min-height: 32px; padding: 0 10px; font-size: 13px; }
  .rejected { display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border: 1px solid var(--danger); border-radius: 8px; font-size: 13.5px; align-items: flex-start; }
  .rejected ul { margin: 0; padding-left: 18px; color: #ffd2cc; }
  .pause { display: flex; flex-direction: column; gap: 8px; align-items: flex-start; padding: 10px 12px; border: 1px solid var(--accent); border-radius: 8px; font-size: 13.5px; }
  .progress { height: 10px; background: var(--bg); border: 1px solid var(--border); border-radius: 99px; overflow: hidden; }
  .bar { height: 100%; background: var(--accent); transition: width 0.2s; }
  .loading { display: flex; align-items: center; gap: 10px; color: var(--muted); }
  .spinner { width: 18px; height: 18px; border: 3px solid var(--border); border-top-color: var(--accent); border-radius: 50%; animation: spin 0.8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (max-width: 520px) {
    .wrap { padding-top: 18px; }
    .actions .btn { flex: 1 1 100%; }
    .row-actions { width: 100%; }
    .row-actions .btn { flex: 1; }
  }
</style>
