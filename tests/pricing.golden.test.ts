import { describe, expect, it } from 'vitest';
import { formatPaise, parseNonNegativePaise, parsePaise } from '../src/platform/index.js';
import {
  DEFAULT_API_CALLS_V1_TIERS,
  maxUnitsWithinBudget,
  normalizeTiers,
  priceUnits,
} from '../src/pricing/index.js';

describe('Graduated pricing golden tests ("api-calls" v1)', () => {
  it.each([
    [0, 0n],
    [1_000, 0n],
    [1_001, 50n],
    [10_000, 450_000n],
    [21_666, 799_980n],
    [21_667, 800_010n],
    [28_333, 999_990n],
    [28_334, 1_000_020n],
  ])('prices %i units as %s paise', (units, expectedPaise) => {
    expect(priceUnits(DEFAULT_API_CALLS_V1_TIERS, units)).toBe(expectedPaise);
  });

  it('computes maxUnitsWithinBudget(1,000,000 paise) = 28,333 units', () => {
    const budget = 1_000_000n;
    const maxUnits = maxUnitsWithinBudget(DEFAULT_API_CALLS_V1_TIERS, budget);

    expect(maxUnits).toBe(28_333n);
    expect(priceUnits(DEFAULT_API_CALLS_V1_TIERS, maxUnits)).toBeLessThanOrEqual(budget);
    expect(priceUnits(DEFAULT_API_CALLS_V1_TIERS, maxUnits + 1n)).toBeGreaterThan(budget);
  });

  it('handles zero budget when tier 1 is free', () => {
    expect(maxUnitsWithinBudget(DEFAULT_API_CALLS_V1_TIERS, 0n)).toBe(1_000n);
  });

  it('handles budget matching an exact tier boundary', () => {
    expect(maxUnitsWithinBudget(DEFAULT_API_CALLS_V1_TIERS, 450_000n)).toBe(10_000n);
  });

  it('handles single-unit boundary inside paid tier', () => {
    expect(maxUnitsWithinBudget(DEFAULT_API_CALLS_V1_TIERS, 49n)).toBe(1_000n);
    expect(maxUnitsWithinBudget(DEFAULT_API_CALLS_V1_TIERS, 50n)).toBe(1_001n);
  });

  it('rejects unlimited free tier for maxUnitsWithinBudget', () => {
    expect(() =>
      maxUnitsWithinBudget([{ upToUnits: null, unitPricePaise: 0n }], 1_000n),
    ).toThrow(/unlimited tier/i);
  });

  it('rejects invalid tier definitions and inputs', () => {
    expect(() => normalizeTiers([])).toThrow();
    expect(() =>
      normalizeTiers([
        { upToUnits: 1_000n, unitPricePaise: 10n },
        { upToUnits: 500n, unitPricePaise: 5n },
      ]),
    ).toThrow(/ascending/i);
    expect(() =>
      normalizeTiers([
        { upToUnits: null, unitPricePaise: 10n },
        { upToUnits: 5_000n, unitPricePaise: 5n },
      ]),
    ).toThrow(/final tier/i);
    expect(() => priceUnits(DEFAULT_API_CALLS_V1_TIERS, -1)).toThrow();
    expect(() => priceUnits(DEFAULT_API_CALLS_V1_TIERS, 1.5)).toThrow();
  });

  it('parses and formats BigInt paise explicitly (handling pg string results)', () => {
    expect(parsePaise('999990')).toBe(999_990n);
    expect(parsePaise('9007199254740993')).toBe(9007199254740993n);
    expect(formatPaise(9007199254740993n)).toBe('9007199254740993');
    expect(() => parsePaise('10.50')).toThrow();
    expect(() => parseNonNegativePaise('-1')).toThrow();
  });
});
