/**
 * The app's one style for how long something took or has been running:
 * "45s", "12m 5s", and from one hour hours and minutes without seconds,
 * "17h 23m". Rounds to whole seconds before splitting, so no unit reads 60.
 */
export function formatElapsed(seconds: number): string {
  const total = Math.round(seconds);
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${total % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * The same from milliseconds, with tenths of a second below a minute: "0.3s",
 * "46.2s", "13m 2s". A value whose tenths round up to 60.0 is a whole minute.
 */
export function formatElapsedTenths(ms: number): string {
  const seconds = (ms / 1_000).toFixed(1);
  return Number(seconds) < 60 ? `${seconds}s` : formatElapsed(ms / 1_000);
}
