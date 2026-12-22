import { parseNonNegativePaise, type Paise } from '../platform/index.js';

/**
 * A single graduated pricing tier.
 * `upToUnits === null` denotes an unlimited final tier.
 */
export interface PricingTier {
  readonly upToUnits: bigint | number | null;
  readonly unitPricePaise: Paise;
}

export interface NormalizedPricingTier {
  readonly tierOrder: number;
  readonly upToUnits: bigint | null;
  readonly unitPricePaise: Paise;
}

function toNonNegativeBigInt(value: bigint | number, label: string): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n) {
      throw new Error(`${label} must be non-negative, got ${value.toString()}`);
    }
    return value;
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer, got ${value}`);
  }
  return BigInt(value);
}

/**
 * Validates and normalizes tiers into strictly ascending BigInt upper bounds so
 * graduated pricing is unambiguous and never touches floating-point arithmetic.
 */
export function normalizeTiers(tiers: readonly PricingTier[]): NormalizedPricingTier[] {
  if (tiers.length === 0) {
    throw new Error('Pricing plan must define at least one tier');
  }

  const normalized: NormalizedPricingTier[] = [];
  let previousUpper = 0n;
  let seenUnlimited = false;

  for (let i = 0; i < tiers.length; i += 1) {
    const tier = tiers[i]!;
    if (seenUnlimited) {
      throw new Error('Unlimited tier (upToUnits = null) must be the final tier');
    }

    const unitPricePaise = parseNonNegativePaise(tier.unitPricePaise);
    let upToUnits: bigint | null = null;

    if (tier.upToUnits === null) {
      seenUnlimited = true;
    } else {
      upToUnits = toNonNegativeBigInt(tier.upToUnits, `tier[${i}].upToUnits`);
      if (upToUnits < 1n) {
        throw new Error(`tier[${i}].upToUnits must be >= 1`);
      }
      if (upToUnits <= previousUpper) {
        throw new Error(
          `Tier upper bounds must be strictly ascending: tier[${i}].upToUnits (${upToUnits.toString()}) <= ${previousUpper.toString()}`,
        );
      }
      previousUpper = upToUnits;
    }

    normalized.push({
      tierOrder: i + 1,
      upToUnits,
      unitPricePaise,
    });
  }

  return normalized;
}

/**
 * Pure graduated pricing calculation (no database access, no floats).
 *
 * Each tier's unitPricePaise applies ONLY to the units falling inside that tier's range:
 *   tier 1: [1, upTo_1]
 *   tier 2: [upTo_1 + 1, upTo_2]
 *   ...
 *   final:  [upTo_{k-1} + 1, infinity) when upTo_k is null
 */
export function priceUnits(tiers: readonly PricingTier[], totalUnits: number | bigint): Paise {
  const normalized = normalizeTiers(tiers);
  const units = toNonNegativeBigInt(totalUnits, 'totalUnits');

  if (units === 0n) {
    return 0n;
  }

  let totalPaise: Paise = 0n;
  let previousUpper = 0n;

  for (const tier of normalized) {
    if (previousUpper >= units) {
      break;
    }

    const tierUpper =
      tier.upToUnits === null ? units : units < tier.upToUnits ? units : tier.upToUnits;
    const unitsInTier = tierUpper - previousUpper;

    if (unitsInTier > 0n) {
      totalPaise += unitsInTier * tier.unitPricePaise;
    }

    previousUpper = tierUpper;
  }

  if (previousUpper < units) {
    throw new Error(
      `totalUnits (${units.toString()}) exceeds highest defined tier (${previousUpper.toString()})`,
    );
  }

  return totalPaise;
}

/**
 * Returns the largest non-negative integer unit count whose graduated price is <= budgetPaise.
 * Uses exact BigInt floor division per tier (O(tiers), zero floating-point math).
 */
export function maxUnitsWithinBudget(
  tiers: readonly PricingTier[],
  budgetPaise: Paise,
): bigint {
  const normalized = normalizeTiers(tiers);
  let remainingBudget = parseNonNegativePaise(budgetPaise);
  let totalUnits = 0n;
  let previousUpper = 0n;

  for (const tier of normalized) {
    const capacity = tier.upToUnits === null ? null : tier.upToUnits - previousUpper;

    if (tier.unitPricePaise === 0n) {
      if (capacity === null) {
        throw new Error(
          'Cannot compute finite maxUnitsWithinBudget when an unlimited tier is priced at 0 paise',
        );
      }
      totalUnits += capacity;
      previousUpper = tier.upToUnits!;
      continue;
    }

    if (capacity === null) {
      const affordable = remainingBudget / tier.unitPricePaise;
      totalUnits += affordable;
      break;
    }

    const fullTierCost = capacity * tier.unitPricePaise;
    if (remainingBudget >= fullTierCost) {
      totalUnits += capacity;
      remainingBudget -= fullTierCost;
      previousUpper = tier.upToUnits!;
    } else {
      const affordable = remainingBudget / tier.unitPricePaise;
      totalUnits += affordable;
      break;
    }
  }

  return totalUnits;
}

/**
 * Reference definition for the seeded "api-calls" v1 plan.
 */
export const DEFAULT_API_CALLS_V1_TIERS: readonly NormalizedPricingTier[] = [
  { tierOrder: 1, upToUnits: 1_000n, unitPricePaise: 0n },
  { tierOrder: 2, upToUnits: 10_000n, unitPricePaise: 50n },
  { tierOrder: 3, upToUnits: null, unitPricePaise: 30n },
];
