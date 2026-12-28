-- Bitcoin Mainnet withdrawal settlement primitives.
-- Approval, user-ledger locking, and reserve-UTXO locking are one PostgreSQL transaction.
-- Signed transaction bytes and their locally-derived TXID are persisted before broadcast.
-- This migration does not enable a worker or broadcast by itself.

BEGIN;

CREATE TABLE IF NOT EXISTS bitcoin_mainnet_withdrawal_utxo_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  withdrawal_id uuid NOT NULL REFERENCES multichain_withdrawal_requests(id),
  txid text NOT NULL,
  output_index bigint NOT NULL,
  amount_satoshis bigint NOT NULL CHECK (amount_satoshis > 0),
  status text NOT NULL DEFAULT 'reserved'
    CHECK (status IN ('reserved','spent','released','reorged')),
  reserved_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (txid, output_index)
    REFERENCES bitcoin_mainnet_reserve_utxos(txid, output_index),
  UNIQUE (withdrawal_id, txid, output_index)
);
CREATE UNIQUE INDEX IF NOT EXISTS bitcoin_mainnet_one_active_reservation_per_utxo
  ON bitcoin_mainnet_withdrawal_utxo_reservations(txid, output_index)
  WHERE status IN ('reserved','spent');

CREATE TABLE IF NOT EXISTS bitcoin_mainnet_withdrawal_executions (
  withdrawal_id uuid PRIMARY KEY REFERENCES multichain_withdrawal_requests(id),
  signed_raw_tx_hex text,
  expected_txid text CHECK (expected_txid IS NULL OR expected_txid ~ '^[0-9a-f]{64}$'),
  observed_txid text CHECK (observed_txid IS NULL OR observed_txid ~ '^[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'approved'
    CHECK (status IN ('approved','signed_persisted','broadcast','confirming','confirmed','reorged','failed')),
  confirmations integer NOT NULL DEFAULT 0 CHECK (confirmations >= 0),
  block_hash text CHECK (block_hash IS NULL OR block_hash ~ '^[0-9a-f]{64}$'),
  block_height bigint CHECK (block_height IS NULL OR block_height >= 0),
  last_observed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status NOT IN ('signed_persisted','broadcast','confirming','confirmed','reorged')
         OR (signed_raw_tx_hex IS NOT NULL AND expected_txid IS NOT NULL)),
  CHECK (status NOT IN ('broadcast','confirming','confirmed','reorged')
         OR observed_txid IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS bitcoin_mainnet_expected_withdrawal_txid_unique
  ON bitcoin_mainnet_withdrawal_executions(expected_txid)
  WHERE expected_txid IS NOT NULL;

-- Atomic approval:
-- 1) serializes the withdrawal request;
-- 2) locks the user's available/locked BTC ledger accounts;
-- 3) verifies spendable user balance;
-- 4) locks enough verified reserve UTXOs using SKIP LOCKED;
-- 5) posts a balanced available -> locked ledger journal;
-- 6) records approval and audit evidence.
CREATE OR REPLACE FUNCTION approve_bitcoin_mainnet_withdrawal(
  p_withdrawal_id uuid,
  p_reviewer_id uuid,
  p_review_note text DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  w multichain_withdrawal_requests%ROWTYPE;
  available_account uuid;
  locked_account uuid;
  available_balance numeric(78,0);
  required_sats numeric(78,0);
  selected_sats numeric(78,0) := 0;
  u record;
  journal_id uuid := gen_random_uuid();
BEGIN
  SELECT * INTO w
    FROM multichain_withdrawal_requests
   WHERE id = p_withdrawal_id
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'withdrawal not found'; END IF;
  IF w.network_id <> 'bitcoin-mainnet' OR w.asset_id <> 'btc-native' THEN
    RAISE EXCEPTION 'withdrawal is not a BTC Bitcoin Mainnet request';
  END IF;
  IF w.status NOT IN ('requested','reviewing') THEN
    RAISE EXCEPTION 'withdrawal is not awaiting approval (status=%)', w.status;
  END IF;
  IF w.reviewed_by IS NOT NULL AND w.reviewed_by <> p_reviewer_id THEN
    RAISE EXCEPTION 'withdrawal already has a different reviewer';
  END IF;

  required_sats := w.amount_base_units + w.fee_base_units;
  SELECT id INTO available_account
    FROM ledger_accounts
   WHERE owner_user_id = w.user_id AND asset_id = w.asset_id
     AND account_type = 'user_available'
   FOR UPDATE;
  SELECT id INTO locked_account
    FROM ledger_accounts
   WHERE owner_user_id = w.user_id AND asset_id = w.asset_id
     AND account_type = 'user_locked'
   FOR UPDATE;
  IF available_account IS NULL OR locked_account IS NULL THEN
    RAISE EXCEPTION 'user BTC available/locked ledger accounts are missing';
  END IF;

  SELECT COALESCE(sum(amount_base_units),0) INTO available_balance
    FROM ledger_postings
   WHERE account_id = available_account AND asset_key = w.asset_id;
  IF available_balance < required_sats THEN
    RAISE EXCEPTION 'insufficient available BTC balance: have %, need %', available_balance, required_sats;
  END IF;

  FOR u IN
    SELECT r.txid, r.output_index, r.amount_satoshis
      FROM bitcoin_mainnet_reserve_utxos r
     WHERE r.status = 'confirmed_unspent'
       AND r.proof_verified = true
       AND r.confirmations >= 1
       AND r.spent_by_txid IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM bitcoin_mainnet_withdrawal_utxo_reservations x
          WHERE x.txid = r.txid AND x.output_index = r.output_index
            AND x.status IN ('reserved','spent')
       )
     ORDER BY r.amount_satoshis, r.txid, r.output_index
     FOR UPDATE OF r SKIP LOCKED
  LOOP
    INSERT INTO bitcoin_mainnet_withdrawal_utxo_reservations
      (withdrawal_id, txid, output_index, amount_satoshis)
    VALUES (w.id, u.txid, u.output_index, u.amount_satoshis);
    selected_sats := selected_sats + u.amount_satoshis;
    EXIT WHEN selected_sats >= required_sats;
  END LOOP;

  IF selected_sats < required_sats THEN
    RAISE EXCEPTION 'insufficient verified unreserved reserve UTXOs: have %, need %', selected_sats, required_sats;
  END IF;

  INSERT INTO ledger_journals(id, reference_type, reference_id, status)
  VALUES (journal_id, 'bitcoin_mainnet_withdrawal_reservation', w.id, 'pending');
  INSERT INTO ledger_postings(id, journal_id, account_id, asset_key, amount_base_units)
  VALUES
    (gen_random_uuid(), journal_id, available_account, w.asset_id, -required_sats),
    (gen_random_uuid(), journal_id, locked_account, w.asset_id, required_sats);
  UPDATE ledger_journals SET status = 'posted' WHERE id = journal_id;

  INSERT INTO bitcoin_mainnet_withdrawal_executions(withdrawal_id, status)
  VALUES (w.id, 'approved')
  ON CONFLICT (withdrawal_id) DO NOTHING;

  UPDATE multichain_withdrawal_requests
     SET status = 'approved',
         reviewed_by = p_reviewer_id,
         review_note = p_review_note,
         ledger_journal_id = journal_id,
         updated_at = now()
   WHERE id = w.id;

  INSERT INTO custody_audit_events(actor_user_id, subject_type, subject_id, action, outcome, details)
  VALUES (p_reviewer_id, 'withdrawal', w.id::text, 'bitcoin_mainnet_atomic_approval',
          'completed',
          jsonb_build_object('asset_id',w.asset_id,'amount_satoshis',w.amount_base_units,
                             'fee_satoshis',w.fee_base_units,'reserved_utxo_satoshis',selected_sats,
                             'ledger_journal_id',journal_id));
  RETURN journal_id;
