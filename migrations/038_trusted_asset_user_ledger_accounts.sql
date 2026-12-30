-- Migration 038: create zero-balance user ledger accounts for trusted assets.
-- Accounts are containers only; this migration posts no credits or debits.
BEGIN;

CREATE OR REPLACE FUNCTION ensure_trusted_asset_accounts_for_user()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO ledger_accounts (owner_user_id, asset_id, account_type)
  SELECT NEW.id, asset.asset_id, account_kind.account_type
    FROM trusted_assets AS asset
    CROSS JOIN (VALUES ('user_available'), ('user_locked')) AS account_kind(account_type)
   WHERE asset.trust_status='trusted'
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION ensure_user_accounts_for_trusted_asset()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.trust_status='trusted' THEN
    INSERT INTO ledger_accounts (owner_user_id, asset_id, account_type)
    SELECT user_row.id, NEW.asset_id, account_kind.account_type
      FROM app_users AS user_row
      CROSS JOIN (VALUES ('user_available'), ('user_locked')) AS account_kind(account_type)
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS app_users_trusted_asset_accounts ON app_users;
CREATE TRIGGER app_users_trusted_asset_accounts
AFTER INSERT ON app_users
FOR EACH ROW EXECUTE FUNCTION ensure_trusted_asset_accounts_for_user();

DROP TRIGGER IF EXISTS trusted_asset_user_accounts ON trusted_assets;
CREATE TRIGGER trusted_asset_user_accounts
AFTER INSERT OR UPDATE OF trust_status ON trusted_assets
FOR EACH ROW EXECUTE FUNCTION ensure_user_accounts_for_trusted_asset();

-- Backfill zero-balance account containers for current users and trusted assets.
INSERT INTO ledger_accounts (owner_user_id, asset_id, account_type)
SELECT user_row.id, asset.asset_id, account_kind.account_type
  FROM app_users AS user_row
 CROSS JOIN trusted_assets AS asset
 CROSS JOIN (VALUES ('user_available'), ('user_locked')) AS account_kind(account_type)
 WHERE asset.trust_status='trusted'
ON CONFLICT DO NOTHING;

COMMIT;
