BEGIN;
CREATE TABLE IF NOT EXISTS network_mining_btc_conversion_policy (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  sats_numerator NUMERIC(78,0) NOT NULL CHECK (sats_numerator > 0),
  reward_atomic_denominator NUMERIC(78,0) NOT NULL CHECK (reward_atomic_denominator > 0),
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  policy_version TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by TEXT
);
-- Intentionally no default rate: payout requests remain blocked until an
-- operator sets and reviews an explicit conversion policy.
COMMIT;
