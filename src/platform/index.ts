export { loadConfig, type AppConfig } from './config.js';
export { SystemClock, SimulatedClock, type Clock } from './clock.js';
export { periodOf, isInPeriod, type BillingPeriod } from './periods.js';
export {
  parsePaise,
  parseNonNegativePaise,
  formatPaise,
  type Paise,
} from './money.js';
export { createPool, checkDatabaseHealth, type DbPool, type DbClient } from './db.js';
export {
  hashApiKey,
  generateCustomerApiKey,
  extractApiKey,
  verifyOperatorKey,
  createOperatorAuthHook,
  authenticateCustomerKey,
  type GeneratedApiKey,
  type AuthenticatedCustomer,
} from './auth.js';
export {
  PgCustomerRepository,
  registerPlatformRoutes,
  type CustomerRecord,
  type CreatedCustomerResult,
  type CustomerRepository,
  type PlatformRoutesDeps,
} from './customers.js';
export { runMigrations, type MigrationResult } from './migrate.js';
