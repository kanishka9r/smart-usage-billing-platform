import { randomUUID } from 'node:crypto';
import {
  parseNonNegativePaise,
  type Clock,
  type DbPool,
  type Paise,
} from '../platform/index.js';
import { normalizeTiers, type NormalizedPricingTier, type PricingTier } from './pricing.js';

export interface PlanWithTiers {
  readonly id: string;
  readonly planKey: string;
  readonly version: number;
  readonly createdAt: Date;
  readonly tiers: readonly NormalizedPricingTier[];
}

export interface AssignPlanInput {
  readonly customerId: string;
  readonly planId?: string;
  readonly planKey?: string;
  readonly version?: number;
  readonly effectiveFrom: Date;
}

export interface CustomerPlanAssignment {
  readonly customerId: string;
  readonly planId: string;
  readonly planKey: string;
  readonly planVersion: number;
  readonly effectiveFrom: Date;
  readonly createdAt: Date;
}

export interface ActiveCustomerPlan {
  readonly customerId: string;
  readonly plan: PlanWithTiers;
  readonly effectiveFrom: Date;
}

export class PlanNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlanNotFoundError';
  }
}

export class CustomerNotFoundError extends Error {
  constructor(customerId: string) {
    super(`Customer not found: ${customerId}`);
    this.name = 'CustomerNotFoundError';
  }
}

export class DuplicatePlanAssignmentError extends Error {
  constructor(customerId: string, effectiveFrom: Date) {
    super(
      `Customer ${customerId} already has a plan assignment effective at ${effectiveFrom.toISOString()}`,
    );
    this.name = 'DuplicatePlanAssignmentError';
  }
}

export interface PricingRepository {
  createPlanVersion(planKey: string, tiers: readonly PricingTier[]): Promise<PlanWithTiers>;
  assignPlanToCustomer(input: AssignPlanInput): Promise<CustomerPlanAssignment>;
  getActiveCustomerPlan(customerId: string, at: Date): Promise<ActiveCustomerPlan | null>;
}

interface PlanTierRow {
  tier_order: number;
  up_to_units: string | null;
  unit_price_paise: string;
}

function parseTierRow(row: PlanTierRow): NormalizedPricingTier {
  return {
    tierOrder: row.tier_order,
    // `pg` returns BIGINT columns as strings to avoid silent JS precision loss.
    upToUnits: row.up_to_units === null ? null : BigInt(row.up_to_units),
    unitPricePaise: parseNonNegativePaise(row.unit_price_paise) as Paise,
  };
}

function isPgError(error: unknown): error is { code: string; constraint?: string } {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string';
}

export class PgPricingRepository implements PricingRepository {
  constructor(
    private readonly pool: DbPool,
    private readonly clock: Clock,
  ) {}

  async createPlanVersion(planKey: string, tiers: readonly PricingTier[]): Promise<PlanWithTiers> {
    const normalizedTiers = normalizeTiers(tiers);
    const client = await this.pool.connect();
    const planId = randomUUID();
    const now = this.clock.now();

    try {
      await client.query('BEGIN');

      // Serialize concurrent version creation for the same plan_key so two writers
      // cannot collide on version + 1.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [planKey]);

      const versionResult = await client.query<{ next_version: number }>(
        `SELECT COALESCE(MAX(version), 0) + 1 AS next_version
         FROM pricing.plans
         WHERE plan_key = $1`,
        [planKey],
      );
      const version = versionResult.rows[0]?.next_version ?? 1;

      await client.query(
        `INSERT INTO pricing.plans (id, plan_key, version, created_at)
         VALUES ($1, $2, $3, $4)`,
        [planId, planKey, version, now],
      );

      for (const tier of normalizedTiers) {
        await client.query(
          `INSERT INTO pricing.plan_tiers (plan_id, tier_order, up_to_units, unit_price_paise)
           VALUES ($1, $2, $3, $4)`,
          [
            planId,
            tier.tierOrder,
            tier.upToUnits === null ? null : tier.upToUnits.toString(),
            tier.unitPricePaise.toString(),
          ],
        );
      }

      await client.query('COMMIT');

      return {
        id: planId,
        planKey,
        version,
        createdAt: now,
        tiers: normalizedTiers,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async assignPlanToCustomer(input: AssignPlanInput): Promise<CustomerPlanAssignment> {
    const client = await this.pool.connect();
    const now = this.clock.now();

    try {
      await client.query('BEGIN');

      const planResult =
        input.planId !== undefined
          ? await client.query<{ id: string; plan_key: string; version: number }>(
              `SELECT id, plan_key, version
               FROM pricing.plans
               WHERE id = $1`,
              [input.planId],
            )
          : await client.query<{ id: string; plan_key: string; version: number }>(
              `SELECT id, plan_key, version
               FROM pricing.plans
               WHERE plan_key = $1 AND version = $2`,
              [input.planKey, input.version],
            );

      const plan = planResult.rows[0];
      if (!plan) {
        throw new PlanNotFoundError('Requested plan version does not exist');
      }

      await client.query(
        `INSERT INTO pricing.customer_plans (customer_id, plan_id, effective_from, created_at)
         VALUES ($1, $2, $3, $4)`,
        [input.customerId, plan.id, input.effectiveFrom, now],
      );

      await client.query('COMMIT');

      return {
        customerId: input.customerId,
        planId: plan.id,
        planKey: plan.plan_key,
        planVersion: plan.version,
        effectiveFrom: input.effectiveFrom,
        createdAt: now,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      if (isPgError(error)) {
        if (error.code === '23503') {
          throw new CustomerNotFoundError(input.customerId);
        }
        if (error.code === '23505') {
          throw new DuplicatePlanAssignmentError(input.customerId, input.effectiveFrom);
        }
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async getActiveCustomerPlan(customerId: string, at: Date): Promise<ActiveCustomerPlan | null> {
    const assignmentResult = await this.pool.query<{
      customer_id: string;
      plan_id: string;
      plan_key: string;
      version: number;
      plan_created_at: Date;
      effective_from: Date;
    }>(
      `SELECT
         cp.customer_id,
         p.id AS plan_id,
         p.plan_key,
         p.version,
         p.created_at AS plan_created_at,
         cp.effective_from
       FROM pricing.customer_plans cp
       JOIN pricing.plans p ON p.id = cp.plan_id
       WHERE cp.customer_id = $1
         AND cp.effective_from <= $2
       ORDER BY cp.effective_from DESC, cp.created_at DESC
       LIMIT 1`,
      [customerId, at],
    );

    const assignment = assignmentResult.rows[0];
    if (!assignment) {
      return null;
    }

    const tiersResult = await this.pool.query<PlanTierRow>(
      `SELECT tier_order, up_to_units, unit_price_paise
       FROM pricing.plan_tiers
       WHERE plan_id = $1
       ORDER BY tier_order ASC`,
      [assignment.plan_id],
    );

    return {
      customerId: assignment.customer_id,
      effectiveFrom: assignment.effective_from,
      plan: {
        id: assignment.plan_id,
        planKey: assignment.plan_key,
        version: assignment.version,
        createdAt: assignment.plan_created_at,
        tiers: tiersResult.rows.map(parseTierRow),
      },
    };
  }
}
