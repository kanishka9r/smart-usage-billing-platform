/**
 * Fast HTTP / domain tests backed by in-memory repositories.
 *
 * NOTE: These tests run without PostgreSQL and DO NOT prove database-level invariants.
 * Only tests/db.integration.test.ts (real PostgreSQL 16) proves:
 *   - Plain SQL migrations apply cleanly on an empty DB and are idempotent
 *   - Advisory-locked concurrent plan version creation (20 parallel calls -> 1..20)
 *   - DB immutability triggers blocking UPDATE, DELETE, and TRUNCATE on pricing tables
 *   - FK constraint-name distinction (customer_plans_customer_id_fkey vs customer_plans_plan_id_fkey)
 *   - PostgreSQL BIGINT (> 2^53) string round-tripping into TypeScript BigInt
 */
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { generateCustomerApiKey, hashApiKey } from '../src/platform/auth.js';
import type { CreatedCustomerResult, CustomerRepository } from '../src/platform/customers.js';
import { SimulatedClock } from '../src/platform/index.js';
import {
  CustomerNotFoundError,
  DuplicatePlanAssignmentError,
  PlanNotFoundError,
  type ActiveCustomerPlan,
  type AssignPlanInput,
  type CustomerPlanAssignment,
  type PlanWithTiers,
  type PricingTier,
} from '../src/pricing/index.js';
import { DEFAULT_API_CALLS_V1_TIERS, normalizeTiers } from '../src/pricing/pricing.js';
import type { PricingRepository } from '../src/pricing/repository.js';
import { buildServer } from '../src/server.js';

const OPERATOR_KEY = 'test-operator-secret-key';

class InMemoryCustomerRepository implements CustomerRepository {
  readonly storedKeyHashes = new Map<string, { customerId: string; keyPrefix: string }>();
  readonly customerIds = new Set<string>();

  constructor(private readonly clock: SimulatedClock) {}

  async createCustomer(name: string): Promise<CreatedCustomerResult> {
    const id = randomUUID();
    const generated = generateCustomerApiKey();
    const createdAt = this.clock.now();

    this.customerIds.add(id);
    this.storedKeyHashes.set(generated.keyHash, {
      customerId: id,
      keyPrefix: generated.keyPrefix,
    });

    return {
      customer: { id, name, createdAt },
      apiKeyPrefix: generated.keyPrefix,
      apiKey: generated.plaintextKey,
    };
  }
}

class InMemoryPricingRepository implements PricingRepository {
  private readonly plans = new Map<string, PlanWithTiers>();
  private readonly assignments: CustomerPlanAssignment[] = [];

  constructor(
    private readonly clock: SimulatedClock,
    private readonly customers: InMemoryCustomerRepository,
  ) {
    // Mirror the seeded "api-calls" v1 migration.
    const seedId = '00000000-0000-4000-8000-000000000001';
    this.plans.set(seedId, {
      id: seedId,
      planKey: 'api-calls',
      version: 1,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      tiers: DEFAULT_API_CALLS_V1_TIERS,
    });
  }

  async createPlanVersion(planKey: string, tiers: readonly PricingTier[]): Promise<PlanWithTiers> {
    const normalized = normalizeTiers(tiers);
    let maxVersion = 0;
    for (const plan of this.plans.values()) {
      if (plan.planKey === planKey && plan.version > maxVersion) {
        maxVersion = plan.version;
      }
    }

    const plan: PlanWithTiers = {
      id: randomUUID(),
      planKey,
      version: maxVersion + 1,
      createdAt: this.clock.now(),
      tiers: normalized,
    };
    this.plans.set(plan.id, plan);
    return plan;
  }

  async assignPlanToCustomer(input: AssignPlanInput): Promise<CustomerPlanAssignment> {
    if (!this.customers.customerIds.has(input.customerId)) {
      throw new CustomerNotFoundError();
    }

    const plan =
      input.planId !== undefined
        ? this.plans.get(input.planId)
        : [...this.plans.values()].find(
            (p) => p.planKey === input.planKey && p.version === input.version,
          );

    if (!plan) {
      throw new PlanNotFoundError();
    }

    const duplicate = this.assignments.find(
      (a) =>
        a.customerId === input.customerId &&
        a.effectiveFrom.getTime() === input.effectiveFrom.getTime(),
    );
    if (duplicate) {
      throw new DuplicatePlanAssignmentError(input.customerId, input.effectiveFrom);
    }

    const assignment: CustomerPlanAssignment = {
      customerId: input.customerId,
      planId: plan.id,
      planKey: plan.planKey,
      planVersion: plan.version,
      effectiveFrom: input.effectiveFrom,
      createdAt: this.clock.now(),
    };
    this.assignments.push(assignment);
    return assignment;
  }

