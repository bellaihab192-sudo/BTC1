-- Manual, per-transfer authorization and destination-asset routing for the
-- multi-chain bridge. This migration creates configuration/state only; it does
-- not enable signing, source-chain locking, minting, or BNB payouts.
BEGIN;

CREATE TABLE IF NOT EXISTS bridge_transfer_routes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_network_id TEXT NOT NULL REFERENCES exchange_networks(id),
  source_asset_id TEXT NOT NULL REFERENCES exchange_assets(id),
  destination_network_id TEXT NOT NULL REFERENCES exchange_networks(id),
  destination_asset_id TEXT NOT NULL REFERENCES exchange_assets(id),
  destination_contract_address TEXT,
  conversion_mode TEXT NOT NULL CHECK (conversion_mode IN ('same_asset_wrapped','amm_swap')),
  status TEXT NOT NULL DEFAULT 'disabled' CHECK (status IN ('disabled','review','enabled','paused')),
  min_source_base_units NUMERIC(78,0) NOT NULL DEFAULT 1 CHECK (min_source_base_units > 0),
  max_source_base_units NUMERIC(78,0) CHECK (max_source_base_units IS NULL OR max_source_base_units >= min_source_base_units),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (source_network_id <> destination_network_id),
  UNIQUE (source_network_id, source_asset_id, destination_network_id, destination_asset_id)
);

ALTER TABLE bridge_transfers
  ADD COLUMN IF NOT EXISTS destination_asset_id TEXT REFERENCES exchange_assets(id),
  ADD COLUMN IF NOT EXISTS destination_recipient TEXT,
  ADD COLUMN IF NOT EXISTS destination_contract_address TEXT,
  ADD COLUMN IF NOT EXISTS route_id UUID REFERENCES bridge_transfer_routes(id),
  ADD COLUMN IF NOT EXISTS quote_id TEXT,
  ADD COLUMN IF NOT EXISTS source_lock_txid TEXT,
  ADD COLUMN IF NOT EXISTS source_lock_confirmations INTEGER NOT NULL DEFAULT 0 CHECK (source_lock_confirmations >= 0),
  ADD COLUMN IF NOT EXISTS manual_approval_required BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS manual_approved_by UUID REFERENCES app_users(id),
  ADD COLUMN IF NOT EXISTS manual_approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS manual_approval_digest TEXT,
  ADD COLUMN IF NOT EXISTS destination_amount_base_units NUMERIC(78,0) CHECK (destination_amount_base_units IS NULL OR destination_amount_base_units > 0);

-- No transfer can be considered manually approved without a named operator,
-- timestamp and immutable digest of the exact displayed transaction details.
DO $ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'bridge_manual_approval_complete'
      AND conrelid = 'bridge_transfers'::regclass
  ) THEN
    ALTER TABLE bridge_transfers
      ADD CONSTRAINT bridge_manual_approval_complete CHECK (
        (manual_approved_by IS NULL AND manual_approved_at IS NULL AND manual_approval_digest IS NULL)
        OR
        (manual_approved_by IS NOT NULL AND manual_approved_at IS NOT NULL
          AND manual_approval_digest ~ '^[0-9a-f]{64}

CREATE INDEX IF NOT EXISTS bridge_routes_lookup_idx
  ON bridge_transfer_routes(source_network_id, source_asset_id, destination_network_id, status);

CREATE TABLE IF NOT EXISTS bridge_transfer_audit (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_id UUID NOT NULL REFERENCES bridge_transfers(id),
  actor_user_id UUID REFERENCES app_users(id),
  action TEXT NOT NULL CHECK (action IN (
    'created','quote_refreshed','details_presented','manual_approved',
    'source_lock_detected','source_finalized','destination_submitted',
    'destination_confirmed','rejected','paused','manual_review'
  )),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bridge_transfer_audit_transfer_idx
  ON bridge_transfer_audit(transfer_id, created_at);

COMMIT;
)
      );
  END IF;
END $;

CREATE INDEX IF NOT EXISTS bridge_routes_lookup_idx
  ON bridge_transfer_routes(source_network_id, source_asset_id, destination_network_id, status);

CREATE TABLE IF NOT EXISTS bridge_transfer_audit (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_id UUID NOT NULL REFERENCES bridge_transfers(id),
  actor_user_id UUID REFERENCES app_users(id),
  action TEXT NOT NULL CHECK (action IN (
    'created','quote_refreshed','details_presented','manual_approved',
    'source_lock_detected','source_finalized','destination_submitted',
    'destination_confirmed','rejected','paused','manual_review'
  )),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bridge_transfer_audit_transfer_idx
  ON bridge_transfer_audit(transfer_id, created_at);

COMMIT;
