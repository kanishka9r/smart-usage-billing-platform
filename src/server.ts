import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  createPlatformService,
  loadConfig,
  registerPlatformRoutes,
  SystemClock,
  type Clock,
  type PlatformService,
} from './platform/index.js';
import {
  createPricingService,
  registerPricingRoutes,
  type PricingService,
} from './pricing/index.js';

export interface BuildServerOptions {
  readonly clock: Clock;
  readonly operatorApiKey: string;
  readonly platform: Pick<PlatformService, 'createCustomer' | 'checkHealth'>;
  readonly pricing: Pick<
    PricingService,
    'createPlanVersion' | 'assignPlanToCustomer' | 'getActiveCustomerPlan'
  >;
  readonly logger?: boolean;
}

export async function buildServer(options: BuildServerOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: options.logger ?? false });

  await registerPlatformRoutes(app, {
    platform: options.platform,
    operatorApiKey: options.operatorApiKey,
    clock: options.clock,
  });

  await registerPricingRoutes(app, {
    pricing: options.pricing,
    operatorApiKey: options.operatorApiKey,
    clock: options.clock,
  });

  return app;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const clock = new SystemClock();

  const platform = createPlatformService({
    databaseUrl: config.DATABASE_URL,
    clock,
  });
  const pricing = createPricingService({
    databaseUrl: config.DATABASE_URL,
    clock,
  });

  const app = await buildServer({
    clock,
    operatorApiKey: config.OPERATOR_API_KEY,
    platform,
    pricing,
    logger: true,
  });

  const shutdown = async () => {
    await app.close();
    await Promise.all([platform.close(), pricing.close()]);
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
