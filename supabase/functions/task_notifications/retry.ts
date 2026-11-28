// Failed/unsubscribed deliveries back off for up to a day, within the existing
// seven-day retry window. Fresh notifications still get an immediate attempt.
export function retryDelayMs(attempts: number): number {
  return Math.min(86400, 60 * 2 ** Math.min(Math.max(0, attempts), 11)) * 1000;
}
