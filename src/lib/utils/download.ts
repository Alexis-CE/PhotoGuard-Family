/** Descarga un Blob con el nombre indicado (mismo mecanismo que usa la exportación individual de Proteger). */
export function download(blob: Blob, filename: string): void {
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