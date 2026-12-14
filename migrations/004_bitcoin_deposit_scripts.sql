-- Bind customer deposit addresses to the exact Bitcoin output script watched by the observer.
-- No addresses or keys are generated here; signing/custody remains a separate audited component.
BEGIN;

ALTER TABLE user_deposit_addresses
  ADD COLUMN IF NOT EXISTS script_pub_key TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.user_deposit_addresses'::regclass
      AND conname = 'user_deposit_addresses_script_pub_key_hex'
  ) THEN
    ALTER TABLE user_deposit_addresses
      ADD CONSTRAINT user_deposit_addresses_script_pub_key_hex
      CHECK (script_pub_key IS NULL OR (length(script_pub_key) > 0 AND script_pub_key ~ '^(?:[0-9a-fA-F]{2})+$'));
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS user_deposit_addresses_active_script_unique
  ON user_deposit_addresses(network_id, lower(script_pub_key))
  WHERE status = 'active' AND script_pub_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS user_deposit_addresses_active_script_lookup_idx
  ON user_deposit_addresses(network_id, lower(script_pub_key))
  WHERE status = 'active' AND script_pub_key IS NOT NULL;

COMMIT;
