-- Platform schema owns customer identity and API credentials.
-- Other modules may hold foreign keys ONLY to platform.customers(id).
CREATE SCHEMA IF NOT EXISTS platform;

CREATE TABLE IF NOT EXISTS platform.customers (
  id         UUID PRIMARY KEY,
  name       TEXT NOT NULL,
  -- Supplied explicitly by the injected Clock in UTC (never SQL now())
  -- so tests can jump across months and keep timestamps deterministic.
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS platform.api_keys (
  id          UUID PRIMARY KEY,
  customer_id UUID NOT NULL REFERENCES platform.customers(id),
  key_prefix  TEXT NOT NULL,
  -- Store ONLY the SHA-256 hash of the API key, never plaintext,
  -- so a database compromise cannot expose usable customer credentials.
  key_hash    TEXT NOT NULL UNIQUE,
  created_at  TIMESTAMPTZ NOT NULL,
  revoked_at  TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_platform_api_keys_customer_id
  ON platform.api_keys (customer_id);
