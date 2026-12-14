BEGIN;

-- A payout destination is a customer instruction, not proof of mining income,
-- BTC ownership, or a completed payment. Actual payouts require funded BTC UTXOs,
-- a separately authorized signer, and a broadcast/confirmation worker.
CREATE TABLE IF NOT EXISTS bitcoin_mainnet_mining_payout_addresses (
  user_id UUID PRIMARY KEY REFERENCES app_users(id) ON DELETE CASCADE,
  address TEXT NOT NULL UNIQUE,
  address_type TEXT NOT NULL CHECK (address_type IN ('legacy','p2sh','segwit','p2tr')),
  script_pub_key TEXT NOT NULL CHECK (script_pub_key ~ '^([0-9a-f]{2})+),
  network_id TEXT NOT NULL DEFAULT 'bitcoin-mainnet' CHECK (network_id = 'bitcoin-mainnet'),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMIT;
),
  network_id TEXT NOT NULL DEFAULT 'bitcoin-mainnet' CHECK (network_id = 'bitcoin-mainnet'),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMIT;
