export function fmtTime(sec: number, decimals = 1): string {
  if (!Number.isFinite(sec)) return '--:--';
  const neg = sec < 0;
  sec = Math.abs(sec);
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  const ss = s.toFixed(decimals).padStart(decimals ? 3 + decimals : 2, '0');
  return `${neg ? '-' : ''}${m}:${ss}`;
}

export function parseTime(str: string): number | null {
  const t = str.trim().replace(',', '.');
  if (!t) return null;
  const parts = t.split(':');
  let v = 0;
  for (const p of parts) {
    const n = Number(p);
    if (!Number.isFinite(n)) return null;
    v = v * 60 + n;
  }
  return v;
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} kB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}
