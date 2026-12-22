/**
 * Half-open UTC calendar month interval [start, end), where end is EXCLUSIVE.
 *
 * Half-open bounds prevent gaps and double-counting at midnight UTC:
 * every instant belongs to exactly one billing period.
 */
export interface BillingPeriod {
  readonly start: Date;
  readonly end: Date;
}

export function periodOf(instant: Date): BillingPeriod {
  if (Number.isNaN(instant.getTime())) {
    throw new Error('Cannot compute billing period for an invalid Date');
  }

  const year = instant.getUTCFullYear();
  const month = instant.getUTCMonth();

  const start = new Date(Date.UTC(year, month, 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(year, month + 1, 1, 0, 0, 0, 0));

  return { start, end };
}

export function isInPeriod(instant: Date, period: BillingPeriod): boolean {
  const ts = instant.getTime();
  return ts >= period.start.getTime() && ts < period.end.getTime();
}
