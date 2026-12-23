import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  createOperatorAuthHook,
  parseNonNegativePaise,
  toSafePaiseNumber,
  UnsafeMoneyError,
  type Clock,
} from '../platform/index.js';
import { priceUnits, type PricingTier } from './pricing.js';
import {
  CustomerNotFoundError,
  DuplicatePlanAssignmentError,
  PlanNotFoundError,
  type PricingService,
} from './repository.js';

const MAX_PG_BIGINT = 9_223_372_036_854_775_807n;

// Parse units and money strictly from strings straight to BigInt so IEEE-754
// Number precision limits never silently corrupt large values before validation.
const nonNegativeBigIntStringSchema = z
  .string()
  .regex(/^\d+$/, 'Must be a non-negative integer string')
  .transform((value) => parseNonNegativePaise(value))
  .refine((value) => value <= MAX_PG_BIGINT, {
    message: `Must be <= ${MAX_PG_BIGINT.toString()}`,
  });

const positiveUnitsStringSchema = z
  .string()
  .regex(/^[1-9]\d*$/, 'Must be a positive integer string')
  .transform((value) => BigInt(value))
  .refine((value) => value <= MAX_PG_BIGINT, {
    message: `Must be <= ${MAX_PG_BIGINT.toString()}`,
  });

const nonNegativeUnitsQuerySchema = z
  .string()
  .regex(/^\d+$/, 'units must be a non-negative integer string')
  .transform((value) => BigInt(value));

const tierSchema = z.object({
  upToUnits: positiveUnitsStringSchema.nullable(),
  unitPricePaise: nonNegativeBigIntStringSchema,
});

const createPlanBodySchema = z.object({
  planKey: z.string().trim().min(1).max(100),
  tiers: z.array(tierSchema).min(1),
});

const assignPlanParamsSchema = z.object({
  id: z.string().uuid(),
});

const assignPlanBodySchema = z.union([
  z.object({
    planId: z.string().uuid(),
    effectiveFrom: z.string().datetime({ offset: true }).transform((value) => new Date(value)),
  }),
  z.object({
    planKey: z.string().trim().min(1).max(100),
    version: z.number().int().min(1),
    effectiveFrom: z.string().datetime({ offset: true }).transform((value) => new Date(value)),
  }),
]);

const quoteQuerySchema = z.object({
  customerId: z.string().uuid(),
  units: nonNegativeUnitsQuerySchema,
});

export interface PricingRoutesDeps {
  readonly pricing: Pick<
    PricingService,
    'createPlanVersion' | 'assignPlanToCustomer' | 'getActiveCustomerPlan'
  >;
  readonly operatorApiKey: string;
  readonly clock: Clock;
}

export async function registerPricingRoutes(
  app: FastifyInstance,
  deps: PricingRoutesDeps,
): Promise<void> {
  const requireOperator = createOperatorAuthHook(deps.operatorApiKey);

  app.post(
    '/v1/plans',
    { preHandler: requireOperator },
    async (request, reply) => {
      const parsed = createPlanBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Invalid request body',
          details: parsed.error.flatten(),
        });
      }

      // Ensure every money field can be safely returned as a JSON integer BEFORE writing.
      try {
        for (const tier of parsed.data.tiers) {
          toSafePaiseNumber(tier.unitPricePaise);
        }
      } catch (error) {
        if (error instanceof UnsafeMoneyError) {
          return reply.code(422).send({ error: error.message });
        }
        throw error;
      }

      const tiers: PricingTier[] = parsed.data.tiers.map((tier) => ({
        upToUnits: tier.upToUnits,
        unitPricePaise: tier.unitPricePaise,
      }));

      try {
        const plan = await deps.pricing.createPlanVersion(parsed.data.planKey, tiers);
        return reply.code(201).send({
          id: plan.id,
          planKey: plan.planKey,
          version: plan.version,
          createdAt: plan.createdAt.toISOString(),
          tiers: plan.tiers.map((tier) => ({
            tierOrder: tier.tierOrder,
            upToUnits: tier.upToUnits === null ? null : tier.upToUnits.toString(),
            unitPricePaise: toSafePaiseNumber(tier.unitPricePaise),
          })),
        });
      } catch (error) {
        if (error instanceof UnsafeMoneyError) {
          return reply.code(422).send({ error: error.message });
        }
        return reply.code(400).send({
          error: error instanceof Error ? error.message : 'Invalid pricing tiers',
        });
      }
    },
  );

  app.post(
    '/v1/customers/:id/plan',
    { preHandler: requireOperator },
    async (request, reply) => {
      const paramsParsed = assignPlanParamsSchema.safeParse(request.params);
      if (!paramsParsed.success) {
        return reply.code(400).send({
          error: 'Invalid customer ID',
          details: paramsParsed.error.flatten(),
        });
      }

      const bodyParsed = assignPlanBodySchema.safeParse(request.body);
      if (!bodyParsed.success) {
        return reply.code(400).send({
          error: 'Invalid request body',
          details: bodyParsed.error.flatten(),
        });
      }

      try {
        const assignment = await deps.pricing.assignPlanToCustomer({
          customerId: paramsParsed.data.id,
          effectiveFrom: bodyParsed.data.effectiveFrom,
          ...('planId' in bodyParsed.data
            ? { planId: bodyParsed.data.planId }
            : { planKey: bodyParsed.data.planKey, version: bodyParsed.data.version }),
        });

        return reply.code(201).send({
          customerId: assignment.customerId,
          planId: assignment.planId,
          planKey: assignment.planKey,
          planVersion: assignment.planVersion,
          effectiveFrom: assignment.effectiveFrom.toISOString(),
          createdAt: assignment.createdAt.toISOString(),
        });
      } catch (error) {
        if (error instanceof CustomerNotFoundError || error instanceof PlanNotFoundError) {
          return reply.code(404).send({ error: error.message });
        }
        if (error instanceof DuplicatePlanAssignmentError) {
          return reply.code(409).send({ error: error.message });
        }
        throw error;
      }
    },
  );

  app.get(
    '/v1/pricing/quote',
    { preHandler: requireOperator },
    async (request, reply) => {
      const parsed = quoteQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Invalid query parameters',
          details: parsed.error.flatten(),
        });
      }

      const asOf = deps.clock.now();
      const activePlan = await deps.pricing.getActiveCustomerPlan(parsed.data.customerId, asOf);
      if (!activePlan) {
        return reply.code(404).send({
          error: `No active plan found for customer ${parsed.data.customerId} at ${asOf.toISOString()}`,
        });
      }

      let pricePaise: bigint;
      try {
        pricePaise = priceUnits(activePlan.plan.tiers, parsed.data.units);
      } catch (error) {
        return reply.code(400).send({
          error: error instanceof Error ? error.message : 'Unable to quote requested units',
        });
      }

      let safePricePaise: number;
      try {
        safePricePaise = toSafePaiseNumber(pricePaise);
      } catch (error) {
        if (error instanceof UnsafeMoneyError) {
          return reply.code(422).send({ error: error.message });
        }
        throw error;
      }

      return reply.code(200).send({
        customerId: activePlan.customerId,
        planId: activePlan.plan.id,
        planKey: activePlan.plan.planKey,
        planVersion: activePlan.plan.version,
        effectiveFrom: activePlan.effectiveFrom.toISOString(),
        units: parsed.data.units.toString(),
        pricePaise: safePricePaise,
        asOf: asOf.toISOString(),
      });
    },
  );
}
