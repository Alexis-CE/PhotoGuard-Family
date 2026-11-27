import { findMissingFontIds, parseProtectionConfig } from '$lib/services/presetValidation';
import { BatchQueue, MAX_BATCH_FILES, type BatchSnapshot } from '$lib/services/batchQueue';
import { createBatchQueue, type BatchQueueSetup, type BatchResult } from '$lib/services/batchProcessor';
import { validateImageFile } from '$lib/services/batchFiles';
import { shareFiles, shareSupport, toShareFiles, type ShareOutcome, type ShareSupport } from '$lib/services/shareFiles';
import {
  buildZipParts,
  ZIP_PART_MAX_BYTES_DESKTOP,
  ZIP_PART_MAX_BYTES_MOBILE,
  type BuildZipPartsOptions,
  type ZipPartFile
} from '$lib/services/zipParts';
import { ZipError, type ZipInputEntry } from '$lib/services/zipWriter';
import { presets } from '$lib/state/presets.svelte';
import { workspace } from '$lib/state/workspace.svelte';
import { isFactoryPreset, type PresetRecord } from '$lib/types/preset';
import type { ProtectionConfig } from '$lib/types/watermark';
import { download } from '$lib/utils/download';
import { readPlatform } from '$lib/utils/platform';
import { LAYERS_OFF_MESSAGE } from '$lib/utils/modes';

/** Resultados en memoria a partir de los cuales el lote se pausa para que el usuario los guarde. */
export const BATCH_MEMORY_LIMIT_DESKTOP = 800_000_000;
export const BATCH_MEMORY_LIMIT_MOBILE = 250_000_000;

/** Valor de `source` para «la configuración actual de Proteger»; cualquier otro valor es el id de un preset. */
export const CURRENT_CONFIG = 'current';

export interface SelectedFile {
  id: number;
  key: string;
  file: File;
  name: string;
  size: number;
}

export interface RejectedFile {
  name: string;
  reason: string;
}

export interface FinishedPhoto {
  id: number;
  /** Nombre original de la foto. */
  original: string;
  /** Nombre único dentro del lote. */
  filename: string;
  blob: Blob;
  size: number;
}

export interface BatchStateDeps {
  createQueue: (setup: BatchQueueSetup) => BatchQueue<File, BatchResult, ProtectionConfig>;
  /** Copia de la configuración actual de Proteger (el lote nunca la modifica). */
  currentConfig: () => { config: ProtectionConfig; layersOff: boolean };
  presets: () => { items: readonly PresetRecord[]; defaultId: string | null };
  validateFile: (file: File) => Promise<string | null>;
  download: (blob: Blob, filename: string) => void;
  share: {
    support: (files: File[]) => ShareSupport;
    share: (files: File[]) => Promise<ShareOutcome>;
  };
  buildZips: (entries: readonly ZipInputEntry[], options: BuildZipPartsOptions) => Promise<ZipPartFile[]>;
  isMobile: () => boolean;
  now: () => Date;
}

const defaultDeps: BatchStateDeps = {
  createQueue: (setup) => createBatchQueue(setup),
  currentConfig: () => ({ config: $state.snapshot(workspace.config) as ProtectionConfig, layersOff: workspace.layersOff }),
  presets: () => ({ items: presets.items, defaultId: presets.defaultId }),
  validateFile: validateImageFile,
  download,
  share: { support: (files) => shareSupport(files), share: (files) => shareFiles(files) },
  buildZips: buildZipParts,
  isMobile: () => readPlatform().isMobile,
  now: () => new Date()
};

type ConfigResolution = { ok: true; config: ProtectionConfig; label: string } | { ok: false; error: string };

const MODE_LABELS = { pattern: 'Patrón', emblem: 'Emblema', both: 'Patrón y Emblema' } as const;

/**
 * Estado de la pantalla «Por lotes». Une selección, configuración, `BatchQueue` y entrega de resultados
 * (descarga, ZIP en partes y compartir). No toca la configuración de Proteger ni los presets, y no guarda
 * fotografías ni resultados en IndexedDB: todo vive en memoria durante la sesión.
 */
