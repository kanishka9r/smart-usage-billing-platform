-- Harden immutability across all pricing history tables.
-- Row-level triggers prevent silent edits/deletes of customer plan history;
-- statement-level BEFORE TRUNCATE triggers block bulk table wipes, because
-- PostgreSQL does not fire FOR EACH ROW triggers on TRUNCATE.

DROP TRIGGER IF EXISTS trg_pricing_customer_plans_immutable ON pricing.customer_plans;
CREATE TRIGGER trg_pricing_customer_plans_immutable
  BEFORE UPDATE OR DELETE ON pricing.customer_plans
  FOR EACH ROW EXECUTE FUNCTION pricing.prevent_plan_mutation();

CREATE OR REPLACE FUNCTION pricing.prevent_plan_truncate()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'pricing.% rows are immutable; TRUNCATE is forbidden', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_pricing_plans_no_truncate ON pricing.plans;
CREATE TRIGGER trg_pricing_plans_no_truncate
  BEFORE TRUNCATE ON pricing.plans
  FOR EACH STATEMENT EXECUTE FUNCTION pricing.prevent_plan_truncate();

DROP TRIGGER IF EXISTS trg_pricing_plan_tiers_no_truncate ON pricing.plan_tiers;
CREATE TRIGGER trg_pricing_plan_tiers_no_truncate
  BEFORE TRUNCATE ON pricing.plan_tiers
  FOR EACH STATEMENT EXECUTE FUNCTION pricing.prevent_plan_truncate();

DROP TRIGGER IF EXISTS trg_pricing_customer_plans_no_truncate ON pricing.customer_plans;
CREATE TRIGGER trg_pricing_customer_plans_no_truncate
  BEFORE TRUNCATE ON pricing.customer_plans
  FOR EACH STATEMENT EXECUTE FUNCTION pricing.prevent_plan_truncate();
