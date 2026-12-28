-- Enforce the Bitcoin Mainnet reserve maturity policy at the database boundary.
-- A worker-side minconf is not sufficient: all callers must reserve only
-- active, proof-verified, unspent UTXOs with at least six confirmations.
BEGIN;

-- Canonical Bitcoin Mainnet registry identity: the network's native asset is btc-native.
-- Keep all external movement disabled until the audited worker and custody adapter are released.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM exchange_assets
     WHERE id = 'btc-native' AND symbol = 'BTC' AND decimals = 8 AND is_native = TRUE
  ) THEN
    RAISE EXCEPTION 'canonical native BTC asset btc-native is not registered';
  END IF;
END;
$$;

INSERT INTO exchange_networks
  (id, display_name, family, chain_id, native_asset_id, confirmations_required,
   deposit_enabled, withdrawal_enabled, bridge_enabled)
VALUES
  ('bitcoin-mainnet', 'Bitcoin Mainnet', 'bitcoin', 'mainnet', 'btc-native', 6,
   FALSE, FALSE, FALSE)
ON CONFLICT (id) DO UPDATE
  SET display_name = EXCLUDED.display_name,
      family = EXCLUDED.family,
      chain_id = EXCLUDED.chain_id,
      native_asset_id = EXCLUDED.native_asset_id,
      confirmations_required = 6,
      deposit_enabled = FALSE,
      withdrawal_enabled = FALSE,
      bridge_enabled = FALSE;

CREATE OR REPLACE FUNCTION enforce_bitcoin_mainnet_withdrawal_utxo_maturity()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_confirmations integer;
  v_proof_verified boolean;
  v_utxo_status text;
  v_spent_by_txid text;
  v_address_status text;
BEGIN
  IF NEW.status <> 'reserved' THEN
    RETURN NEW;
  END IF;

  SELECT u.confirmations, u.proof_verified, u.status, u.spent_by_txid, a.status
    INTO v_confirmations, v_proof_verified, v_utxo_status, v_spent_by_txid, v_address_status
    FROM bitcoin_mainnet_reserve_utxos u
    JOIN bitcoin_mainnet_reserve_addresses a ON a.id = u.reserve_address_id
   WHERE u.txid = NEW.txid
     AND u.output_index = NEW.output_index
   FOR UPDATE OF u;

  IF NOT FOUND
     OR v_address_status IS DISTINCT FROM 'active'
     OR v_utxo_status IS DISTINCT FROM 'confirmed_unspent'
     OR v_proof_verified IS DISTINCT FROM TRUE
     OR v_spent_by_txid IS NOT NULL
     OR COALESCE(v_confirmations, 0) < 6 THEN
    RAISE EXCEPTION
      'Bitcoin Mainnet withdrawal input must be active, proof-verified, unspent, and have at least six confirmations'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS bitcoin_mainnet_withdrawal_utxo_maturity_guard
  ON bitcoin_mainnet_withdrawal_utxo_reservations;

CREATE TRIGGER bitcoin_mainnet_withdrawal_utxo_maturity_guard
BEFORE INSERT OR UPDATE OF status
ON bitcoin_mainnet_withdrawal_utxo_reservations
FOR EACH ROW
EXECUTE FUNCTION enforce_bitcoin_mainnet_withdrawal_utxo_maturity();

COMMIT;
