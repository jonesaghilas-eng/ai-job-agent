/** Per-profile schedule evaluation in the product's accounting timezone. */
export function inProfileQuietHours(window: string, now: Date): boolean {
  const match = window.match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
  if (!match) return false;
  const start = Number(match[1]) % 24;
  const end = Number(match[2]) % 24;
  const hour = Number(new Intl.DateTimeFormat('sv-SE', {
    hour: '2-digit',
    hour12: false,
    timeZone: 'Europe/Stockholm',
  }).format(now));
  return start <= end ? hour >= start && hour < end : hour >= start || hour < end;
}
