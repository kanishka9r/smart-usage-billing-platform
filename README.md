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
- `npm test` — Run Vitest suite (golden pricing tests, clock/period boundary tests, API/versioning tests, boundary checks)
- `npm run check:boundaries` — Enforce import boundaries (`dependency-cruiser`) and SQL/FK/clock rules
- `npm run check:boundaries:proof` — Temporarily insert a forbidden deep import and confirm `dependency-cruiser` rejects it

## Environment Variables

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `DATABASE_URL` | Yes | — | PostgreSQL connection string |
| `OPERATOR_API_KEY` | Yes | — | Admin API key for operator endpoints |
| `PORT` | No | `3000` | HTTP server port |
| `HOST` | No | `0.0.0.0` | HTTP server bind host |

## Endpoints

All `/v1/*` endpoints require the operator API key via `x-api-key: <key>` or `Authorization: Bearer <key>`.

- `GET /health` — Service and database health check
- `POST /v1/customers` — Create a customer and return its API key once (only SHA-256 hash + prefix stored)
- `POST /v1/plans` — Create a new immutable plan version (`version + 1` if `planKey` already exists)
- `POST /v1/customers/:id/plan` — Assign a plan version with `effectiveFrom` (`planId` or `planKey` + `version`)
- `GET /v1/pricing/quote?customerId=<uuid>&units=<int>` — Quote units in integer paise using the customer's active plan at `clock.now()`

## Module Boundaries

- Cross-module imports must go through the target module's `index.ts` only.
- All modules may import from `platform`; `platform` never imports domain modules.
- No module reads or writes another module's tables in SQL.
- The only cross-schema foreign key permitted is referencing `platform.customers(id)`.
- Business logic never uses `Date.now()` or SQL `now()`; all timestamps come from an injected `Clock`.
