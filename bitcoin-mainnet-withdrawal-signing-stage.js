import { address as btcAddress, Transaction, networks } from "bitcoinjs-lib";

const TXID_RE = /^[0-9a-f]{64}$/;
const HEX_RE = /^(?:[0-9a-f]{2})+$/i;

function asBigInt(value, label) {
  const text = String(value);
  if (!/^(0|[1-9][0-9]*)$/.test(text)) throw new Error(`invalid ${label}`);
  return BigInt(text);
}

function normalizeOutpoint(txid, vout) {
  if (!TXID_RE.test(txid) || !Number.isSafeInteger(Number(vout)) || Number(vout) < 0) {
    throw new Error("invalid reserved Bitcoin Mainnet outpoint");
  }
  return `${txid}:${Number(vout)}`;
}

function outputScript(address) {
  try {
    return btcAddress.toOutputScript(address, networks.bitcoin).toString("hex");
  } catch {
    throw new Error("withdrawal destination or treasury address is not a valid Bitcoin Mainnet address");
  }
}

/**
 * Independently validates the final signed transaction against the immutable
 * withdrawal request and the exact database-reserved reserve UTXO set.
 * The signer must be an isolated custody adapter; this module never broadcasts.
 */
export function validateSignedBitcoinMainnetWithdrawal({
  rawTxHex,
  withdrawal,
  reservedUtxos,
  treasuryAddresses,
}) {
  if (typeof rawTxHex !== "string" || rawTxHex.length < 20 ||
      rawTxHex.length % 2 !== 0 || !HEX_RE.test(rawTxHex)) {
    throw new Error("signer returned malformed raw transaction hex");
  }
  if (!withdrawal || withdrawal.network_id !== "bitcoin-mainnet" ||
      withdrawal.asset_id !== "btc-native" || withdrawal.status !== "approved") {
    throw new Error("withdrawal is not an approved native BTC Bitcoin Mainnet request");
  }
  if (!Array.isArray(reservedUtxos) || reservedUtxos.length === 0 ||
      !Array.isArray(treasuryAddresses) || treasuryAddresses.length === 0) {
    throw new Error("verified reserved inputs and treasury change allowlist are required");
  }

  const tx = Transaction.fromHex(rawTxHex);
  if (tx.ins.length === 0 || tx.outs.length === 0) throw new Error("transaction must contain inputs and outputs");

  const reserved = new Map();
  let inputValue = 0n;
  for (const utxo of reservedUtxos) {
    const key = normalizeOutpoint(utxo.txid, utxo.output_index);
    if (reserved.has(key)) throw new Error("duplicate reserved UTXO supplied by database");
    if (utxo.address_status !== "active" || utxo.status !== "confirmed_unspent" ||
        utxo.proof_verified !== true || Number(utxo.confirmations) < 6 ||
        utxo.spent_by_txid != null || typeof utxo.script_pub_key !== "string" ||
        !HEX_RE.test(utxo.script_pub_key)) {
      throw new Error("reserved input is not active, verified, unspent, and mature on Bitcoin Mainnet");
    }
    const expectedScript = outputScript(utxo.reserve_address);
    if (utxo.script_pub_key.toLowerCase() !== expectedScript) {
      throw new Error("reserved UTXO script does not match its registered reserve address");
    }
    reserved.set(key, utxo);
    inputValue += asBigInt(utxo.amount_satoshis, "reserved UTXO amount");
  }

  const seen = new Set();
  let txInputValue = 0n;
  for (const input of tx.ins) {
    const txid = Buffer.from(input.hash).reverse().toString("hex");
    const key = normalizeOutpoint(txid, input.index);
    if (seen.has(key)) throw new Error("signed transaction contains a duplicate input");
    seen.add(key);
    const utxo = reserved.get(key);
    if (!utxo) throw new Error("signed transaction spends an input outside this withdrawal's reserved UTXO set");
    txInputValue += asBigInt(utxo.amount_satoshis, "reserved UTXO amount");
  }
  if (seen.size !== reserved.size || txInputValue !== inputValue) {
    throw new Error("signed transaction inputs do not exactly match all reserved UTXOs");
  }

  const destinationScript = outputScript(withdrawal.destination_address);
  const treasuryScripts = new Set(treasuryAddresses.map(outputScript));
  let destinationOutputs = 0;
  let destinationValue = 0n;
  let outputValue = 0n;
  for (const output of tx.outs) {
    const script = output.script.toString("hex");
    const value = BigInt(output.value);
    outputValue += value;
    if (script === destinationScript) {
      destinationOutputs += 1;
      destinationValue += value;
    } else if (!treasuryScripts.has(script)) {
      throw new Error("signed transaction contains an unapproved non-destination output");
    }
  }

  const requestedAmount = asBigInt(withdrawal.amount_base_units, "withdrawal amount");
  const maxNetworkFee = asBigInt(withdrawal.fee_base_units, "withdrawal fee cap");
  if (destinationOutputs !== 1 || destinationValue !== requestedAmount) {
    throw new Error("signed transaction destination output does not exactly match the approved amount");
  }
  if (outputValue > inputValue) throw new Error("signed transaction spends more than its reserved inputs");
  const actualFee = inputValue - outputValue;
  if (actualFee < 0n || actualFee > maxNetworkFee) {
    throw new Error("signed transaction network fee exceeds the approved fee cap");
  }

  return Object.freeze({
    txid: tx.getId(),
    rawTxHex: rawTxHex.toLowerCase(),
    inputSatoshis: inputValue.toString(),
    outputSatoshis: outputValue.toString(),
    networkFeeSatoshis: actualFee.toString(),
    destinationSatoshis: destinationValue.toString(),
    inputCount: tx.ins.length,
    outputCount: tx.outs.length,
  });
}

