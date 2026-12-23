# Smart Usage-Based Billing Platform (Level 0)

Level 0 implements the **foundation (`platform`)** and **graduated pricing (`pricing`)** modules of a modular monolith. All other module directories (`metering`, `ledger`, `invoicing`, `budget-guard`, `notifications`) are Level 1+ placeholders.

## Quick Start

### With Docker Compose (recommended)

```bash
docker compose up --build
```

Docker Compose starts PostgreSQL 16, waits until it is healthy, runs `node dist/platform/migrate.js`, and starts the Fastify server on `http://localhost:3000`.

Check health:

```bash
curl http://localhost:3000/health
```

### Real PostgreSQL 16 Integration Tests

```bash
docker compose --profile test up -d postgres-test
TEST_DATABASE_URL=postgres://billing:billing@localhost:5433/billing_test npm run test:db
```

In PowerShell:

```powershell
docker compose --profile test up -d postgres-test
$env:TEST_DATABASE_URL = "postgres://billing:billing@localhost:5433/billing_test"
npm run test:db
```

### Local Development

```bash
cp .env.example .env
npm install
# Ensure DATABASE_URL and OPERATOR_API_KEY are set in your environment
npm run migrate
npm run dev
```

## Scripts

- `npm run build` — Compile TypeScript to `dist/`
- `npm run typecheck` — Typecheck without emitting
- `npm run migrate` — Apply SQL migrations from `migrations/<module>/` (`platform` first, then alphabetical)
- `npm test` — Run Vitest suite (unit, in-memory HTTP/versioning, boundary checks; includes `db.integration.test.ts` when `TEST_DATABASE_URL` is set)
- `npm run test:db` — Run real PostgreSQL 16 integration tests (`tests/db.integration.test.ts`)
- `npm run check:boundaries` — Enforce import boundaries (`dependency-cruiser`) and SQL/FK/clock rules
- `npm run check:boundaries:proof` — Temporarily insert a forbidden deep import and confirm `dependency-cruiser` rejects it

## In-Memory vs Real-DB Tests

- `tests/api-and-versioning.test.ts` (in-memory) verifies HTTP wiring, operator auth, zod validation, string-to-`BigInt` parsing, safe-integer JSON error handling, clock-driven plan switching, and hashed API key creation quickly without Postgres.
- **Behaviors proven ONLY by `tests/db.integration.test.ts` (real PostgreSQL 16)**:
  - Plain SQL migrations apply cleanly to an empty database and are safe (idempotent) to run twice.
  - 20 concurrent `createPlanVersion` calls serialize via `pg_advisory_xact_lock` and produce versions `1..20` with no errors.
  - Database triggers reject `UPDATE`, `DELETE`, and `TRUNCATE` on `pricing.plans`, `pricing.plan_tiers`, and `pricing.customer_plans`.
  - Missing customer vs missing plan assignment errors are distinguished by actual PostgreSQL FK constraint names (`customer_plans_customer_id_fkey` vs `customer_plans_plan_id_fkey`).
  - PostgreSQL `BIGINT` values above `2^53` round-trip accurately into TypeScript `BigInt`.

## Environment Variables

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `DATABASE_URL` | Yes | — | PostgreSQL connection string |
| `OPERATOR_API_KEY` | Yes | — | Admin API key for operator endpoints |
| `PORT` | No | `3000` | HTTP server port |
| `HOST` | No | `0.0.0.0` | HTTP server bind host |
| `TEST_DATABASE_URL` | For `test:db` | — | Dedicated test PostgreSQL 16 URL (DB name must include `test`) |

## Endpoints

All `/v1/*` endpoints require the operator API key via `x-api-key: <key>` or `Authorization: Bearer <key>`.

- `GET /health` — Service and database health check
- `POST /v1/customers` — Create a customer and return its API key once (only SHA-256 hash + prefix stored)
- `POST /v1/plans` — Create a new immutable plan version (`version + 1` if `planKey` already exists); `upToUnits` and `unitPricePaise` inputs must be integer strings (parsed directly to `BigInt`), response money fields are integer paise (`422` if > `Number.MAX_SAFE_INTEGER`)
- `POST /v1/customers/:id/plan` — Assign a plan version with `effectiveFrom` (`planId` or `planKey` + `version`); returns `404` `"customer not found"` or `"plan not found"`
- `GET /v1/pricing/quote?customerId=<uuid>&units=<int-string>` — Quote units parsed directly from string to `BigInt`; returns `pricePaise` as a JSON integer (`422` if > `Number.MAX_SAFE_INTEGER`)

## Module Public Exports (`index.ts`)

Only public service functions, domain errors, and types are exported; repositories, `pg` types, and internal helpers stay private to each module.

### `src/platform/index.ts`
- **Functions / classes**: `loadConfig`, `SystemClock`, `SimulatedClock`, `periodOf`, `isInPeriod`, `parsePaise`, `parseNonNegativePaise`, `toSafePaiseNumber`, `UnsafeMoneyError`, `createOperatorAuthHook`, `createPlatformService`, `registerPlatformRoutes`, `runMigrations`
- **Constants**: `MAX_SAFE_PAISE`, `MIN_SAFE_PAISE`
- **Types**: `AppConfig`, `Clock`, `BillingPeriod`, `Paise`, `AuthenticatedCustomer`, `CustomerRecord`, `CreatedCustomerResult`, `PlatformService`, `PlatformRoutesDeps`, `MigrationResult`

### `src/pricing/index.ts`
- **Functions / errors**: `priceUnits`, `maxUnitsWithinBudget`, `createPricingService`, `CustomerNotFoundError`, `DuplicatePlanAssignmentError`, `PlanNotFoundError`, `registerPricingRoutes`
- **Types**: `PricingTier`, `NormalizedPricingTier`, `ActiveCustomerPlan`, `AssignPlanInput`, `CustomerPlanAssignment`, `PlanWithTiers`, `PricingService`, `PricingRoutesDeps`

### Placeholder modules
- `src/metering/index.ts` — *(empty placeholder, Level 1+)*
- `src/ledger/index.ts` — *(empty placeholder, Level 1+)*
- `src/invoicing/index.ts` — *(empty placeholder, Level 1+)*
- `src/budget-guard/index.ts` — *(empty placeholder, Level 1+)*
- `src/notifications/index.ts` — *(empty placeholder, Level 1+)*

## Module Boundaries

- Cross-module imports must go through the target module's `index.ts` only.
- All modules may import from `platform`; `platform` never imports domain modules.
- No module reads or writes another module's tables in SQL.
- The only cross-schema foreign key permitted is referencing `platform.customers(id)`.
- Business logic never uses `Date.now()` or SQL `now()`; all timestamps come from an injected `Clock`.