END;
$$;

-- Persist signed bytes and the TXID derived locally from those bytes BEFORE calling
-- sendrawtransaction. This makes retries/recovery deterministic and idempotent.
CREATE OR REPLACE FUNCTION persist_bitcoin_mainnet_signed_withdrawal(
  p_withdrawal_id uuid,
  p_signed_raw_tx_hex text,
  p_expected_txid text
) RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE e bitcoin_mainnet_withdrawal_executions%ROWTYPE;
BEGIN
  IF p_signed_raw_tx_hex IS NULL OR p_signed_raw_tx_hex !~ '^(02|03|04|05|06|07|08|09|0a|0b|0c|0d|0e|0f|10|11|12|13|14|15|16|17|18|19|1a|1b|1c|1d|1e|1f|20|21|22|23|24|25|26|27|28|29|2a|2b|2c|2d|2e|2f|30|31|32|33|34|35|36|37|38|39|3a|3b|3c|3d|3e|3f|40|41|42|43|44|45|46|47|48|49|4a|4b|4c|4d|4e|4f|50|51|52|53|54|55|56|57|58|59|5a|5b|5c|5d|5e|5f|60|61|62|63|64|65|66|67|68|69|6a|6b|6c|6d|6e|6f|70|71|72|73|74|75|76|77|78|79|7a|7b|7c|7d|7e|7f|80|81|82|83|84|85|86|87|88|89|8a|8b|8c|8d|8e|8f|90|91|92|93|94|95|96|97|98|99|9a|9b|9c|9d|9e|9f|a0|a1|a2|a3|a4|a5|a6|a7|a8|a9|aa|ab|ac|ad|ae|af|b0|b1|b2|b3|b4|b5|b6|b7|b8|b9|ba|bb|bc|bd|be|bf|c0|c1|c2|c3|c4|c5|c6|c7|c8|c9|ca|cb|cc|cd|ce|cf|d0|d1|d2|d3|d4|d5|d6|d7|d8|d9|da|db|dc|dd|de|df|e0|e1|e2|e3|e4|e5|e6|e7|e8|e9|ea|eb|ec|ed|ee|ef|f0|f1|f2|f3|f4|f5|f6|f7|f8|f9|fa|fb|fc|fd|fe|ff|00|01){2,}$' THEN
    RAISE EXCEPTION 'signed raw transaction must be even-length hexadecimal';
  END IF;
  IF p_expected_txid IS NULL OR p_expected_txid !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'expected txid must be 64 lowercase hexadecimal characters';
  END IF;
  SELECT * INTO e FROM bitcoin_mainnet_withdrawal_executions
   WHERE withdrawal_id = p_withdrawal_id FOR UPDATE;
  IF NOT FOUND OR e.status NOT IN ('approved','signed_persisted') THEN
    RAISE EXCEPTION 'withdrawal is not approved for signing';
  END IF;
  IF e.expected_txid IS NOT NULL AND
     (e.expected_txid <> p_expected_txid OR e.signed_raw_tx_hex <> p_signed_raw_tx_hex) THEN
    RAISE EXCEPTION 'signed transaction differs from previously persisted execution';
  END IF;
  UPDATE bitcoin_mainnet_withdrawal_executions
     SET signed_raw_tx_hex = p_signed_raw_tx_hex,
         expected_txid = p_expected_txid,
         status = 'signed_persisted',
         updated_at = now()
   WHERE withdrawal_id = p_withdrawal_id;
  UPDATE multichain_withdrawal_requests
     SET status = 'broadcasting', updated_at = now()
   WHERE id = p_withdrawal_id AND status = 'approved';
