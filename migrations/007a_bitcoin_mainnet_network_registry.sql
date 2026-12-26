-- Register the external Bitcoin Mainnet network before deposit-address
-- migrations reference it. This is configuration only: withdrawals stay disabled.
BEGIN;

INSERT INTO exchange_networks
  (id, display_name, family, chain_id, native_asset_id,
   confirmations_required, deposit_enabled, withdrawal_enabled, bridge_enabled)
VALUES
  ('bitcoin-mainnet', 'Bitcoin Mainnet', 'bitcoin', 'mainnet',
   'bitcoin-mainnet', 6, FALSE, FALSE, FALSE)
ON CONFLICT (id) DO UPDATE
SET display_name = EXCLUDED.display_name,
    family = EXCLUDED.family,
    chain_id = EXCLUDED.chain_id,
    native_asset_id = EXCLUDED.native_asset_id,
    confirmations_required = 6,
    withdrawal_enabled = FALSE,
    bridge_enabled = FALSE;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM exchange_networks
    WHERE id = 'bitcoin-mainnet'
      AND family = 'bitcoin'
      AND chain_id = 'mainnet'
      AND native_asset_id = 'bitcoin-mainnet'
      AND confirmations_required >= 6
      AND withdrawal_enabled = FALSE
      AND bridge_enabled = FALSE
  ) THEN
    RAISE EXCEPTION 'Bitcoin Mainnet network registry is missing or unsafe';
  END IF;
END;
$$;

COMMIT;
