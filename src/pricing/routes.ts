import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  createOperatorAuthHook,
  formatPaise,
  parseNonNegativePaise,
  type Clock,
} from '../platform/index.js';
import { priceUnits, type PricingTier } from './pricing.js';
import {
  CustomerNotFoundError,
  DuplicatePlanAssignmentError,
  PlanNotFoundError,
  type PricingRepository,
} from './repository.js';

const nonNegativeIntegerInputSchema = z
  .union([
    z.number().int().nonnegative(),
    z.string().regex(/^\d+$/, 'Must be a non-negative integer string'),
  ])
  .transform((value) => parseNonNegativePaise(value));

const positiveUnitsInputSchema = z
  .union([
    z.number().int().positive(),
    z.string().regex(/^[1-9]\d*$/, 'Must be a positive integer string'),
  ])
  .transform((value) => BigInt(value));

const tierSchema = z.object({
  upToUnits: positiveUnitsInputSchema.nullable(),
  unitPricePaise: nonNegativeIntegerInputSchema,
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
  units: z.string().regex(/^\d+$/, 'units must be a non-negative integer').transform((value) => BigInt(value)),
});

export interface PricingRoutesDeps {
  readonly pricing: PricingRepository;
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
            unitPricePaise: formatPaise(tier.unitPricePaise),
          })),
        });
      } catch (error) {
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
        if (error instanceof PlanNotFoundError || error instanceof CustomerNotFoundError) {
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

      return reply.code(200).send({
        customerId: activePlan.customerId,
        planId: activePlan.plan.id,
        planKey: activePlan.plan.planKey,
        planVersion: activePlan.plan.version,
        effectiveFrom: activePlan.effectiveFrom.toISOString(),
        units: parsed.data.units.toString(),
        pricePaise: formatPaise(pricePaise),
        asOf: asOf.toISOString(),
      });
    },
  );
}
