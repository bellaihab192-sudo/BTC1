-- Immutable, user-bound quote snapshots for manually authorized bridge transfers.
-- This stores quote evidence only; it does not create transfers, lock assets,
-- sign, mint, release, swap, or broadcast on any network.
BEGIN;

CREATE TABLE IF NOT EXISTS bridge_transfer_quotes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES app_users(id),
  route_id UUID NOT NULL REFERENCES bridge_transfer_routes(id),
  conversion_mode TEXT NOT NULL CHECK (conversion_mode IN ('same_asset_wrapped','amm_swap')),
  quote_provider TEXT NOT NULL CHECK (length(btrim(quote_provider)) BETWEEN 1 AND 96),
  provider_quote_ref TEXT,
  source_network_id TEXT NOT NULL REFERENCES exchange_networks(id),
  source_asset_id TEXT NOT NULL REFERENCES exchange_assets(id),
  destination_network_id TEXT NOT NULL REFERENCES exchange_networks(id),
  destination_asset_id TEXT NOT NULL REFERENCES exchange_assets(id),
  destination_contract_address TEXT,
  source_amount_base_units NUMERIC(78,0) NOT NULL CHECK (source_amount_base_units > 0),
  destination_amount_base_units NUMERIC(78,0) NOT NULL CHECK (destination_amount_base_units > 0),
  minimum_destination_amount_base_units NUMERIC(78,0) NOT NULL CHECK (minimum_destination_amount_base_units > 0),
  source_fee_asset_id TEXT REFERENCES exchange_assets(id),
  source_fee_base_units NUMERIC(78,0) NOT NULL DEFAULT 0 CHECK (source_fee_base_units >= 0),
  destination_fee_asset_id TEXT REFERENCES exchange_assets(id),
  destination_fee_base_units NUMERIC(78,0) NOT NULL DEFAULT 0 CHECK (destination_fee_base_units >= 0),
  slippage_bps INTEGER NOT NULL CHECK (slippage_bps BETWEEN 0 AND 10000),
  source_block_number BIGINT,
  source_block_hash TEXT,
  destination_block_number BIGINT,
  destination_block_hash TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  details_digest TEXT NOT NULL CHECK (details_digest ~ '^[0-9a-f]{64}$'),
  quote_payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (source_network_id <> destination_network_id),
  CHECK (minimum_destination_amount_base_units <= destination_amount_base_units),
  CHECK ((source_block_number IS NULL) = (source_block_hash IS NULL)),
  CHECK ((destination_block_number IS NULL) = (destination_block_hash IS NULL)),
  CHECK (source_block_number IS NULL OR source_block_number >= 0),
  CHECK (destination_block_number IS NULL OR destination_block_number >= 0),
  CHECK (source_block_hash IS NULL OR source_block_hash ~ '^0x[0-9a-f]{64}$'),
  CHECK (destination_block_hash IS NULL OR destination_block_hash ~ '^0x[0-9a-f]{64}$'),
  CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS bridge_quotes_user_recent_idx
  ON bridge_transfer_quotes(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS bridge_quotes_route_expiry_idx
  ON bridge_transfer_quotes(route_id, expires_at DESC);

ALTER TABLE bridge_transfers
  ADD COLUMN IF NOT EXISTS quote_snapshot_id UUID
    REFERENCES bridge_transfer_quotes(id);

CREATE OR REPLACE FUNCTION reject_bridge_quote_snapshot_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'bridge quote snapshots are immutable';
END;
$$;

DO $migration$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'bridge_quote_snapshot_immutable'
      AND tgrelid = 'public.bridge_transfer_quotes'::regclass
      AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER bridge_quote_snapshot_immutable
      BEFORE UPDATE OR DELETE ON bridge_transfer_quotes
      FOR EACH ROW EXECUTE FUNCTION reject_bridge_quote_snapshot_mutation();
  END IF;
END
$migration$;

COMMIT;