END;
$$;

-- Call only after sendrawtransaction returns the same TXID. The TXID is already
-- durably stored by persist_bitcoin_mainnet_signed_withdrawal.
CREATE OR REPLACE FUNCTION mark_bitcoin_mainnet_withdrawal_broadcast(
  p_withdrawal_id uuid,
  p_rpc_txid text
) RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE e bitcoin_mainnet_withdrawal_executions%ROWTYPE;
BEGIN
  IF p_rpc_txid IS NULL OR p_rpc_txid !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'RPC txid must be 64 lowercase hexadecimal characters';
  END IF;
  SELECT * INTO e FROM bitcoin_mainnet_withdrawal_executions
   WHERE withdrawal_id = p_withdrawal_id FOR UPDATE;
  IF NOT FOUND OR e.status NOT IN ('signed_persisted','broadcast','confirming') THEN
    RAISE EXCEPTION 'signed transaction is not ready for broadcast acknowledgement';
  END IF;
  IF e.expected_txid <> p_rpc_txid THEN
    RAISE EXCEPTION 'RPC TXID differs from persisted signed transaction TXID';
  END IF;
  UPDATE bitcoin_mainnet_withdrawal_executions
     SET observed_txid = p_rpc_txid, status = 'broadcast', updated_at = now()
   WHERE withdrawal_id = p_withdrawal_id;
  UPDATE multichain_withdrawal_requests
     SET status = 'broadcast', txid = p_rpc_txid, broadcast_at = COALESCE(broadcast_at,now()), updated_at = now()
   WHERE id = p_withdrawal_id;
  UPDATE bitcoin_mainnet_withdrawal_utxo_reservations
     SET status = 'spent', updated_at = now()
   WHERE withdrawal_id = p_withdrawal_id AND status = 'reserved';
  UPDATE bitcoin_mainnet_reserve_utxos r
     SET status = 'spent', spent_by_txid = p_rpc_txid, last_verified_at = now()
    FROM bitcoin_mainnet_withdrawal_utxo_reservations x
   WHERE x.withdrawal_id = p_withdrawal_id AND x.txid = r.txid
     AND x.output_index = r.output_index AND x.status = 'spent';
