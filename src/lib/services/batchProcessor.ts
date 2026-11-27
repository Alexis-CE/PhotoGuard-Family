import { exportPhoto, ImageImportError, loadPhoto, type PhotoSource } from '$lib/engines/image';
import { ensureFontsLoaded, FontLoadError } from '$lib/engines/fontLoader';
import type { ProtectionConfig } from '$lib/types/watermark';
import { buildBatchOutputName } from '$lib/utils/files';
import { BatchQueue } from './batchQueue';

/** Resultado de una foto del lote (solo en memoria: nunca se guarda en IndexedDB). */
export interface BatchResult {
  blob: Blob;
  /** Nombre único dentro del lote: `pg-AAMMDD-001.jpg`… */
  filename: string;
  width: number;
  height: number;
  downscaled: boolean;
}

export interface BatchEngineDeps {
  loadPhoto: (file: File, options: { preview: false }) => Promise<PhotoSource>;
  exportPhoto: (photo: PhotoSource, config: ProtectionConfig) => Promise<{ blob: Blob; width: number; height: number; downscaled: boolean }>;
  ensureFonts: (config: ProtectionConfig) => Promise<void>;
}

const realEngine: BatchEngineDeps = {
  loadPhoto: (file, options) => loadPhoto(file, options),
  exportPhoto,
  ensureFonts: (config) => ensureFontsLoaded(config)
};

export interface BatchQueueSetup {
  /** Pausa la cola al acumular tantos bytes de resultados en memoria. */
  maxResultBytes?: number;
  /** Fecha del lote (la misma para todos los nombres). */
  now?: Date;
  engine?: Partial<BatchEngineDeps>;
  yieldToUI?: () => Promise<void>;
}

function abortError(): DOMException {
  return new DOMException('Se canceló el procesamiento.', 'AbortError');
}

/** Mensaje comprensible para la familia: sin detalles técnicos. */
export function describeBatchError(error: unknown): string {
  if (error instanceof ImageImportError || error instanceof FontLoadError) return error.message;
  console.error(error);
  return 'No se pudo procesar esta foto. Prueba con otro archivo.';
}

/**
 * Cola de lote conectada al motor real: por cada foto decodifica SIN canvas de vista previa, exporta con
 * `exportPhoto` (re-codificación: EXIF eliminado) y libera la foto en un `finally`. Las tipografías se preparan
 * una sola vez antes de empezar y la configuración llega congelada desde `BatchQueue`.
 */
export function createBatchQueue(setup: BatchQueueSetup = {}): BatchQueue<File, BatchResult, ProtectionConfig> {
  const engine: BatchEngineDeps = { ...realEngine, ...setup.engine };
  const now = setup.now ?? new Date();
  return new BatchQueue<File, BatchResult, ProtectionConfig>({
    maxResultBytes: setup.maxResultBytes,
    yieldToUI: setup.yieldToUI,
    describeError: describeBatchError,
    sizeOf: (result) => result.blob.size,
    prepare: (config) => engine.ensureFonts(config),
    process: async (file, { signal, config, index }) => {
      if (signal.aborted) throw abortError();
      const photo = await engine.loadPhoto(file, { preview: false });
      try {
        if (signal.aborted) throw abortError();
        const out = await engine.exportPhoto(photo, structuredClone(config) as ProtectionConfig);
        if (signal.aborted) throw abortError();
        return {
          blob: out.blob,
          filename: buildBatchOutputName(index + 1, config.export.format, now),
          width: out.width,
          height: out.height,
          downscaled: out.downscaled
        };
      } finally {
        photo.dispose();
      }
    }
  });
}