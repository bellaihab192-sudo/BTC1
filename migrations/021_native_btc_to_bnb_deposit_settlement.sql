-- Native BTC Mainnet deposit -> BNB Mainnet payout request ledger.
-- Schema only: no signing, minting, token release, swaps, or payouts.
BEGIN;

CREATE TABLE IF NOT EXISTS bnb_mainnet_assets (
  symbol TEXT PRIMARY KEY CHECK (symbol IN ('BTC','BTCB','BNB','WBNB','USDT')),
  chain_id INTEGER NOT NULL DEFAULT 56 CHECK (chain_id = 56),
  token_address TEXT NOT NULL,
  decimals SMALLINT NOT NULL CHECK (decimals BETWEEN 0 AND 18),
  payout_mode TEXT NOT NULL CHECK (payout_mode IN ('erc20','native')),
  verification_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (verification_status IN ('pending','verified','rejected')),
  verified_at TIMESTAMPTZ,
  verification_block BIGINT,
  inventory_verification_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (inventory_verification_status IN ('pending','verified','rejected')),
  inventory_verified_at TIMESTAMPTZ,
  inventory_verified_block BIGINT,
  inventory_holder_address TEXT,
  verified_inventory_base_units NUMERIC(78,0) NOT NULL DEFAULT 0
    CHECK (verified_inventory_base_units >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((symbol = 'BNB' AND payout_mode = 'native') OR
         (symbol <> 'BNB' AND payout_mode = 'erc20')),
  CHECK (verification_status <> 'verified' OR
         (verified_at IS NOT NULL AND verification_block IS NOT NULL))
);

ALTER TABLE bnb_mainnet_assets
  ADD COLUMN IF NOT EXISTS inventory_verification_status TEXT NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS inventory_verified_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS inventory_verified_block BIGINT,
  ADD COLUMN IF NOT EXISTS inventory_holder_address TEXT,
  ADD COLUMN IF NOT EXISTS verified_inventory_base_units NUMERIC(78,0) NOT NULL DEFAULT 0;

DO $
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid='public.bnb_mainnet_assets'::regclass
       AND conname='bnb_mainnet_assets_inventory_verification_check'
  ) THEN
    ALTER TABLE bnb_mainnet_assets
      ADD CONSTRAINT bnb_mainnet_assets_inventory_verification_check
      CHECK (
        inventory_verification_status <> 'verified'
        OR (inventory_verified_at IS NOT NULL
          AND inventory_verified_block IS NOT NULL
          AND inventory_holder_address ~ '^0x[0-9a-fA-F]{40}
 ('BTC','0x5542ba9116f2888615be7be1f082d712896ef047',8,'erc20'),
 ('BTCB','0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c',18,'erc20'),
 ('WBNB','0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',18,'erc20'),
 ('BNB','0x0000000000000000000000000000000000000000',18,'native'),
 ('USDT','0x55d398326f99059fF775485246999027B3197955',18,'erc20')
ON CONFLICT (symbol) DO NOTHING;

CREATE TABLE IF NOT EXISTS native_btc_deposit_addresses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES app_users(id),
  network_id TEXT NOT NULL DEFAULT 'btc-mainnet-v10'
    CHECK (network_id = 'btc-mainnet-v10'),
  address TEXT NOT NULL UNIQUE CHECK (address ~ '^btc[0-9a-f]{64}$'),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','suspended','retired')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(user_id,address)
);

CREATE TABLE IF NOT EXISTS cross_chain_deposit_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES app_users(id),
  source_network_id TEXT NOT NULL DEFAULT 'btc-mainnet-v10'
    CHECK (source_network_id = 'btc-mainnet-v10'),
  source_deposit_address TEXT NOT NULL
    REFERENCES native_btc_deposit_addresses(address),
  source_asset_id TEXT NOT NULL DEFAULT 'btc-native'
    REFERENCES exchange_assets(id),
  source_amount_sats NUMERIC(78,0) NOT NULL
    CHECK (source_amount_sats > 0 AND source_amount_sats <= 200000000000000),
  native_txid TEXT CHECK (native_txid IS NULL OR native_txid ~ '^[0-9a-f]{64}$'),
  native_output_index INTEGER CHECK (native_output_index IS NULL OR native_output_index >= 0),
  native_block_hash TEXT CHECK (native_block_hash IS NULL OR native_block_hash ~ '^[0-9a-f]{64}$'),
  native_block_height BIGINT CHECK (native_block_height IS NULL OR native_block_height > 0),
  native_confirmations INTEGER NOT NULL DEFAULT 0 CHECK (native_confirmations >= 0),
  native_required_confirmations INTEGER NOT NULL CHECK (native_required_confirmations > 0),
  target_symbol TEXT NOT NULL REFERENCES bnb_mainnet_assets(symbol),
  target_chain_id INTEGER NOT NULL DEFAULT 56 CHECK (target_chain_id = 56),
  bnb_recipient TEXT NOT NULL CHECK (bnb_recipient ~ '^0x[0-9a-fA-F]{40}$'),
  quote_amount_out NUMERIC(78,0) NOT NULL CHECK (quote_amount_out > 0),
  min_amount_out NUMERIC(78,0) NOT NULL
    CHECK (min_amount_out > 0 AND min_amount_out <= quote_amount_out),
  quote_block_number BIGINT NOT NULL CHECK (quote_block_number > 0),
  quote_valid_until TIMESTAMPTZ NOT NULL,
  quote_route JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'awaiting_native_deposit'
    CHECK (status IN ('awaiting_native_deposit','native_detected','native_confirmed',
      'settlement_queued','bnb_submitted','completed','expired','rejected',
      'settlement_failed','refund_required','refunded','reorg_detected')),
  manual_approved BOOLEAN NOT NULL DEFAULT FALSE,
  manual_approved_at TIMESTAMPTZ,
  manual_approved_by UUID REFERENCES app_users(id),
  bnb_tx_hash TEXT UNIQUE CHECK (bnb_tx_hash IS NULL OR bnb_tx_hash ~ '^0x[0-9a-fA-F]{64}$'),
  bnb_block_number BIGINT CHECK (bnb_block_number IS NULL OR bnb_block_number > 0),
  bnb_confirmations INTEGER NOT NULL DEFAULT 0 CHECK (bnb_confirmations >= 0),
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(source_network_id,native_txid,native_output_index),
  CHECK ((native_txid IS NULL) = (native_output_index IS NULL)),
  CHECK (status NOT IN ('native_confirmed','settlement_queued','bnb_submitted','completed')
    OR (native_txid IS NOT NULL AND native_block_hash IS NOT NULL
      AND native_block_height IS NOT NULL
      AND native_confirmations >= native_required_confirmations)),
  CHECK (status <> 'bnb_submitted' OR bnb_tx_hash IS NOT NULL),
  CHECK ((manual_approved = FALSE AND manual_approved_at IS NULL AND manual_approved_by IS NULL) OR
         (manual_approved = TRUE AND manual_approved_at IS NOT NULL AND manual_approved_by IS NOT NULL)),
  CHECK (status <> 'completed' OR (bnb_tx_hash IS NOT NULL AND completed_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS cross_chain_deposit_user_created_idx
  ON cross_chain_deposit_orders(user_id,created_at DESC);
CREATE INDEX IF NOT EXISTS cross_chain_deposit_queue_idx
  ON cross_chain_deposit_orders(status,created_at)
  WHERE status IN ('native_confirmed','settlement_queued','bnb_submitted');

CREATE TABLE IF NOT EXISTS cross_chain_settlement_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  deposit_order_id UUID NOT NULL UNIQUE REFERENCES cross_chain_deposit_orders(id),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','leased','submitted','confirmed','retryable','failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_owner TEXT,
  lease_until TIMESTAMPTZ,
  last_error_code TEXT,
  last_error_at TIMESTAMPTZ,
  submitted_tx_hash TEXT UNIQUE
    CHECK (submitted_tx_hash IS NULL OR submitted_tx_hash ~ '^0x[0-9a-fA-F]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((status = 'leased') = (lease_owner IS NOT NULL AND lease_until IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS cross_chain_settlement_claim_idx
  ON cross_chain_settlement_jobs(status,created_at)
  WHERE status IN ('queued','retryable');

CREATE TABLE IF NOT EXISTS cross_chain_deposit_events (
  id BIGSERIAL PRIMARY KEY,
  deposit_order_id UUID NOT NULL REFERENCES cross_chain_deposit_orders(id),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'quote_created','native_detected','native_confirmed','settlement_queued',
    'bnb_submitted','bnb_confirmed','expired','rejected','settlement_failed',
    'refund_required','refunded','reorg_detected','manual_approved')),
  event_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cross_chain_deposit_events_order_idx
  ON cross_chain_deposit_events(deposit_order_id,created_at);

COMMIT;

          AND verified_inventory_base_units > 0)
      );
  END IF;
END;
$;

INSERT INTO bnb_mainnet_assets(symbol, token_address, decimals, payout_mode) VALUES
 ('BTC','0x5542ba9116f2888615be7be1f082d712896ef047',8,'erc20'),
 ('BTCB','0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c',18,'erc20'),
 ('WBNB','0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',18,'erc20'),
 ('BNB','0x0000000000000000000000000000000000000000',18,'native'),
 ('USDT','0x55d398326f99059fF775485246999027B3197955',18,'erc20')
ON CONFLICT (symbol) DO NOTHING;

CREATE TABLE IF NOT EXISTS native_btc_deposit_addresses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES app_users(id),
  network_id TEXT NOT NULL DEFAULT 'btc-mainnet-v10'
    CHECK (network_id = 'btc-mainnet-v10'),
  address TEXT NOT NULL UNIQUE CHECK (address ~ '^btc[0-9a-f]{64}$'),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','suspended','retired')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(user_id,address)
);

