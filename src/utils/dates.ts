// Local calendar date as YYYY-MM-DD. Never use toISOString() for this: it
// returns the UTC date, which is the previous day until 07:00 in UTC+7.
export function localDateStr(d: Date = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
