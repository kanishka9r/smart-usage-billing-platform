/**
 * Real PostgreSQL 16 integration tests.
 *
 * Proves invariants that in-memory tests cannot verify:
 *   1. Migrations apply cleanly to an empty database and are idempotent when run twice.
 *   2. Creating plan v1 then v2 leaves a customer's v1 quote unchanged.
 *   3. 20 concurrent createPlanVersion calls produce versions 1..20 with no errors.
 *   4. UPDATE, DELETE, and TRUNCATE on pricing.plans, pricing.plan_tiers, and
 *      pricing.customer_plans all fail with immutability errors.
 *   5. Assigning a missing customer returns 404 "customer not found"; assigning a
 *      missing plan returns 404 "plan not found" (distinguished by FK constraint name).
 *   6. PostgreSQL BIGINT values above 2^53 round-trip accurately into TypeScript BigInt.
 *
 * Run against docker compose test DB:
 *   docker compose --profile test up -d postgres-test
 *   TEST_DATABASE_URL=postgres://billing:billing@localhost:5433/billing_test npm run test:db
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createPlatformService,
  runMigrations,
  SimulatedClock,
  type PlatformService,
} from '../src/platform/index.js';
import {
  createPricingService,
  type PricingService,
} from '../src/pricing/index.js';
import { buildServer } from '../src/server.js';

const { Pool } = pg;

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const OPERATOR_KEY = 'db-test-operator-key';
const MIGRATIONS_DIR = path.resolve(process.cwd(), 'migrations');

describe.runIf(Boolean(TEST_DATABASE_URL))('Real PostgreSQL 16 integration tests', () => {
  const clock = new SimulatedClock('2026-01-15T10:00:00.000Z');
  let rawPool: pg.Pool;
  let platform: PlatformService;
  let pricing: PricingService;
  let app: Awaited<ReturnType<typeof buildServer>>;

  beforeAll(async () => {
    const dbUrl = TEST_DATABASE_URL!;
    const dbName = new URL(dbUrl).pathname.replace(/^\//, '');
    if (!dbName.toLowerCase().includes('test')) {
      throw new Error(
        `Refusing to reset database "${dbName}" because its name does not include "test"`,
      );
    }

    rawPool = new Pool({ connectionString: dbUrl });

    // Start from an empty database (no platform or pricing schemas).
    await rawPool.query('DROP SCHEMA IF EXISTS pricing CASCADE');
    await rawPool.query('DROP SCHEMA IF EXISTS platform CASCADE');

    platform = createPlatformService({ databaseUrl: dbUrl, clock });
    pricing = createPricingService({ databaseUrl: dbUrl, clock });
    app = await buildServer({
      clock,
      operatorApiKey: OPERATOR_KEY,
      platform,
      pricing,
    });
  });

  afterAll(async () => {
    if (app) await app.close();
    if (platform) await platform.close();
    if (pricing) await pricing.close();
    if (rawPool) await rawPool.end();
  });

  it('applies migrations cleanly to an empty database and is safe to run twice', async () => {
    const first = await runMigrations(TEST_DATABASE_URL!, MIGRATIONS_DIR, clock);
    expect(first.applied).toEqual([
      'platform/001_init.sql',
      'pricing/001_init.sql',
      'pricing/002_seed_api_calls_v1.sql',
      'pricing/003_immutability_hardening.sql',
    ]);
    expect(first.skipped).toEqual([]);

    const second = await runMigrations(TEST_DATABASE_URL!, MIGRATIONS_DIR, clock);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(first.applied);
  });

  it('keeps a v1 quote unchanged after creating plan v2', async () => {
    const headers = { 'x-api-key': OPERATOR_KEY };

    const customerRes = await app.inject({
      method: 'POST',
      url: '/v1/customers',
      headers,
      payload: { name: 'DB Immutable Customer' },
    });
    expect(customerRes.statusCode).toBe(201);
    const customerId = customerRes.json().id as string;

    const assignV1 = await app.inject({
      method: 'POST',
      url: `/v1/customers/${customerId}/plan`,
      headers,
      payload: {
        planKey: 'api-calls',
        version: 1,
        effectiveFrom: '2026-01-01T00:00:00.000Z',
      },
    });
    expect(assignV1.statusCode).toBe(201);

    const quoteV1Before = await app.inject({
      method: 'GET',
      url: `/v1/pricing/quote?customerId=${customerId}&units=28333`,
      headers,
    });
    expect(quoteV1Before.statusCode).toBe(200);
    expect(quoteV1Before.json().pricePaise).toBe(999_990);

    const createV2 = await app.inject({
      method: 'POST',
      url: '/v1/plans',
      headers,
      payload: {
        planKey: 'api-calls',
        tiers: [
          { upToUnits: '500', unitPricePaise: '100' },
          { upToUnits: null, unitPricePaise: '900' },
        ],
      },
    });
    expect(createV2.statusCode).toBe(201);
    expect(createV2.json().version).toBe(2);

    const quoteV1After = await app.inject({
      method: 'GET',
      url: `/v1/pricing/quote?customerId=${customerId}&units=28333`,
      headers,
    });
    expect(quoteV1After.statusCode).toBe(200);
    expect(quoteV1After.json().planVersion).toBe(1);
    expect(quoteV1After.json().pricePaise).toBe(999_990);
  });

  it('produces versions 1..20 with no errors under 20 concurrent createPlanVersion calls', async () => {
    const planKey = `concurrent-${randomUUID()}`;
    const calls = Array.from({ length: 20 }, () =>
      pricing.createPlanVersion(planKey, [
        { upToUnits: 1_000n, unitPricePaise: 0n },
        { upToUnits: null, unitPricePaise: 25n },
      ]),
    );

    const created = await Promise.all(calls);
    const versions = created.map((plan) => plan.version).sort((a, b) => a - b);
    expect(versions).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it('blocks UPDATE, DELETE, and TRUNCATE on pricing.plans, pricing.plan_tiers, and pricing.customer_plans', async () => {
    const customer = await platform.createCustomer('Immutability Check');
    const assignment = await pricing.assignPlanToCustomer({
      customerId: customer.customer.id,
      planKey: 'api-calls',
      version: 1,
      effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
    });

    await expect(
      rawPool.query(`UPDATE pricing.plans SET plan_key = 'tampered' WHERE id = $1`, [
        assignment.planId,
      ]),
    ).rejects.toThrow(/immutable/i);

    await expect(
      rawPool.query(`DELETE FROM pricing.plans WHERE id = $1`, [assignment.planId]),
    ).rejects.toThrow(/immutable/i);

    await expect(
      rawPool.query(
        `UPDATE pricing.plan_tiers SET unit_price_paise = 999 WHERE plan_id = $1 AND tier_order = 1`,
        [assignment.planId],
      ),
    ).rejects.toThrow(/immutable/i);

    await expect(
      rawPool.query(`DELETE FROM pricing.plan_tiers WHERE plan_id = $1 AND tier_order = 1`, [
        assignment.planId,
      ]),
    ).rejects.toThrow(/immutable/i);

    await expect(
      rawPool.query(
        `UPDATE pricing.customer_plans SET effective_from = '2026-02-01T00:00:00.000Z' WHERE customer_id = $1`,
        [customer.customer.id],
      ),
    ).rejects.toThrow(/immutable/i);

    await expect(
      rawPool.query(`DELETE FROM pricing.customer_plans WHERE customer_id = $1`, [
        customer.customer.id,
      ]),
    ).rejects.toThrow(/immutable/i);

    // Use CASCADE on pricing.plans so PostgreSQL passes the FK pre-check and actually
    // invokes the BEFORE TRUNCATE statement-level trigger.
    await expect(rawPool.query('TRUNCATE pricing.plans CASCADE')).rejects.toThrow(
      /TRUNCATE is forbidden/i,
    );
    await expect(rawPool.query('TRUNCATE pricing.plan_tiers')).rejects.toThrow(
      /TRUNCATE is forbidden/i,
    );
    await expect(rawPool.query('TRUNCATE pricing.customer_plans')).rejects.toThrow(
      /TRUNCATE is forbidden/i,
    );
  });

  it('distinguishes missing customer vs missing plan by FK constraint name (404)', async () => {
    const headers = { 'x-api-key': OPERATOR_KEY };
    const existingCustomer = await platform.createCustomer('Existing Customer');

    const missingCustomerRes = await app.inject({
      method: 'POST',
      url: `/v1/customers/${randomUUID()}/plan`,
      headers,
      payload: {
        planId: '00000000-0000-4000-8000-000000000001',
        effectiveFrom: '2026-01-01T00:00:00.000Z',
      },
    });
    expect(missingCustomerRes.statusCode).toBe(404);
    expect(missingCustomerRes.json()).toEqual({ error: 'customer not found' });

    const missingPlanRes = await app.inject({
      method: 'POST',
      url: `/v1/customers/${existingCustomer.customer.id}/plan`,
      headers,
      payload: {
        planId: randomUUID(),
        effectiveFrom: '2026-01-01T00:00:00.000Z',
      },
    });
    expect(missingPlanRes.statusCode).toBe(404);
    expect(missingPlanRes.json()).toEqual({ error: 'plan not found' });
  });

  it('round-trips PostgreSQL BIGINT values above 2^53 accurately into BigInt', async () => {
    const largeUnits = 9_007_199_254_740_993n; // 2^53 + 1
    const largePrice = 9_007_199_254_740_995n; // 2^53 + 3

    const plan = await pricing.createPlanVersion(`bigint-${randomUUID()}`, [
      { upToUnits: largeUnits, unitPricePaise: largePrice },
      { upToUnits: null, unitPricePaise: largePrice + 10n },
    ]);

    const customer = await platform.createCustomer('BigInt Roundtrip');
    await pricing.assignPlanToCustomer({
      customerId: customer.customer.id,
      planId: plan.id,
      effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
    });

    const active = await pricing.getActiveCustomerPlan(customer.customer.id, clock.now());
    expect(active).not.toBeNull();
    expect(active!.plan.tiers[0]?.upToUnits).toBe(largeUnits);
    expect(active!.plan.tiers[0]?.unitPricePaise).toBe(largePrice);
    expect(active!.plan.tiers[1]?.unitPricePaise).toBe(largePrice + 10n);
  });
});