  async getActiveCustomerPlan(customerId: string, at: Date): Promise<ActiveCustomerPlan | null> {
    const eligible = this.assignments
      .filter((a) => a.customerId === customerId && a.effectiveFrom.getTime() <= at.getTime())
      .sort((a, b) => {
        const effDiff = b.effectiveFrom.getTime() - a.effectiveFrom.getTime();
        if (effDiff !== 0) return effDiff;
        return b.createdAt.getTime() - a.createdAt.getTime();
      });

    const latest = eligible[0];
    if (!latest) return null;

    const plan = this.plans.get(latest.planId);
    if (!plan) return null;

    return {
      customerId: latest.customerId,
      effectiveFrom: latest.effectiveFrom,
      plan,
    };
  }
}

describe('HTTP API and immutable plan versioning (in-memory)', () => {
  let app: Awaited<ReturnType<typeof buildServer>> | undefined;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = undefined;
    }
  });

  async function setup() {
    const clock = new SimulatedClock('2026-01-15T10:00:00.000Z');
    const customers = new InMemoryCustomerRepository(clock);
    const pricing = new InMemoryPricingRepository(clock, customers);
    app = await buildServer({
      clock,
      operatorApiKey: OPERATOR_KEY,
      platform: {
        createCustomer: (name) => customers.createCustomer(name),
        checkHealth: async () => true,
      },
      pricing,
    });
    return { app, clock, customers, pricing };
  }

  it('serves GET /health using the injected clock', async () => {
    const ctx = await setup();
    const res = await ctx.app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      status: 'ok',
      db: 'up',
      timestamp: '2026-01-15T10:00:00.000Z',
    });
  });

  it('rejects missing or invalid operator API keys', async () => {
    const ctx = await setup();
    const resNoKey = await ctx.app.inject({
      method: 'POST',
      url: '/v1/customers',
      payload: { name: 'Acme' },
    });
    expect(resNoKey.statusCode).toBe(401);

    const resWrongKey = await ctx.app.inject({
      method: 'POST',
      url: '/v1/customers',
      headers: { 'x-api-key': 'wrong-key' },
      payload: { name: 'Acme' },
    });
    expect(resWrongKey.statusCode).toBe(401);
  });

  it('creates a customer, hashes the API key, and keeps v1 quotes unchanged after creating v2', async () => {
    const ctx = await setup();
    const headers = { 'x-api-key': OPERATOR_KEY };

    // Create customer
    const customerRes = await ctx.app.inject({
      method: 'POST',
      url: '/v1/customers',
      headers,
      payload: { name: 'Acme Corp' },
    });
    expect(customerRes.statusCode).toBe(201);
    const customer = customerRes.json() as {
      id: string;
      name: string;
      apiKey: string;
      apiKeyPrefix: string;
    };
    expect(customer.name).toBe('Acme Corp');
    expect(customer.apiKey).toMatch(/^sk_live_/);
    expect(customer.apiKey.startsWith(customer.apiKeyPrefix)).toBe(true);
    expect(ctx.customers.storedKeyHashes.has(customer.apiKey)).toBe(false);
    expect(ctx.customers.storedKeyHashes.has(hashApiKey(customer.apiKey))).toBe(true);

    // Assign seeded "api-calls" v1 effective Jan 1, 2026
    const assignV1 = await ctx.app.inject({
      method: 'POST',
      url: `/v1/customers/${customer.id}/plan`,
      headers,
      payload: {
        planKey: 'api-calls',
        version: 1,
        effectiveFrom: '2026-01-01T00:00:00.000Z',
      },
    });
    expect(assignV1.statusCode).toBe(201);
    expect(assignV1.json().planVersion).toBe(1);

    // Quote on v1 before v2 exists (money returned as JSON integer)
    const quoteBefore = await ctx.app.inject({
      method: 'GET',
      url: `/v1/pricing/quote?customerId=${customer.id}&units=28333`,
      headers,
    });
    expect(quoteBefore.statusCode).toBe(200);
    expect(quoteBefore.json().planVersion).toBe(1);
    expect(quoteBefore.json().pricePaise).toBe(999_990);
    expect(typeof quoteBefore.json().pricePaise).toBe('number');

    // Create "api-calls" v2 with much higher prices (units & money strictly strings in body)
    const createV2 = await ctx.app.inject({
      method: 'POST',
      url: '/v1/plans',
      headers,
      payload: {
        planKey: 'api-calls',
        tiers: [
          { upToUnits: '500', unitPricePaise: '100' },
          { upToUnits: null, unitPricePaise: '500' },
        ],
      },
    });
    expect(createV2.statusCode).toBe(201);
    const v2 = createV2.json() as {
      id: string;
      version: number;
      tiers: Array<{ upToUnits: string | null; unitPricePaise: number }>;
    };
    expect(v2.version).toBe(2);
    expect(v2.tiers[0]?.unitPricePaise).toBe(100);

    // GOLDEN TEST: Creating plan v2 does NOT change the customer's v1 quote
    const quoteAfterV2 = await ctx.app.inject({
      method: 'GET',
      url: `/v1/pricing/quote?customerId=${customer.id}&units=28333`,
      headers,
    });
    expect(quoteAfterV2.statusCode).toBe(200);
    expect(quoteAfterV2.json().planVersion).toBe(1);
    expect(quoteAfterV2.json().pricePaise).toBe(999_990);

    // Verify 28,334 boundary on v1
    const quoteOver = await ctx.app.inject({
      method: 'GET',
      url: `/v1/pricing/quote?customerId=${customer.id}&units=28334`,
      headers,
    });
    expect(quoteOver.json().pricePaise).toBe(1_000_020);

    // Assign v2 effective Feb 1, 2026 and verify clock boundary activates it
    const assignV2 = await ctx.app.inject({
      method: 'POST',
      url: `/v1/customers/${customer.id}/plan`,
      headers,
      payload: {
        planId: v2.id,
        effectiveFrom: '2026-02-01T00:00:00.000Z',
      },
    });
    expect(assignV2.statusCode).toBe(201);

    ctx.clock.set('2026-01-31T23:59:59.999Z');
    const stillV1 = await ctx.app.inject({
      method: 'GET',
      url: `/v1/pricing/quote?customerId=${customer.id}&units=1000`,
      headers,
    });
    expect(stillV1.json().planVersion).toBe(1);
    expect(stillV1.json().pricePaise).toBe(0);

    ctx.clock.advanceMs(1); // 2026-02-01T00:00:00.000Z
    const nowV2 = await ctx.app.inject({
      method: 'GET',
      url: `/v1/pricing/quote?customerId=${customer.id}&units=1000`,
      headers,
    });
    expect(nowV2.json().planVersion).toBe(2);
    // 500 * 100 + 500 * 500 = 50,000 + 250,000 = 300,000 paise
    expect(nowV2.json().pricePaise).toBe(300_000);
  });

  it('rejects numeric upToUnits/unitPricePaise in request bodies (strings only)', async () => {
    const ctx = await setup();
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/v1/plans',
      headers: { 'x-api-key': OPERATOR_KEY },
      payload: {
        planKey: 'numeric-rejected',
        tiers: [{ upToUnits: 1000, unitPricePaise: 50 }],
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns an error instead of rounding when money exceeds Number.MAX_SAFE_INTEGER', async () => {
    const ctx = await setup();
    const headers = { 'x-api-key': OPERATOR_KEY };

    // Case 1: POST /v1/plans response money field > Number.MAX_SAFE_INTEGER
    const planRes = await ctx.app.inject({
      method: 'POST',
      url: '/v1/plans',
      headers,
      payload: {
        planKey: 'huge-price',
        tiers: [{ upToUnits: null, unitPricePaise: '9007199254740992' }],
      },
    });
    expect(planRes.statusCode).toBe(422);
    expect(planRes.json().error).toMatch(/safe integer/i);

    // Case 2: GET /v1/pricing/quote computed price > Number.MAX_SAFE_INTEGER
    const customerRes = await ctx.app.inject({
      method: 'POST',
      url: '/v1/customers',
      headers,
      payload: { name: 'Big Usage Corp' },
    });
    const customerId = customerRes.json().id as string;

    await ctx.app.inject({
      method: 'POST',
      url: `/v1/customers/${customerId}/plan`,
      headers,
      payload: {
        planKey: 'api-calls',
        version: 1,
        effectiveFrom: '2026-01-01T00:00:00.000Z',
      },
    });

    // At 30 paise/unit past 10,000 units, 300,239,975,158,034 units exceeds 2^53 - 1 paise.
    const quoteRes = await ctx.app.inject({
      method: 'GET',
      url: `/v1/pricing/quote?customerId=${customerId}&units=300239975158034`,
      headers,
    });
    expect(quoteRes.statusCode).toBe(422);
    expect(quoteRes.json().error).toMatch(/safe integer/i);
  });

  it('rejects invalid quote query params with 400', async () => {
    const ctx = await setup();
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/v1/pricing/quote?customerId=not-a-uuid&units=-5',
      headers: { Authorization: `Bearer ${OPERATOR_KEY}` },
    });
    expect(res.statusCode).toBe(400);
  });
});
