import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  generateCustomerApiKey,
  hashApiKey,
  SimulatedClock,
  type CreatedCustomerResult,
  type CustomerRepository,
  type DbPool,
} from '../src/platform/index.js';
import {
  CustomerNotFoundError,
  DEFAULT_API_CALLS_V1_TIERS,
  DuplicatePlanAssignmentError,
  normalizeTiers,
  PlanNotFoundError,
  type ActiveCustomerPlan,
  type AssignPlanInput,
  type CustomerPlanAssignment,
  type PlanWithTiers,
  type PricingRepository,
  type PricingTier,
} from '../src/pricing/index.js';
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
      throw new CustomerNotFoundError(input.customerId);
    }

    const plan =
      input.planId !== undefined
        ? this.plans.get(input.planId)
        : [...this.plans.values()].find(
            (p) => p.planKey === input.planKey && p.version === input.version,
          );

    if (!plan) {
      throw new PlanNotFoundError('Requested plan version does not exist');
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

describe('HTTP API and immutable plan versioning', () => {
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
      pool: {} as DbPool,
      clock,
      operatorApiKey: OPERATOR_KEY,
      customers,
      pricing,
      checkHealth: async () => true,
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

    // Quote on v1 before v2 exists
    const quoteBefore = await ctx.app.inject({
      method: 'GET',
      url: `/v1/pricing/quote?customerId=${customer.id}&units=28333`,
      headers,
    });
    expect(quoteBefore.statusCode).toBe(200);
    expect(quoteBefore.json().planVersion).toBe(1);
    expect(quoteBefore.json().pricePaise).toBe('999990');

    // Create "api-calls" v2 with much higher prices
    const createV2 = await ctx.app.inject({
      method: 'POST',
      url: '/v1/plans',
      headers,
      payload: {
        planKey: 'api-calls',
        tiers: [
          { upToUnits: 500, unitPricePaise: '100' },
          { upToUnits: null, unitPricePaise: '500' },
        ],
      },
    });
    expect(createV2.statusCode).toBe(201);
    const v2 = createV2.json() as { id: string; version: number };
    expect(v2.version).toBe(2);

    // GOLDEN TEST: Creating plan v2 does NOT change the customer's v1 quote
    const quoteAfterV2 = await ctx.app.inject({
      method: 'GET',
      url: `/v1/pricing/quote?customerId=${customer.id}&units=28333`,
      headers,
    });
    expect(quoteAfterV2.statusCode).toBe(200);
    expect(quoteAfterV2.json().planVersion).toBe(1);
    expect(quoteAfterV2.json().pricePaise).toBe('999990');

    // Verify 28,334 boundary on v1
    const quoteOver = await ctx.app.inject({
      method: 'GET',
      url: `/v1/pricing/quote?customerId=${customer.id}&units=28334`,
      headers,
    });
    expect(quoteOver.json().pricePaise).toBe('1000020');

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
    expect(stillV1.json().pricePaise).toBe('0');

    ctx.clock.advanceMs(1); // 2026-02-01T00:00:00.000Z
    const nowV2 = await ctx.app.inject({
      method: 'GET',
      url: `/v1/pricing/quote?customerId=${customer.id}&units=1000`,
      headers,
    });
    expect(nowV2.json().planVersion).toBe(2);
    // 500 * 100 + 500 * 500 = 50,000 + 250,000 = 300,000 paise
    expect(nowV2.json().pricePaise).toBe('300000');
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
