CREATE SCHEMA IF NOT EXISTS pricing;

-- Plan versions are immutable: changing a plan inserts version + 1 rather than
-- updating an existing row, so historical quotes and invoices stay reproducible.
CREATE TABLE IF NOT EXISTS pricing.plans (
  id         UUID PRIMARY KEY,
  plan_key   TEXT NOT NULL,
  version    INTEGER NOT NULL CHECK (version >= 1),
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE (plan_key, version)
);

CREATE TABLE IF NOT EXISTS pricing.plan_tiers (
  plan_id          UUID NOT NULL REFERENCES pricing.plans(id),
  tier_order       INTEGER NOT NULL CHECK (tier_order >= 1),
  -- NULL represents an unlimited final tier.
  up_to_units      BIGINT CHECK (up_to_units IS NULL OR up_to_units >= 1),
  -- Integer paise stored as BIGINT to prevent floating-point rounding drift.
  unit_price_paise BIGINT NOT NULL CHECK (unit_price_paise >= 0),
  PRIMARY KEY (plan_id, tier_order)
);

-- Enforce plan immutability at the database layer as well as in application code.
CREATE OR REPLACE FUNCTION pricing.prevent_plan_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'pricing.% rows are immutable; insert a new plan version instead', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_pricing_plans_immutable ON pricing.plans;
CREATE TRIGGER trg_pricing_plans_immutable
  BEFORE UPDATE OR DELETE ON pricing.plans
  FOR EACH ROW EXECUTE FUNCTION pricing.prevent_plan_mutation();

DROP TRIGGER IF EXISTS trg_pricing_plan_tiers_immutable ON pricing.plan_tiers;
CREATE TRIGGER trg_pricing_plan_tiers_immutable
  BEFORE UPDATE OR DELETE ON pricing.plan_tiers
  FOR EACH ROW EXECUTE FUNCTION pricing.prevent_plan_mutation();

-- Only cross-schema foreign key permitted by module rules: platform.customers.
CREATE TABLE IF NOT EXISTS pricing.customer_plans (
  customer_id    UUID NOT NULL REFERENCES platform.customers(id),
  plan_id        UUID NOT NULL REFERENCES pricing.plans(id),
  effective_from TIMESTAMPTZ NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (customer_id, effective_from)
);

CREATE INDEX IF NOT EXISTS idx_pricing_customer_plans_lookup
  ON pricing.customer_plans (customer_id, effective_from DESC);
