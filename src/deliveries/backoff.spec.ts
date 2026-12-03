import { retryDelayMs } from './backoff.js';

describe('retryDelayMs', () => {
  const noJitter = () => 0.5;

  it('waits four times longer after each failed attempt', () => {
    const waits = [1, 2, 3, 4].map((n) =>
      retryDelayMs(n, 15_000, 1e9, noJitter),
    );
    expect(waits).toEqual([15_000, 60_000, 240_000, 960_000]);
  });

  it('never waits longer than the maximum, apart from jitter', () => {
    expect(retryDelayMs(20, 15_000, 3_600_000, noJitter)).toBe(3_600_000);
  });

  it('moves the wait by at most 20% either way', () => {
    expect(retryDelayMs(1, 1000, 1e9, () => 0)).toBe(800);
    expect(retryDelayMs(1, 1000, 1e9, () => 1)).toBe(1200);
  });
});