CREATE TABLE IF NOT EXISTS cross_chain_deposit_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES app_users(id),
  source_network_id TEXT NOT NULL DEFAULT 'btc-mainnet-v10'
    CHECK (source_network_id = 'btc-mainnet-v10'),
  source_deposit_address TEXT NOT NULL
    REFERENCES native_btc_deposit_addresses(address),
  source_asset_id TEXT NOT NULL DEFAULT 'btc-native'
    REFERENCES exchange_assets(id),
  source_amount_sats NUMERIC(78,0) NOT NULL
    CHECK (source_amount_sats > 0 AND source_amount_sats <= 200000000000000),
  native_txid TEXT CHECK (native_txid IS NULL OR native_txid ~ '^[0-9a-f]{64}$'),
  native_output_index INTEGER CHECK (native_output_index IS NULL OR native_output_index >= 0),
  native_block_hash TEXT CHECK (native_block_hash IS NULL OR native_block_hash ~ '^[0-9a-f]{64}$'),
  native_block_height BIGINT CHECK (native_block_height IS NULL OR native_block_height > 0),
  native_confirmations INTEGER NOT NULL DEFAULT 0 CHECK (native_confirmations >= 0),
  native_required_confirmations INTEGER NOT NULL CHECK (native_required_confirmations > 0),
  target_symbol TEXT NOT NULL REFERENCES bnb_mainnet_assets(symbol),
  target_chain_id INTEGER NOT NULL DEFAULT 56 CHECK (target_chain_id = 56),
  bnb_recipient TEXT NOT NULL CHECK (bnb_recipient ~ '^0x[0-9a-fA-F]{40}$'),
  quote_amount_out NUMERIC(78,0) NOT NULL CHECK (quote_amount_out > 0),
  min_amount_out NUMERIC(78,0) NOT NULL
    CHECK (min_amount_out > 0 AND min_amount_out <= quote_amount_out),
  quote_block_number BIGINT NOT NULL CHECK (quote_block_number > 0),
  quote_valid_until TIMESTAMPTZ NOT NULL,
  quote_route JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'awaiting_native_deposit'
    CHECK (status IN ('awaiting_native_deposit','native_detected','native_confirmed',
      'settlement_queued','bnb_submitted','completed','expired','rejected',
      'settlement_failed','refund_required','refunded','reorg_detected')),
  manual_approved BOOLEAN NOT NULL DEFAULT FALSE,
  manual_approved_at TIMESTAMPTZ,
  manual_approved_by UUID REFERENCES app_users(id),
  bnb_tx_hash TEXT UNIQUE CHECK (bnb_tx_hash IS NULL OR bnb_tx_hash ~ '^0x[0-9a-fA-F]{64}$'),
  bnb_block_number BIGINT CHECK (bnb_block_number IS NULL OR bnb_block_number > 0),
  bnb_confirmations INTEGER NOT NULL DEFAULT 0 CHECK (bnb_confirmations >= 0),
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(source_network_id,native_txid,native_output_index),
  CHECK ((native_txid IS NULL) = (native_output_index IS NULL)),
  CHECK (status NOT IN ('native_confirmed','settlement_queued','bnb_submitted','completed')
    OR (native_txid IS NOT NULL AND native_block_hash IS NOT NULL
      AND native_block_height IS NOT NULL
      AND native_confirmations >= native_required_confirmations)),
  CHECK (status <> 'bnb_submitted' OR bnb_tx_hash IS NOT NULL),
  CHECK ((manual_approved = FALSE AND manual_approved_at IS NULL AND manual_approved_by IS NULL) OR
         (manual_approved = TRUE AND manual_approved_at IS NOT NULL AND manual_approved_by IS NOT NULL)),
  CHECK (status <> 'completed' OR (bnb_tx_hash IS NOT NULL AND completed_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS cross_chain_deposit_user_created_idx
  ON cross_chain_deposit_orders(user_id,created_at DESC);
CREATE INDEX IF NOT EXISTS cross_chain_deposit_queue_idx
  ON cross_chain_deposit_orders(status,created_at)
  WHERE status IN ('native_confirmed','settlement_queued','bnb_submitted');

CREATE TABLE IF NOT EXISTS cross_chain_settlement_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  deposit_order_id UUID NOT NULL UNIQUE REFERENCES cross_chain_deposit_orders(id),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','leased','submitted','confirmed','retryable','failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_owner TEXT,
  lease_until TIMESTAMPTZ,
  last_error_code TEXT,
  last_error_at TIMESTAMPTZ,
  submitted_tx_hash TEXT UNIQUE
    CHECK (submitted_tx_hash IS NULL OR submitted_tx_hash ~ '^0x[0-9a-fA-F]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((status = 'leased') = (lease_owner IS NOT NULL AND lease_until IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS cross_chain_settlement_claim_idx
  ON cross_chain_settlement_jobs(status,created_at)
  WHERE status IN ('queued','retryable');

CREATE TABLE IF NOT EXISTS cross_chain_deposit_events (
  id BIGSERIAL PRIMARY KEY,
  deposit_order_id UUID NOT NULL REFERENCES cross_chain_deposit_orders(id),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'quote_created','native_detected','native_confirmed','settlement_queued',
    'bnb_submitted','bnb_confirmed','expired','rejected','settlement_failed',
    'refund_required','refunded','reorg_detected','manual_approved')),
  event_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cross_chain_deposit_events_order_idx
  ON cross_chain_deposit_events(deposit_order_id,created_at);

COMMIT;
