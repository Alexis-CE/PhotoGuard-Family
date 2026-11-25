import type { CompositionMode, ProtectionConfig } from '$lib/types/watermark';

/**
 * Dos checkboxes, Patrón y Emblema, son una vista de `config.mode`:
 *   solo Patrón  → 'pattern'
 *   solo Emblema → 'emblem'
 *   ambos        → 'both' (combinación híbrida; los presets antiguos con 'both' siguen igual)
 * «Ninguno» no es un modo guardable: es el estado de edición `layersOff` del workspace, que conserva
 * el último `mode` y bloquea la exportación. Funciones puras: la interfaz solo las llama.
 */
export type LayerTarget = 'pattern' | 'emblem';

export interface LayerState {
  pattern: boolean;
  emblem: boolean;
}

export function layerState(mode: CompositionMode, layersOff: boolean): LayerState {
  if (layersOff) return { pattern: false, emblem: false };
  return { pattern: mode !== 'emblem', emblem: mode !== 'pattern' };
}

/** Resultado de marcar/desmarcar un componente. Si no queda ninguno, se conserva el modo y se marca `layersOff`. */
export function toggleLayer(
  mode: CompositionMode,
  layersOff: boolean,
  target: LayerTarget,
  checked: boolean
): { mode: CompositionMode; layersOff: boolean } {
  const next = { ...layerState(mode, layersOff), [target]: checked };
  if (!next.pattern && !next.emblem) return { mode, layersOff: true };
  return { mode: next.pattern && next.emblem ? 'both' : next.pattern ? 'pattern' : 'emblem', layersOff: false };
}

/**
 * Copia sin textos en ambas capas: el motor (que ya omite una capa sin texto) dibuja solo la foto.
 * Así «ninguna capa» no requiere tocar el motor de renderizado.
 */
export function withoutLayers(config: ProtectionConfig): ProtectionConfig {
  const copy = structuredClone(config);
  copy.pattern.text = '';
  copy.emblem.text = '';
  return copy;
}

export const LAYERS_OFF_MESSAGE = 'Activa Patrón o Emblema: sin ninguna capa no hay protección y no se puede exportar.';
