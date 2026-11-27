<script lang="ts">
  import { IMPORT_INPUTS } from '$lib/utils/files';

  let { onpick }: { onpick: (files: File[]) => void } = $props();

  let gallery = $state<HTMLInputElement | null>(null);
  let files = $state<HTMLInputElement | null>(null);

  /** Abre el selector múltiple: galería de fotos (solo MIME, como en Proteger) o administrador de archivos. */
  export function open(source: 'gallery' | 'files'): void {
    (source === 'gallery' ? gallery : files)?.click();
  }

  function handleChange(event: Event): void {
    const input = event.currentTarget as HTMLInputElement;
    const picked = Array.from(input.files ?? []);
    if (picked.length > 0) onpick(picked);
    // Permite elegir de nuevo las mismas fotos.
    input.value = '';
  }
</script>

<input bind:this={gallery} type="file" accept={IMPORT_INPUTS.gallery.accept} multiple hidden onchange={handleChange} />
<input bind:this={files} type="file" accept={IMPORT_INPUTS.files.accept} multiple hidden onchange={handleChange} />
