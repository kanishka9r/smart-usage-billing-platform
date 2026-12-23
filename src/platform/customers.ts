import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticateCustomerKey, createOperatorAuthHook, generateCustomerApiKey } from './auth.js';
import type { Clock } from './clock.js';
import { checkDatabaseHealth, createPool, type DbPool } from './db.js';

export interface CustomerRecord {
  readonly id: string;
  readonly name: string;
  readonly createdAt: Date;
}

export interface CreatedCustomerResult {
  readonly customer: CustomerRecord;
  readonly apiKeyPrefix: string;
  readonly apiKey: string;
}

export interface CustomerRepository {
  createCustomer(name: string): Promise<CreatedCustomerResult>;
}

export interface PlatformService {
  createCustomer(name: string): Promise<CreatedCustomerResult>;
  authenticateCustomer(rawKey: string): Promise<{ customerId: string; apiKeyId: string } | null>;
  checkHealth(): Promise<boolean>;
  close(): Promise<void>;
}

export class PgCustomerRepository implements CustomerRepository {
  constructor(
    private readonly pool: DbPool,
    private readonly clock: Clock,
  ) {}

  async createCustomer(name: string): Promise<CreatedCustomerResult> {
    const client = await this.pool.connect();
    const customerId = randomUUID();
    const apiKeyId = randomUUID();
    const now = this.clock.now();
    const generated = generateCustomerApiKey();

    try {
      await client.query('BEGIN');

      await client.query(
        `INSERT INTO platform.customers (id, name, created_at)
         VALUES ($1, $2, $3)`,
        [customerId, name, now],
      );

      await client.query(
        `INSERT INTO platform.api_keys (id, customer_id, key_prefix, key_hash, created_at, revoked_at)
         VALUES ($1, $2, $3, $4, $5, NULL)`,
        [apiKeyId, customerId, generated.keyPrefix, generated.keyHash, now],
      );

      await client.query('COMMIT');

      return {
        customer: {
          id: customerId,
          name,
          createdAt: now,
        },
        apiKeyPrefix: generated.keyPrefix,
        // Returned once on creation; only the SHA-256 hash is persisted in Postgres.
        apiKey: generated.plaintextKey,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

export interface CreatePlatformServiceOptions {
  readonly databaseUrl: string;
  readonly clock: Clock;
}

export function createPlatformService(options: CreatePlatformServiceOptions): PlatformService {
  const pool = createPool(options.databaseUrl);
  const repository = new PgCustomerRepository(pool, options.clock);

  return {
    createCustomer: (name) => repository.createCustomer(name),
    authenticateCustomer: (rawKey) => authenticateCustomerKey(pool, rawKey),
    checkHealth: () => checkDatabaseHealth(pool),
    close: () => pool.end(),
  };
}

const createCustomerBodySchema = z.object({
  name: z.string().trim().min(1).max(200),
});

export interface PlatformRoutesDeps {
  readonly platform: Pick<PlatformService, 'createCustomer' | 'checkHealth'>;
  readonly operatorApiKey: string;
  readonly clock: Clock;
}

export async function registerPlatformRoutes(
  app: FastifyInstance,
  deps: PlatformRoutesDeps,
): Promise<void> {
  const requireOperator = createOperatorAuthHook(deps.operatorApiKey);

  app.get('/health', async (_request, reply) => {
    const dbOk = await deps.platform.checkHealth();
    const body = {
      status: dbOk ? 'ok' : 'error',
      db: dbOk ? 'up' : 'down',
      timestamp: deps.clock.now().toISOString(),
    };
    return reply.code(dbOk ? 200 : 503).send(body);
  });

  app.post(
    '/v1/customers',
    { preHandler: requireOperator },
    async (request, reply) => {
      const parsed = createCustomerBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Invalid request body',
          details: parsed.error.flatten(),
        });
      }

      const created = await deps.platform.createCustomer(parsed.data.name);

      return reply.code(201).send({
        id: created.customer.id,
        name: created.customer.name,
        createdAt: created.customer.createdAt.toISOString(),
        apiKeyPrefix: created.apiKeyPrefix,
        apiKey: created.apiKey,
      });
    },
  );
}