export class BatchState {
  files = $state.raw<SelectedFile[]>([]);
  rejected = $state.raw<RejectedFile[]>([]);
  /** CURRENT_CONFIG o el id de un preset. */
  source = $state<string>(CURRENT_CONFIG);
  view = $state.raw<BatchSnapshot<BatchResult> | null>(null);
  error = $state<string | null>(null);
  notice = $state<string | null>(null);
  adding = $state(false);
  zipping = $state(false);
  zipParts = $state.raw<ZipPartFile[]>([]);
  /** Ids de las fotos ya entregadas al navegador o al sistema (descarga, ZIP o menú de compartir). */
  delivered = $state.raw<ReadonlySet<number>>(new Set());
  /** Descripción de la configuración con la que se procesa el lote (congelada al iniciar). */
  summary = $state<string | null>(null);

  readonly #deps: BatchStateDeps;
  #queue: BatchQueue<File, BatchResult, ProtectionConfig> | null = null;
  #unsubscribe: (() => void) | null = null;
  #nextId = 1;
  #startedAt = new Date();
  #addChain: Promise<void> = Promise.resolve();

  constructor(deps: Partial<BatchStateDeps> = {}) {
    this.#deps = { ...defaultDeps, ...deps };
  }

  // ----- Selección --------------------------------------------------------------------------

  get count(): number {
    return this.files.length;
  }

  get selectedBytes(): number {
    return this.files.reduce((sum, file) => sum + file.size, 0);
  }

  get started(): boolean {
    return this.view !== null;
  }

  /** Procesando (incluye la preparación y el cierre tras cancelar). */
  get running(): boolean {
    const phase = this.view?.phase;
    return phase === 'preparing' || phase === 'running' || phase === 'cancelling';
  }

  /** Pausado porque los resultados en memoria alcanzaron el límite. */
  get paused(): boolean {
    return this.view?.phase === 'paused';
  }

  get finished(): boolean {
    return this.view?.phase === 'finished';
  }

  /** Hay trabajo en curso: no se debe recargar la app. */
  get busy(): boolean {
    return this.running || this.zipping || this.adding;
  }

  /** Añade fotos (máx. 50). Valida formato, tamaño y contenido de cada una; las inválidas se listan aparte. */
  addFiles(incoming: readonly File[]): Promise<void> {
    this.#addChain = this.#addChain.then(() => this.#add(incoming));
    return this.#addChain;
  }

  async #add(incoming: readonly File[]): Promise<void> {
    if (this.started) return;
    this.adding = true;
    this.error = null;
    this.notice = null;
    try {
      const list = [...this.files];
      const rejected = [...this.rejected];
      let overflow = 0;
      let duplicates = 0;
      for (const file of incoming) {
        const key = `${file.name}|${file.size}|${file.lastModified}`;
        if (list.some((item) => item.key === key)) {
          duplicates++;
          continue;
        }
        if (list.length >= MAX_BATCH_FILES) {
          overflow++;
          continue;
        }
        const reason = await this.#deps.validateFile(file);
        if (reason) rejected.push({ name: file.name, reason });
        else list.push({ id: this.#nextId++, key, file, name: file.name, size: file.size });
      }
      this.files = list;
      this.rejected = rejected;
      const notes: string[] = [];
      if (overflow > 0) notes.push(`Solo caben ${MAX_BATCH_FILES} fotos por lote: ${overflow} no se agregaron.`);
      if (duplicates > 0) notes.push(`${duplicates} ya estaban en la lista y se omitieron.`);
      this.notice = notes.length > 0 ? notes.join(' ') : null;
    } finally {
      this.adding = false;
    }
  }

  removeFile(id: number): void {
    if (this.started) return;
    this.files = this.files.filter((file) => file.id !== id);
    this.notice = null;
  }

  clearFiles(): void {
    if (this.started) return;
    this.files = [];
    this.rejected = [];
    this.notice = null;
  }

  dismissRejected(): void {
    this.rejected = [];
  }

  // ----- Configuración ----------------------------------------------------------------------

  /** Presets disponibles para elegir (el de fábrica primero). */
  get presetOptions(): { id: string; label: string }[] {
    const { items, defaultId } = this.#deps.presets();
    const effectiveDefault = defaultId ?? items[0]?.id ?? null;
    return items.map((preset) => ({
      id: preset.id,
      label: preset.id === effectiveDefault ? `${preset.name} · predeterminado` : isFactoryPreset(preset) ? `${preset.name} (de fábrica)` : preset.name
    }));
  }

  #resolveConfig(): ConfigResolution {
    try {
      if (this.source === CURRENT_CONFIG) {
        const current = this.#deps.currentConfig();
        if (current.layersOff) return { ok: false, error: LAYERS_OFF_MESSAGE };
        const config = parseProtectionConfig(structuredClone(current.config));
        return { ok: true, config, label: 'configuración actual de Proteger' };
      }
      const preset = this.#deps.presets().items.find((item) => item.id === this.source);
      if (!preset) return { ok: false, error: 'Ese preset ya no existe. Elige otro.' };
      const missing = findMissingFontIds(preset.config);
      if (missing.length > 0) {
        return { ok: false, error: `El preset «${preset.name}» usa la tipografía «${missing[0]}», que ya no está disponible.` };
      }
      return { ok: true, config: parseProtectionConfig(structuredClone(preset.config)), label: `preset «${preset.name}»` };
    } catch (error) {
      console.error(error);
      return { ok: false, error: 'La configuración elegida no es válida. Elige otra.' };
    }
  }