END;
$$;

-- Confirmation observer. canonical=false or confirmations=0 records a reorg and
-- never marks the withdrawal confirmed. A canonical block meeting the network
-- threshold is required for final confirmation.
CREATE OR REPLACE FUNCTION observe_bitcoin_mainnet_withdrawal(
  p_txid text,
  p_confirmations integer,
  p_block_hash text,
  p_block_height bigint,
  p_canonical boolean
) RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE e bitcoin_mainnet_withdrawal_executions%ROWTYPE;
DECLARE w multichain_withdrawal_requests%ROWTYPE;
DECLARE required_conf integer;
DECLARE new_state text;
BEGIN
  IF p_txid IS NULL OR p_txid !~ '^[0-9a-f]{64}$' OR p_confirmations < 0 THEN
    RAISE EXCEPTION 'invalid Bitcoin transaction observation';
  END IF;
  SELECT * INTO e FROM bitcoin_mainnet_withdrawal_executions
   WHERE observed_txid = p_txid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown Bitcoin Mainnet withdrawal TXID'; END IF;
  SELECT * INTO w FROM multichain_withdrawal_requests
   WHERE id = e.withdrawal_id FOR UPDATE;
  SELECT confirmations_required INTO required_conf
    FROM exchange_networks WHERE id = w.network_id;
  IF required_conf IS NULL THEN RAISE EXCEPTION 'Bitcoin Mainnet confirmation policy is missing'; END IF;

  IF NOT p_canonical OR p_confirmations = 0 THEN
    new_state := 'reorged';
    UPDATE bitcoin_mainnet_withdrawal_executions
       SET status = 'reorged', confirmations = 0, block_hash = NULL,
           block_height = NULL, last_observed_at = now(), updated_at = now()
     WHERE withdrawal_id = e.withdrawal_id;
    UPDATE multichain_withdrawal_requests
       SET status = 'broadcast', confirmed_at = NULL, updated_at = now()
     WHERE id = e.withdrawal_id AND status = 'confirmed';
    UPDATE bitcoin_mainnet_withdrawal_utxo_reservations
       SET status = 'reorged', updated_at = now()
     WHERE withdrawal_id = e.withdrawal_id AND status = 'spent';
  ELSE
    new_state := CASE WHEN p_confirmations >= required_conf THEN 'confirmed' ELSE 'confirming' END;
    UPDATE bitcoin_mainnet_withdrawal_executions
       SET status = new_state, confirmations = p_confirmations,
           block_hash = p_block_hash, block_height = p_block_height,
           last_observed_at = now(), updated_at = now()
     WHERE withdrawal_id = e.withdrawal_id;
    UPDATE multichain_withdrawal_requests
       SET status = new_state, confirmed_at = CASE WHEN new_state='confirmed' THEN now() ELSE NULL END,
           updated_at = now()
     WHERE id = e.withdrawal_id AND status IN ('broadcast','confirmed');
  END IF;
  INSERT INTO custody_audit_events(subject_type, subject_id, action, outcome, details)
  VALUES ('withdrawal', e.withdrawal_id::text, 'bitcoin_mainnet_confirmation_observation',
          CASE WHEN new_state='confirmed' THEN 'completed' ELSE 'deferred' END,
          jsonb_build_object('txid',p_txid,'confirmations',p_confirmations,
                             'canonical',p_canonical,'state',new_state,
                             'block_hash',p_block_hash,'block_height',p_block_height));
  RETURN new_state;
END;
$$;

COMMIT;
