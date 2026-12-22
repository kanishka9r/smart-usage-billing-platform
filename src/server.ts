import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  createPool,
  loadConfig,
  PgCustomerRepository,
  registerPlatformRoutes,
  SystemClock,
  type Clock,
  type CustomerRepository,
  type DbPool,
} from './platform/index.js';
import { PgPricingRepository, registerPricingRoutes, type PricingRepository } from './pricing/index.js';

export interface BuildServerOptions {
  readonly pool: DbPool;
  readonly clock: Clock;
  readonly operatorApiKey: string;
  readonly customers?: CustomerRepository;
  readonly pricing?: PricingRepository;
  readonly checkHealth?: () => Promise<boolean>;
  readonly logger?: boolean;
}

export async function buildServer(options: BuildServerOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: options.logger ?? false });

  const customers = options.customers ?? new PgCustomerRepository(options.pool, options.clock);
  const pricing = options.pricing ?? new PgPricingRepository(options.pool, options.clock);

  await registerPlatformRoutes(app, {
    pool: options.pool,
    customers,
    operatorApiKey: options.operatorApiKey,
    clock: options.clock,
    ...(options.checkHealth ? { checkHealth: options.checkHealth } : {}),
  });

  await registerPricingRoutes(app, {
    pricing,
    operatorApiKey: options.operatorApiKey,
    clock: options.clock,
  });

  return app;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config.DATABASE_URL);
  const clock = new SystemClock();

  const app = await buildServer({
    pool,
    clock,
    operatorApiKey: config.OPERATOR_API_KEY,
    logger: true,
  });

  const shutdown = async () => {
    await app.close();
    await pool.end();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await app.listen({ port: config.PORT, host: config.HOST });
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
