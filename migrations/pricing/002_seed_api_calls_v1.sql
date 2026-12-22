-- Seed the default "api-calls" v1 plan using an explicit UTC literal instead of
-- SQL now() so migrations remain deterministic and reproducible.
INSERT INTO pricing.plans (id, plan_key, version, created_at)
VALUES (
  '00000000-0000-4000-8000-000000000001',
  'api-calls',
  1,
  '2026-01-01T00:00:00.000Z'
)
ON CONFLICT (plan_key, version) DO NOTHING;

-- Graduated tiers (paise per unit):
--   1 ..  1,000 :  0 paise
--   1,001 .. 10,000 : 50 paise
--   10,001+     : 30 paise
INSERT INTO pricing.plan_tiers (plan_id, tier_order, up_to_units, unit_price_paise)
VALUES
  ('00000000-0000-4000-8000-000000000001', 1, 1000, 0),
  ('00000000-0000-4000-8000-000000000001', 2, 10000, 50),
  ('00000000-0000-4000-8000-000000000001', 3, NULL, 30)
ON CONFLICT (plan_id, tier_order) DO NOTHING;
