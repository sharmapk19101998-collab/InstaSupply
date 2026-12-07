export function formatInr(paise: number | null | undefined): string {
  const safe = typeof paise === 'number' && Number.isFinite(paise) ? paise : 0;
  const rupees = safe / 100;
  return Number.isInteger(rupees) ? `₹${rupees}` : `₹${rupees.toFixed(2)}`;
}

export function formatRemaining(deadlineIso: string | null | undefined, nowMs: number): string | null {
  if (!deadlineIso) return null;
  const target = new Date(deadlineIso).getTime();
  const diffSec = Math.floor((target - nowMs) / 1000);
  if (diffSec <= 0) return '00:00';
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function isPast(iso: string | null | undefined, nowMs: number): boolean {
  if (!iso) return false;
  return nowMs >= new Date(iso).getTime();
}

export function formatTimeShort(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function humanizeReason(reason: string | null | undefined): string {
  if (!reason) return '';
  return reason
    .replaceAll('_', ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}
