-- Migration 035: bank-card issuance records and account linkage.
-- Sensitive cardholder data (PAN, CVV, PIN, magnetic-stripe data) must never
-- be stored here. The issuer owns those values; this schema stores provider
-- references, masked display metadata, lifecycle, authorizations and webhooks.
BEGIN;

CREATE TABLE IF NOT EXISTS bank_card_programs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  provider_program_id text,
  program_name text NOT NULL,
  card_currency char(3) NOT NULL CHECK (card_currency ~ '^[A-Z]{3}$'),
  status text NOT NULL DEFAULT 'pending_provider_approval'
    CHECK (status IN ('draft','pending_provider_approval','active','suspended','closed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_program_id)
);

CREATE TABLE IF NOT EXISTS bank_card_issuance_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_users(id),
  program_id uuid NOT NULL REFERENCES bank_card_programs(id),
  funding_account_id uuid NOT NULL,
  funding_asset_id text NOT NULL,
  card_type text NOT NULL CHECK (card_type IN ('virtual','physical')),
  cardholder_name text NOT NULL,
  idempotency_key text NOT NULL,
  provider_request_id text,
  status text NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested','submitted','pending_provider','issued','declined','failed','cancelled')),
  failure_code text,
  failure_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key),
  FOREIGN KEY (funding_account_id, funding_asset_id)
    REFERENCES ledger_accounts(id, asset_id)
);

CREATE TABLE IF NOT EXISTS bank_cards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issuance_request_id uuid UNIQUE REFERENCES bank_card_issuance_requests(id),
  program_id uuid NOT NULL REFERENCES bank_card_programs(id),
  user_id uuid NOT NULL REFERENCES app_users(id),
  funding_account_id uuid NOT NULL,
  funding_asset_id text NOT NULL,
  provider text NOT NULL,
  provider_card_id text,
  card_type text NOT NULL CHECK (card_type IN ('virtual','physical')),
  status text NOT NULL DEFAULT 'pending_provider'
    CHECK (status IN ('pending_provider','active','frozen','terminated','declined','failed')),
  cardholder_name text NOT NULL,
  brand text,
  last4 char(4) CHECK (last4 IS NULL OR last4 ~ '^[0-9]{4}$'),
  expiry_month smallint CHECK (expiry_month IS NULL OR expiry_month BETWEEN 1 AND 12),
  expiry_year smallint CHECK (expiry_year IS NULL OR expiry_year BETWEEN 2020 AND 2200),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  provider_token_reference text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_card_id),
  FOREIGN KEY (funding_account_id, funding_asset_id)
    REFERENCES ledger_accounts(id, asset_id)
);

CREATE TABLE IF NOT EXISTS bank_card_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  card_id uuid NOT NULL REFERENCES bank_cards(id),
  provider text NOT NULL,
  provider_transaction_id text NOT NULL,
  transaction_type text NOT NULL
    CHECK (transaction_type IN ('authorization','capture','refund','reversal','cash_withdrawal')),
  status text NOT NULL
    CHECK (status IN ('pending','authorized','declined','settled','reversed','failed')),
  amount_minor_units numeric(78,0) NOT NULL CHECK (amount_minor_units > 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  merchant_name text,
  merchant_category_code text,
  authorization_code text,
  occurred_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_transaction_id)
);

CREATE TABLE IF NOT EXISTS bank_card_provider_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  provider_event_id text NOT NULL,
  event_type text NOT NULL,
  payload_sha256 char(64) NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
  processing_status text NOT NULL DEFAULT 'received'
    CHECK (processing_status IN ('received','processing','processed','ignored','failed')),
  error_code text,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  UNIQUE (provider, provider_event_id)
);

CREATE INDEX IF NOT EXISTS bank_cards_user_status_idx
  ON bank_cards(user_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS bank_card_transactions_card_time_idx
  ON bank_card_transactions(card_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS bank_card_provider_events_status_idx
  ON bank_card_provider_events(processing_status, received_at);

CREATE OR REPLACE FUNCTION enforce_bank_card_funding_account_owner()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  account_owner uuid;
  account_type text;
BEGIN
  SELECT owner_user_id, ledger_accounts.account_type
    INTO account_owner, account_type
    FROM ledger_accounts
   WHERE id = NEW.funding_account_id
     AND asset_id = NEW.funding_asset_id;
  IF account_owner IS DISTINCT FROM NEW.user_id OR account_type IS DISTINCT FROM 'user_available' THEN
    RAISE EXCEPTION 'bank card funding account must be the same user''s available ledger account'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS bank_card_issuance_account_owner_guard ON bank_card_issuance_requests;
CREATE TRIGGER bank_card_issuance_account_owner_guard
BEFORE INSERT OR UPDATE OF user_id, funding_account_id, funding_asset_id
ON bank_card_issuance_requests
FOR EACH ROW EXECUTE FUNCTION enforce_bank_card_funding_account_owner();

DROP TRIGGER IF EXISTS bank_cards_account_owner_guard ON bank_cards;
CREATE TRIGGER bank_cards_account_owner_guard
BEFORE INSERT OR UPDATE OF user_id, funding_account_id, funding_asset_id
ON bank_cards
FOR EACH ROW EXECUTE FUNCTION enforce_bank_card_funding_account_owner();

COMMIT;
