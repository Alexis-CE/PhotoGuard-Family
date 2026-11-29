<script lang="ts">
  import { workspace as ws } from '$lib/state/workspace.svelte';
  import type { CompositionMode } from '$lib/types/watermark';
  import { LAYERS_OFF_MESSAGE, layerState, toggleLayer, type LayerTarget } from '$lib/utils/modes';

  /** Configuración que gobiernan los checkboxes: la de Proteger por defecto, o la de otra pantalla (videos). */
  let { model = ws }: { model?: { config: { mode: CompositionMode }; layersOff: boolean } } = $props();

  const items: { target: LayerTarget; label: string }[] = [
    { target: 'pattern', label: 'Patrón' },
    { target: 'emblem', label: 'Emblema' }
  ];

  const state = $derived(layerState(model.config.mode, model.layersOff));

  function toggle(event: Event, target: LayerTarget): void {
    const input = event.currentTarget as HTMLInputElement;
    const next = toggleLayer(model.config.mode, model.layersOff, target, input.checked);
    model.config.mode = next.mode;
    model.layersOff = next.layersOff;
  }
</script>

<div class="modes" role="group" aria-label="Componentes de protección">
  {#each items as item (item.target)}
    <label class="tile" class:on={state[item.target]}>
      <input type="checkbox" checked={state[item.target]} onclick={(event) => toggle(event, item.target)} />
      <span class="box" aria-hidden="true">
        <svg viewBox="0 0 16 16"><path d="M3.5 8.5l3 3 6-7" /></svg>
      </span>
      <span class="text">{item.label}</span>
    </label>
  {/each}
</div>
{#if model.layersOff}
  <p class="hint" role="alert">{LAYERS_OFF_MESSAGE}</p>
{/if}

<style>
  .modes {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }

  .tile {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    min-width: 0;
    min-height: 46px;
    padding: 0 8px;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 9px;
    color: var(--muted);
    cursor: pointer;
    transition: border-color 0.15s, background 0.15s, color 0.15s;
  }

  .tile.on {
    background: var(--surface-2);
    border-color: color-mix(in srgb, var(--accent) 70%, var(--border));
    color: var(--text);
  }

  .tile input {
    position: absolute;
    inset: 0;
    opacity: 0;
    margin: 0;
    cursor: pointer;
  }

  .tile:has(input:focus-visible) {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .box {
    flex: none;
    display: grid;
    place-items: center;
    width: 20px;
    height: 20px;
    border: 1.5px solid var(--muted);
    border-radius: 6px;
    transition: background 0.15s, border-color 0.15s;
  }

  .box svg {
    width: 14px;
    height: 14px;
    fill: none;
    stroke: var(--accent-ink);
    stroke-width: 2.2;
    stroke-linecap: round;
    stroke-linejoin: round;
    opacity: 0;
    transform: scale(0.6);
    transition: opacity 0.15s, transform 0.15s;
  }

  .tile.on .box {
    background: var(--accent);
    border-color: var(--accent);
  }

  .tile.on .box svg {
    opacity: 1;
    transform: scale(1);
  }

  .text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 13.5px;
    font-weight: 550;
  }

  .hint {
    margin-top: 6px;
    font-size: 12.5px;
    color: #ffd2cc;
  }
</style>
