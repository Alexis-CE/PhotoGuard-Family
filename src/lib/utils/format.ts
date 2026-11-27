const decimal = new Intl.NumberFormat('es-MX', { maximumFractionDigits: 1, minimumFractionDigits: 0 });

/** «950 B», «12,3 KB», «38,4 MB», «1,2 GB» (base 1000, como los sistemas operativos móviles). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1000) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes;
  let unit = -1;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${decimal.format(value)} ${units[unit]}`;
}