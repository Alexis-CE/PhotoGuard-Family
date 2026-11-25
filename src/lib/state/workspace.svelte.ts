import { DEFAULT_CONFIG, type ProtectionConfig } from '$lib/types/watermark';
import { exportPhoto, ImageImportError, loadPhoto, type LoadedPhoto } from '$lib/engines/image';
import { FontLoadError } from '$lib/engines/fontLoader';
import { LAYERS_OFF_MESSAGE } from '$lib/utils/modes';
import type { SectionId } from '$lib/sections';

function download(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Revocar en diferido: algunos navegadores móviles aún leen el blob tras el click.
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

class Workspace {
  /** Siempre se arranca en Inicio: no se recuerda la última herramienta. */
  section = $state<SectionId>('home');
  config = $state<ProtectionConfig>(structuredClone(DEFAULT_CONFIG));
  /**
   * Patrón y Emblema desactivados a la vez. No es un modo guardable (los presets siguen usando
   * pattern/emblem/both): conserva el último `config.mode` y solo bloquea la exportación.
   */
  layersOff = $state(false);

  /** .raw: ImageBitmap/canvas no deben convertirse en proxies reactivos. */
  photo = $state.raw<LoadedPhoto | null>(null);
  loading = $state(false);
  exporting = $state(false);
  error = $state<string | null>(null);
  notice = $state<string | null>(null);

  #loadToken = 0;

  /** Hay trabajo en curso: no se debe recargar la app (p. ej. para actualizarla). */
  get busy(): boolean {
    return this.loading || this.exporting;
  }

  /**
   * Navegación entre pantallas con historial, para que «Atrás» (Android) vuelva a Inicio.
   * Pila máxima: [Inicio, herramienta]; entre herramientas se reemplaza la entrada.
   */
  initNavigation(): void {
    // Un recargo SIEMPRE cae en Inicio, aunque el navegador conserve history.state.
    history.replaceState({ section: 'home' }, '');
    this.section = 'home';
    window.addEventListener('popstate', (event) => {
      const state = event.state as { section?: SectionId } | null;
      this.section = state?.section ?? 'home';
    });
  }

  go(next: SectionId): void {
    const from = this.section;
    if (next === from) return;
    this.section = next;
    const current = (history.state as { section?: SectionId } | null)?.section;
    if (next === 'home') {
      if (current && current !== 'home') history.back();
    } else if (from === 'home') {
      history.pushState({ section: next }, '');
    } else {
      history.replaceState({ section: next }, '');
    }
  }

  async importFile(file: File): Promise<void> {
    const token = ++this.#loadToken;
    this.loading = true;
    this.error = null;
    this.notice = null;
    try {
      const next = await loadPhoto(file);
      if (token !== this.#loadToken) {
        next.dispose();
        return;
      }
      const previous = this.photo;
      this.photo = next;
      previous?.dispose();
    } catch (error) {
      if (token === this.#loadToken) {
        this.error =
          error instanceof ImageImportError
            ? error.message
            : 'No se pudo abrir la imagen. Prueba con otro archivo.';
        if (!(error instanceof ImageImportError)) console.error(error);
      }
    } finally {
      if (token === this.#loadToken) this.loading = false;
    }
  }

  async exportCurrent(): Promise<void> {
    const photo = this.photo;
    if (!photo || this.exporting) return;
    if (this.layersOff) {
      this.error = LAYERS_OFF_MESSAGE;
      return;
    }
    this.exporting = true;
    this.error = null;
    this.notice = null;
    try {
      // Un ciclo de pintura para que el estado «Exportando…» se vea antes del trabajo pesado.
      await new Promise((resolve) => setTimeout(resolve, 30));
      const result = await exportPhoto(photo, $state.snapshot(this.config));
      download(result.blob, result.filename);
      if (result.downscaled) {
        this.notice = `La foto superaba el límite de píxeles de este navegador; se exportó a ${result.width}×${result.height}.`;
      }
    } catch (error) {
      console.error(error);
      this.error =
        error instanceof FontLoadError
          ? `La exportación se canceló: ${error.message}`
          : 'No se pudo exportar la imagen. Prueba con otro formato o una foto más pequeña.';
    } finally {
      this.exporting = false;
    }
  }

  /**
   * Reemplaza la configuración del editor (la usan los presets). Vista previa y exportación leen
   * este mismo estado, así que no hay un segundo sistema de configuración que sincronizar.
   */
  applyConfig(config: ProtectionConfig): void {
    this.config = structuredClone(config);
    this.layersOff = false;
  }
  resetConfig(): void {
    this.config = structuredClone(DEFAULT_CONFIG);
    this.layersOff = false;
  }

  dismissMessages(): void {
    this.error = null;
    this.notice = null;
  }
}

export const workspace = new Workspace();
