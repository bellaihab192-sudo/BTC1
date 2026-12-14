-- Shared Bitcoin Mainnet platform deposit address.
-- This registry is for chain observation only; it does not identify a customer
-- or authorize automatic account crediting.
CREATE TABLE IF NOT EXISTS platform_deposit_addresses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_id text NOT NULL REFERENCES exchange_assets(id),
  network_id text NOT NULL REFERENCES exchange_networks(id),
  address text NOT NULL,
  script_pub_key text NOT NULL,
  purpose text NOT NULL DEFAULT 'shared_platform_deposit',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','retired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (network_id, address),
  UNIQUE (network_id, script_pub_key)
);

INSERT INTO platform_deposit_addresses
  (asset_id, network_id, address, script_pub_key, purpose, status)
VALUES
  ('bitcoin-mainnet', 'bitcoin-mainnet',
   '1PN1Wm3WyqBjsfWyMBifVihXWBFSaAeKLJ',
   '76a914f54bee458d7380de1d82a6e6a6d9a1e6afe742e288ac',
   'shared_platform_deposit', 'active')
ON CONFLICT (network_id, address) DO UPDATE
SET script_pub_key=EXCLUDED.script_pub_key,
    purpose=EXCLUDED.purpose,
    status='active';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM platform_deposit_addresses
    WHERE network_id='bitcoin-mainnet'
      AND address='1PN1Wm3WyqBjsfWyMBifVihXWBFSaAeKLJ'
      AND script_pub_key='76a914f54bee458d7380de1d82a6e6a6d9a1e6afe742e288ac'
      AND status='active'
  ) THEN
    RAISE EXCEPTION 'Shared Bitcoin Mainnet deposit address registry verification failed';
  END IF;
END;
$$;