/**
 * Runs the guarded signing/persistence stage for an already-approved request.
 * It requires an externally supplied audited signer and deliberately has no
 * sendrawtransaction/broadcast path.
 */
export function createBitcoinMainnetWithdrawalSigningStage({
  sql,
  signer,
  rpc,
  treasuryAddresses,
}) {
  if (typeof sql !== "function" || typeof sql.begin !== "function") {
    throw new Error("persistent PostgreSQL client is required");
  }
  if (!signer || typeof signer.signPsbt !== "function") {
    throw new Error("isolated custody PSBT signer is not installed");
  }
  if (!rpc || typeof rpc.verifyMainnet !== "function" ||
      typeof rpc.getTxOut !== "function" ||
      typeof rpc.testMempoolAccept !== "function") {
    throw new Error("verified Bitcoin Mainnet RPC adapter with testmempoolaccept is not installed");
  }

  return async function signAndPersist(withdrawalId) {
    if (typeof withdrawalId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(withdrawalId)) {
      throw new Error("valid withdrawal ID is required");
    }

    return sql.begin(async (tx) => {
      const requests = await tx`
        SELECT w.id::text, w.user_id::text, w.network_id, w.asset_id,
               w.destination_address, w.amount_base_units::text,
               w.fee_base_units::text, w.status,
               e.status AS execution_status
          FROM multichain_withdrawal_requests w
          JOIN bitcoin_mainnet_withdrawal_executions e ON e.withdrawal_id=w.id
         WHERE w.id=${withdrawalId}
         FOR UPDATE OF w,e
      `;
      const withdrawal = requests[0];
      if (!withdrawal ||
          !((withdrawal.status === "approved" && withdrawal.execution_status === "approved") ||
            (withdrawal.status === "broadcasting" && withdrawal.execution_status === "signed_persisted"))) {
        throw new Error("withdrawal must be approved or already signed and durably persisted");
      }
      if (withdrawal.execution_status === "signed_persisted") {
        const saved = await tx`
          SELECT signed_raw_tx_hex, expected_txid
            FROM bitcoin_mainnet_withdrawal_executions
           WHERE withdrawal_id=${withdrawalId}
        `;
        if (!saved[0]?.signed_raw_tx_hex || !saved[0]?.expected_txid) {
          throw new Error("persisted signed withdrawal is missing raw transaction or TXID");
        }
        const parsed = Transaction.fromHex(saved[0].signed_raw_tx_hex);
        if (parsed.getId() !== saved[0].expected_txid) {
          throw new Error("persisted signed transaction does not match its stored TXID");
        }
        return {
          txid: parsed.getId(),
          rawTxHex: saved[0].signed_raw_tx_hex,
          persisted: true,
          broadcast: false,
          recovered: true,
        };
      }

      const reservedUtxos = await tx`
        SELECT x.txid, x.output_index, x.amount_satoshis::text,
               u.script_pub_key, u.confirmations, u.proof_verified,
               u.status, u.spent_by_txid, a.address AS reserve_address,
               a.status AS address_status
          FROM bitcoin_mainnet_withdrawal_utxo_reservations x
          JOIN bitcoin_mainnet_reserve_utxos u
            ON u.txid=x.txid AND u.output_index=x.output_index
          JOIN bitcoin_mainnet_reserve_addresses a ON a.id=u.reserve_address_id
         WHERE x.withdrawal_id=${withdrawalId} AND x.status='reserved'
         ORDER BY x.txid,x.output_index
         FOR UPDATE OF x,u
      `;
      if (reservedUtxos.length === 0) throw new Error("no reserved Bitcoin Mainnet UTXOs are attached to this withdrawal");

      const node = await rpc.verifyMainnet();
      if (node?.chain !== "main") throw new Error("Bitcoin Core RPC did not verify Bitcoin Mainnet");
      const verifiedLiveUtxos = [];
      for (const utxo of reservedUtxos) {
        const live = await rpc.getTxOut(utxo.txid, Number(utxo.output_index));
        if (!live || live.spent !== false ||
            String(live.valueSatoshis) !== String(utxo.amount_satoshis) ||
            String(live.scriptPubKeyHex).toLowerCase() !== String(utxo.script_pub_key).toLowerCase() ||
            Number(live.confirmations) < 6) {
          throw new Error("Bitcoin Core gettxout does not confirm the exact reserved UTXO amount, script, maturity, and unspent state");
        }
        verifiedLiveUtxos.push(Object.freeze({
          txid: utxo.txid,
          outputIndex: Number(utxo.output_index),
          valueSatoshis: String(live.valueSatoshis),
          scriptPubKeyHex: String(live.scriptPubKeyHex).toLowerCase(),
          confirmations: Number(live.confirmations),
        }));
      }

      const signed = await signer.signPsbt({
        network: "bitcoin-mainnet",
        withdrawal: Object.freeze({ ...withdrawal }),
        reservedUtxos: reservedUtxos.map((u) => Object.freeze({ ...u })),
        verifiedLiveUtxos,
        treasuryAddresses: Object.freeze([...treasuryAddresses]),
        maxFeeSatoshis: String(withdrawal.fee_base_units),
      });
      const validated = validateSignedBitcoinMainnetWithdrawal({
        rawTxHex: signed?.rawTxHex,
        withdrawal,
        reservedUtxos,
        treasuryAddresses,
      });
      const mempoolCheck = await rpc.testMempoolAccept(validated.rawTxHex);
      if (!mempoolCheck || mempoolCheck.allowed !== true ||
          (mempoolCheck.txid && mempoolCheck.txid !== validated.txid)) {
        throw new Error("Bitcoin Core testmempoolaccept rejected the signed transaction or returned a mismatched TXID");
      }

      await tx`
        SELECT persist_bitcoin_mainnet_signed_withdrawal(
          ${withdrawalId}::uuid,
          ${validated.rawTxHex},
          ${validated.txid}
        )
      `;
      await tx`SELECT record_bitcoin_mainnet_withdrawal_fee(
        ${withdrawalId}::uuid, ${validated.networkFeeSatoshis}
      )`;
      await tx`
        INSERT INTO custody_audit_events(subject_type,subject_id,action,outcome,details)
        VALUES ('withdrawal',${withdrawalId},'bitcoin_mainnet_signed_transaction_persisted','completed',
          ${tx.json({
            txid: validated.txid,
            inputSatoshis: validated.inputSatoshis,
            outputSatoshis: validated.outputSatoshis,
            networkFeeSatoshis: validated.networkFeeSatoshis,
            destinationSatoshis: validated.destinationSatoshis,
            inputCount: validated.inputCount,
            outputCount: validated.outputCount,
            broadcast: false
          })})
      `;
      return { ...validated, persisted: true, broadcast: false };
    });
  };
}
