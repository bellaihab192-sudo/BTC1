-- Migration 046: BNB Mainnet deposit evidence for reverse native-BTC conversion.
-- Evidence ledger only. No automatic credit, V31 reserve release, signing, or broadcast.
BEGIN;

CREATE TABLE IF NOT EXISTS bnb_to_native_btc_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
  source_chain_id integer NOT NULL DEFAULT 56 CHECK (source_chain_id=56),
  source_asset_symbol text NOT NULL REFERENCES bnb_mainnet_assets(symbol),
  source_token_address text NOT NULL CHECK (source_token_address ~ '^0x[0-9a-fA-F]{40}$'),
  source_decimals smallint NOT NULL CHECK (source_decimals BETWEEN 0 AND 18),
  source_amount_base_units numeric(78,0) NOT NULL CHECK (source_amount_base_units>0),
  min_source_amount_base_units numeric(78,0) NOT NULL CHECK (
    min_source_amount_base_units>0 AND min_source_amount_base_units<=source_amount_base_units
  ),
  source_custody_address text NOT NULL CHECK (source_custody_address ~ '^0x[0-9a-fA-F]{40}$'),
  source_sender_address text CHECK (source_sender_address IS NULL OR source_sender_address ~ '^0x[0-9a-fA-F]{40}$'),
  source_tx_hash text CHECK (source_tx_hash IS NULL OR source_tx_hash ~ '^0x[0-9a-fA-F]{64}$'),
  source_event_index integer CHECK (source_event_index IS NULL OR source_event_index>=0),
  source_block_number bigint CHECK (source_block_number IS NULL OR source_block_number>0),
  source_block_hash text CHECK (source_block_hash IS NULL OR source_block_hash ~ '^0x[0-9a-fA-F]{64}$'),
  source_confirmations integer NOT NULL DEFAULT 0 CHECK (source_confirmations>=0),
  source_required_confirmations integer NOT NULL DEFAULT 15 CHECK (source_required_confirmations>0),
  target_network_id text NOT NULL CHECK (target_network_id ~ '^[a-z0-9][a-z0-9._-]{1,63}
  target_asset_id text NOT NULL DEFAULT 'btc-native' CHECK (target_asset_id='btc-native'),
  target_address text NOT NULL CHECK (target_address ~ '^btc[0-9a-f]{64}$'),
  quote_amount_satoshis numeric(78,0) NOT NULL CHECK (quote_amount_satoshis>0),
  min_amount_satoshis numeric(78,0) NOT NULL CHECK (
    min_amount_satoshis>0 AND min_amount_satoshis<=quote_amount_satoshis
  ),
  quote_reference jsonb NOT NULL,
  quote_expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'awaiting_source_deposit' CHECK (status IN (
    'awaiting_source_deposit','source_detected','source_confirmed','approval_required',
    'approved','native_withdrawal_created','completed','expired','rejected','reorged','cancelled'
  )),
  approved_by uuid REFERENCES app_users(id) ON DELETE RESTRICT,
  approved_at timestamptz,
  native_withdrawal_id uuid UNIQUE REFERENCES multichain_withdrawal_requests(id) ON DELETE RESTRICT,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(source_chain_id,source_tx_hash,source_event_index),
  CHECK ((source_tx_hash IS NULL)=(source_event_index IS NULL)),
  CHECK ((source_block_number IS NULL)=(source_block_hash IS NULL)),
  CHECK (status NOT IN ('source_detected','source_confirmed','approval_required','approved',
      'native_withdrawal_created','completed','reorged')
    OR (source_tx_hash IS NOT NULL AND source_block_number IS NOT NULL AND source_block_hash IS NOT NULL)),
  CHECK (status NOT IN ('source_confirmed','approval_required','approved','native_withdrawal_created','completed')
    OR source_confirmations>=source_required_confirmations),
  CHECK ((approved_by IS NULL AND approved_at IS NULL) OR (approved_by IS NOT NULL AND approved_at IS NOT NULL)),
  CHECK (status NOT IN ('approved','native_withdrawal_created','completed') OR approved_at IS NOT NULL),
  CHECK (status NOT IN ('native_withdrawal_created','completed') OR native_withdrawal_id IS NOT NULL),
  CHECK (status<>'completed' OR completed_at IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS bnb_to_native_btc_orders_user_idx
  ON bnb_to_native_btc_orders(user_id,created_at DESC);
CREATE INDEX IF NOT EXISTS bnb_to_native_btc_orders_observation_idx
  ON bnb_to_native_btc_orders(status,source_block_number)
  WHERE status IN ('awaiting_source_deposit','source_detected','source_confirmed','reorged');

CREATE TABLE IF NOT EXISTS bnb_to_native_btc_order_events (
  id bigserial PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES bnb_to_native_btc_orders(id) ON DELETE RESTRICT,
  event_type text NOT NULL CHECK (event_type IN (
    'quote_created','source_detected','source_confirmed','source_reorged',
    'approval_recorded','native_withdrawal_linked','native_withdrawal_confirmed',
    'expired','rejected','cancelled'
  )),
  event_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bnb_to_native_btc_order_events_order_idx
  ON bnb_to_native_btc_order_events(order_id,created_at,id);

COMMIT;
),
  target_asset_id text NOT NULL DEFAULT 'btc-native' CHECK (target_asset_id='btc-native'),
  target_address text NOT NULL CHECK (target_address ~ '^btc[0-9a-f]{64}$'),
  quote_amount_satoshis numeric(78,0) NOT NULL CHECK (quote_amount_satoshis>0),
  min_amount_satoshis numeric(78,0) NOT NULL CHECK (
    min_amount_satoshis>0 AND min_amount_satoshis<=quote_amount_satoshis
  ),
  quote_reference jsonb NOT NULL,
  quote_expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'awaiting_source_deposit' CHECK (status IN (
    'awaiting_source_deposit','source_detected','source_confirmed','approval_required',
    'approved','native_withdrawal_created','completed','expired','rejected','reorged','cancelled'
  )),
  approved_by uuid REFERENCES app_users(id) ON DELETE RESTRICT,
  approved_at timestamptz,
  native_withdrawal_id uuid UNIQUE REFERENCES multichain_withdrawal_requests(id) ON DELETE RESTRICT,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(source_chain_id,source_tx_hash,source_event_index),
  CHECK ((source_tx_hash IS NULL)=(source_event_index IS NULL)),
  CHECK ((source_block_number IS NULL)=(source_block_hash IS NULL)),
  CHECK (status NOT IN ('source_detected','source_confirmed','approval_required','approved',
      'native_withdrawal_created','completed','reorged')
    OR (source_tx_hash IS NOT NULL AND source_block_number IS NOT NULL AND source_block_hash IS NOT NULL)),
  CHECK (status NOT IN ('source_confirmed','approval_required','approved','native_withdrawal_created','completed')
    OR source_confirmations>=source_required_confirmations),
  CHECK ((approved_by IS NULL AND approved_at IS NULL) OR (approved_by IS NOT NULL AND approved_at IS NOT NULL)),
  CHECK (status NOT IN ('approved','native_withdrawal_created','completed') OR approved_at IS NOT NULL),
  CHECK (status NOT IN ('native_withdrawal_created','completed') OR native_withdrawal_id IS NOT NULL),
  CHECK (status<>'completed' OR completed_at IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS bnb_to_native_btc_orders_user_idx
  ON bnb_to_native_btc_orders(user_id,created_at DESC);
CREATE INDEX IF NOT EXISTS bnb_to_native_btc_orders_observation_idx
  ON bnb_to_native_btc_orders(status,source_block_number)
  WHERE status IN ('awaiting_source_deposit','source_detected','source_confirmed','reorged');

CREATE TABLE IF NOT EXISTS bnb_to_native_btc_order_events (
  id bigserial PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES bnb_to_native_btc_orders(id) ON DELETE RESTRICT,
  event_type text NOT NULL CHECK (event_type IN (
    'quote_created','source_detected','source_confirmed','source_reorged',
    'approval_recorded','native_withdrawal_linked','native_withdrawal_confirmed',
    'expired','rejected','cancelled'
  )),
  event_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bnb_to_native_btc_order_events_order_idx
  ON bnb_to_native_btc_order_events(order_id,created_at,id);

COMMIT;
