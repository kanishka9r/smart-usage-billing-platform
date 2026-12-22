/**
 * Injected time source for all business logic.
 *
 * WHY: Billing tests must jump across UTC month boundaries, and future expiry,
 * grace-period, and retry logic must be deterministic and fast without relying
 * on wall-clock sleeps, Date.now(), or PostgreSQL now().
 */
export interface Clock {
  now(): Date;
}

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
}

export class SimulatedClock implements Clock {
  private currentMs: number;

  constructor(initialInstant: Date | string) {
    const date = typeof initialInstant === 'string' ? new Date(initialInstant) : initialInstant;
    if (Number.isNaN(date.getTime())) {
      throw new Error(`Invalid initial clock instant: ${String(initialInstant)}`);
    }
    this.currentMs = date.getTime();
  }

  now(): Date {
    // Return a fresh Date copy so callers cannot mutate the clock's internal state.
    return new Date(this.currentMs);
  }

  set(instant: Date | string): void {
    const date = typeof instant === 'string' ? new Date(instant) : instant;
    if (Number.isNaN(date.getTime())) {
      throw new Error(`Invalid clock instant: ${String(instant)}`);
    }
    this.currentMs = date.getTime();
  }

  advanceMs(ms: number): void {
    if (!Number.isFinite(ms)) {
      throw new Error(`Clock advance must be a finite number of milliseconds, got ${ms}`);
    }
    this.currentMs += ms;
  }

  advanceSeconds(seconds: number): void {
    this.advanceMs(seconds * 1_000);
  }

  advanceMinutes(minutes: number): void {
    this.advanceMs(minutes * 60_000);
  }

  advanceHours(hours: number): void {
    this.advanceMs(hours * 3_600_000);
  }

  advanceDays(days: number): void {
    this.advanceMs(days * 86_400_000);
  }
}