  /** Motivo por el que no se puede empezar con la configuración elegida (sin efectos), o null. */
  get configProblem(): string | null {
    const resolved = this.#resolveConfig();
    return resolved.ok ? null : resolved.error;
  }

  // ----- Procesamiento ----------------------------------------------------------------------

  /** Congela la configuración elegida y procesa las fotos de una en una. Resuelve al terminar o pausarse. */
  start(): Promise<void> {
    if (this.started) return Promise.resolve();
    this.error = null;
    this.notice = null;
    if (this.files.length === 0) {
      this.error = 'Agrega al menos una foto.';
      return Promise.resolve();
    }
    const resolved = this.#resolveConfig();
    if (!resolved.ok) {
      this.error = resolved.error;
      return Promise.resolve();
    }

    const now = this.#deps.now();
    this.#startedAt = now;
    const queue = this.#deps.createQueue({
      maxResultBytes: this.#deps.isMobile() ? BATCH_MEMORY_LIMIT_MOBILE : BATCH_MEMORY_LIMIT_DESKTOP,
      now
    });
    queue.add(this.files.map((item) => ({ name: item.name, size: item.size, source: item.file })));
    this.#queue = queue;
    const mode = MODE_LABELS[resolved.config.mode];
    const format = resolved.config.export.format === 'jpeg' ? `JPEG ${resolved.config.export.quality}%` : 'PNG';
    this.summary = `${resolved.label} · ${mode} · ${format}`;
    this.zipParts = [];
    this.delivered = new Set();
    this.view = queue.snapshot();
    this.#unsubscribe = queue.subscribe(() => {
      this.view = queue.snapshot();
    });
    return queue.start(resolved.config).catch((error) => {
      console.error(error);
      this.error = 'El procesamiento se detuvo por un error inesperado.';
    });
  }

  cancel(): void {
    this.#queue?.cancel();
  }

  /** Vuelve a procesar las fotos con error o canceladas, con la misma configuración congelada. */
  retry(): Promise<void> {
    const queue = this.#queue;
    if (!queue || !this.finished) return Promise.resolve();
    this.zipParts = [];
    this.error = null;
    this.notice = null;
    return queue.retryFailed();
  }

  /** Tras guardar lo terminado, libera esa memoria y sigue con las fotos pendientes. */
  get canContinue(): boolean {
    return this.paused && this.results.length > 0 && this.results.every((photo) => this.delivered.has(photo.id));
  }

  continueAfterSaving(): Promise<void> {
    const queue = this.#queue;
    if (!queue || !this.canContinue) return Promise.resolve();
    queue.releaseResults();
    this.zipParts = [];
    this.notice = null;
    return queue.resume();
  }

  /** Empieza un lote nuevo (descarta resultados y selección). No disponible mientras se procesa. */
  newBatch(): void {
    if (this.running || this.zipping) return;
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.#queue = null;
    this.view = null;
    this.files = [];
    this.rejected = [];
    this.zipParts = [];
    this.delivered = new Set();
    this.summary = null;
    this.error = null;
    this.notice = null;
  }

  // ----- Resultados y entrega ---------------------------------------------------------------

  /** Fotos terminadas que siguen en memoria. */
  get results(): FinishedPhoto[] {
    const items = this.view?.items ?? [];
    const out: FinishedPhoto[] = [];
    for (const item of items) {
      if (item.status === 'done' && item.result) {
        out.push({ id: item.id, original: item.name, filename: item.result.filename, blob: item.result.blob, size: item.resultBytes });
      }
    }
    return out;
  }

  /** Qué permite compartir este navegador con las fotos actuales. */
  get shareMode(): ShareSupport {
    const results = this.results;
    if (results.length === 0) return 'none';
    return this.#deps.share.support(toShareFiles(results));
  }

  get isMobile(): boolean {
    return this.#deps.isMobile();
  }

  #markDelivered(ids: readonly number[]): void {
    const next = new Set(this.delivered);
    for (const id of ids) next.add(id);
    this.delivered = next;
  }

  downloadOne(id: number): void {
    const photo = this.results.find((item) => item.id === id);
    if (!photo) return;
    this.#deps.download(photo.blob, photo.filename);
    this.#markDelivered([id]);
  }

  /**
   * ZIP de todo lo terminado, dividido automáticamente si el tamaño acumulado lo exige. Con una sola parte se
   * descarga al momento; con varias se muestran botones para cada parte.
   */
  async downloadZip(): Promise<void> {
    if (this.zipping) return;
    const results = this.results;
    if (results.length === 0) return;
    this.zipping = true;
    this.error = null;
    this.notice = null;
    this.zipParts = [];
    try {
      const parts = await this.#deps.buildZips(
        results.map((photo) => ({ name: photo.filename, data: photo.blob })),
        { maxBytes: this.#deps.isMobile() ? ZIP_PART_MAX_BYTES_MOBILE : ZIP_PART_MAX_BYTES_DESKTOP, now: this.#startedAt }
      );
      this.zipParts = parts;
      if (parts.length === 1) this.downloadZipPart(0);
      else this.notice = `Las fotos son muchas para un solo ZIP: se dividieron en ${parts.length} partes. Descarga cada una.`;
    } catch (error) {
      console.error(error);
      this.error = error instanceof ZipError ? error.message : 'No se pudo crear el ZIP. Descarga las fotos una por una.';
    } finally {
      this.zipping = false;
    }
  }

  downloadZipPart(index: number): void {
    const part = this.zipParts[index];
    if (!part) return;
    this.#deps.download(part.blob, part.name);
    const names = new Set(part.entryNames);
    this.#markDelivered(this.results.filter((photo) => names.has(photo.filename)).map((photo) => photo.id));
  }

  /** Abre el menú nativo de compartir con todas las fotos (solo si el navegador lo permite). */
  shareAll(): Promise<void> {
    return this.#share(this.results);
  }

  shareOne(id: number): Promise<void> {
    return this.#share(this.results.filter((photo) => photo.id === id));
  }

  async #share(photos: FinishedPhoto[]): Promise<void> {
    if (photos.length === 0) return;
    this.error = null;
    this.notice = null;
    // `toShareFiles` es síncrono: así se conserva el gesto del usuario que exige el navegador.
    const outcome = await this.#deps.share.share(toShareFiles(photos));
    switch (outcome.status) {
      case 'shared':
        this.#markDelivered(photos.map((photo) => photo.id));
        // El sistema no confirma dónde se guardó: nunca se afirma «guardado en Galería».
        this.notice =
          'Se abrió el menú de compartir. Si elegiste «Guardar imagen» o tu app de fotos, las fotos estarán allí; PhotoGuard no puede comprobarlo.';
        break;
      case 'cancelled':
        this.notice = 'Cerraste el menú de compartir sin elegir un destino.';
        break;
      case 'unsupported':
        this.error = 'Este navegador no permite compartir estas fotos. Usa la descarga o el ZIP.';
        break;
      case 'failed':
        this.error = outcome.message;
        break;
    }
  }

  dismissMessages(): void {
    this.error = null;
    this.notice = null;
  }
}

export const batch = new BatchState();
