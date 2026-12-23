/**
 * Monetary amounts are integer paise stored as BigInt in TypeScript and BIGINT in Postgres.
 *
 * WHY: Binary floating-point (JS number) cannot represent decimal currency accurately and
 * loses integer precision above 2^53 - 1. Keeping money strictly as BigInt paise avoids
 * drift across high-volume usage aggregation.
 *
 * ROUNDING RULE (no fractional values exist in Level 0):
 * When fractional paise are introduced by percentage discounts, taxes, or proration in
 * later levels, round ONCE per invoice line using half-up rounding (0.5 -> 1), never per
 * individual usage event.
 */
export type Paise = bigint;

export const MAX_SAFE_PAISE: Paise = BigInt(Number.MAX_SAFE_INTEGER);
export const MIN_SAFE_PAISE: Paise = BigInt(Number.MIN_SAFE_INTEGER);

const INTEGER_STRING_PATTERN = /^-?\d+$/;

export class UnsafeMoneyError extends Error {
  constructor(value: Paise) {
    super(
      `Money value ${value.toString()} exceeds JavaScript safe integer range ([-${MAX_SAFE_PAISE.toString()}, ${MAX_SAFE_PAISE.toString()}]) and cannot be serialized as a JSON integer without rounding`,
    );
    this.name = 'UnsafeMoneyError';
  }
}

/**
 * Explicitly parses a PostgreSQL BIGINT value (returned as a string by `pg`) or bigint
 * into a BigInt paise amount. Rejects floats, whitespace-padded junk, and non-integers.
 */
export function parsePaise(value: string | bigint | number): Paise {
  if (typeof value === 'bigint') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new Error(`Money value must be a safe integer number of paise, got ${value}`);
    }
    return BigInt(value);
  }
  if (!INTEGER_STRING_PATTERN.test(value)) {
    throw new Error(`Money value must be an integer paise string, got "${value}"`);
  }
  return BigInt(value);
}

export function parseNonNegativePaise(value: string | bigint | number): Paise {
  const amount = parsePaise(value);
  if (amount < 0n) {
    throw new Error(`Money value must be non-negative paise, got ${amount.toString()}`);
  }
  return amount;
}

/**
 * Converts BigInt paise to a JSON integer number ONLY if it fits within
 * [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]; otherwise throws so
 * callers return an explicit error instead of silently rounding.
 */
export function toSafePaiseNumber(value: Paise): number {
  if (value > MAX_SAFE_PAISE || value < MIN_SAFE_PAISE) {
    throw new UnsafeMoneyError(value);
  }
  return Number(value);
}

export function formatPaise(value: Paise): string {
  return value.toString();
}
