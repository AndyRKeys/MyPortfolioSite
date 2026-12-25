// ── Number formatting shared by admin pages
// formatBytes(1.4e9) → "1.4 GB" — decimal units like df -H, one decimal place.
// Not a number → "—".
const UNITS = ['KB', 'MB', 'GB', 'TB', 'PB'];

export function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '—';
    if (bytes < 1000) return `${bytes} B`;
    let value = bytes;
    let unit = -1;
    // Step up while the value would round to 1000.0 in this unit
    do { value /= 1000; unit += 1; } while (value >= 999.95 && unit < UNITS.length - 1);
    return `${value.toFixed(1)} ${UNITS[unit]}`;
}
