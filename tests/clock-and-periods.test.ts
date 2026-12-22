import { describe, expect, it } from 'vitest';
import { isInPeriod, periodOf, SimulatedClock } from '../src/platform/index.js';

describe('Clock and billing period boundaries [start, end)', () => {
  it('assigns 23:59:59.999Z on the last day of the month to the old month', () => {
    const instant = new Date('2026-01-31T23:59:59.999Z');
    const period = periodOf(instant);

    expect(period.start.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(period.end.toISOString()).toBe('2026-02-01T00:00:00.000Z');
    expect(isInPeriod(instant, period)).toBe(true);
    expect(isInPeriod(period.end, period)).toBe(false);
  });

  it('assigns 00:00:00.000Z on the 1st of the month to the new month', () => {
    const instant = new Date('2026-02-01T00:00:00.000Z');
    const period = periodOf(instant);

    expect(period.start.toISOString()).toBe('2026-02-01T00:00:00.000Z');
    expect(period.end.toISOString()).toBe('2026-03-01T00:00:00.000Z');
    expect(isInPeriod(instant, period)).toBe(true);
  });

  it('handles UTC year rollover cleanly', () => {
    const decEnd = new Date('2026-12-31T23:59:59.999Z');
    const janStart = new Date('2027-01-01T00:00:00.000Z');

    const decPeriod = periodOf(decEnd);
    expect(decPeriod.start.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(decPeriod.end.toISOString()).toBe('2027-01-01T00:00:00.000Z');

    const janPeriod = periodOf(janStart);
    expect(janPeriod.start.toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(janPeriod.end.toISOString()).toBe('2027-02-01T00:00:00.000Z');
  });

  it('handles leap-year February boundaries', () => {
    const feb29 = new Date('2024-02-29T23:59:59.999Z');
    const mar1 = new Date('2024-03-01T00:00:00.000Z');

    expect(periodOf(feb29).start.toISOString()).toBe('2024-02-01T00:00:00.000Z');
    expect(periodOf(feb29).end.toISOString()).toBe('2024-03-01T00:00:00.000Z');
    expect(periodOf(mar1).start.toISOString()).toBe('2024-03-01T00:00:00.000Z');
  });

  it('advancing SimulatedClock past midnight UTC of the 1st changes periodOf()', () => {
    const clock = new SimulatedClock('2026-03-31T23:59:59.999Z');

    const before = periodOf(clock.now());
    expect(before.start.toISOString()).toBe('2026-03-01T00:00:00.000Z');
    expect(before.end.toISOString()).toBe('2026-04-01T00:00:00.000Z');

    clock.advanceMs(1);

    const after = periodOf(clock.now());
    expect(after.start.toISOString()).toBe('2026-04-01T00:00:00.000Z');
    expect(after.end.toISOString()).toBe('2026-05-01T00:00:00.000Z');
  });

  it('returns defensive Date copies from SimulatedClock.now()', () => {
    const clock = new SimulatedClock('2026-05-10T12:00:00.000Z');
    const leaked = clock.now();
    leaked.setUTCFullYear(1999);

    expect(clock.now().toISOString()).toBe('2026-05-10T12:00:00.000Z');
  });
});
