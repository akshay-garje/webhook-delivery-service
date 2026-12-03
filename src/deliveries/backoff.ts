// base * 4^(attempt - 1), capped at maxMs, then +/-20% jitter
export function retryDelayMs(
  attempt: number,
  baseMs: number,
  maxMs: number,
  random: () => number = Math.random,
): number {
  const exponential = Math.min(maxMs, baseMs * 4 ** (attempt - 1));
  return Math.round(exponential * (0.8 + 0.4 * random()));
}
