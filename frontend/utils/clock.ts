/** Request clock for server renders. Kept outside components so the cutoff stays per request. */
export function isoHoursAgo(hours: number): string {
  return new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
}
