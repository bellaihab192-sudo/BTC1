import { Transaction } from "bitcoinjs-lib";

/**
 * Broadcasts only a signed transaction already durably stored by the signing
 * stage. If the process crashed after node acceptance, a retry proves the
 * exact transaction is known to Core before acknowledging it in PostgreSQL.
 */
export function createBitcoinMainnetWithdrawalBroadcastWorker({ sql, rpc }) {
  if (typeof sql !== "function" || typeof sql.begin !== "function") {
    throw new Error("persistent PostgreSQL client is required");
  }
  if (!rpc || typeof rpc.verifyMainnet !== "function" ||
      typeof rpc.testMempoolAccept !== "function" ||
      typeof rpc.sendRawTransaction !== "function" ||
      typeof rpc.getRawTransaction !== "function") {
    throw new Error("Bitcoin Mainnet broadcast and transaction recovery RPC methods are required");
  }

  return async function broadcastPersistedWithdrawal(withdrawalId) {
    if (typeof withdrawalId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(withdrawalId)) {
      throw new Error("valid withdrawal ID is required");
    }

    return sql.begin(async (tx) => {
      const rows = await tx`
        SELECT e.signed_raw_tx_hex, e.expected_txid, e.observed_txid, e.status,
               w.status AS withdrawal_status, w.network_id, w.asset_id
          FROM bitcoin_mainnet_withdrawal_executions e
          JOIN multichain_withdrawal_requests w ON w.id=e.withdrawal_id
         WHERE e.withdrawal_id=${withdrawalId}
         FOR UPDATE OF e,w
      `;
      const row = rows[0];
      if (!row || row.network_id !== "bitcoin-mainnet" || row.asset_id !== "btc-native") {
        throw new Error("Bitcoin Mainnet native BTC withdrawal execution was not found");
      }
      if (!row.signed_raw_tx_hex || !row.expected_txid) {
        throw new Error("broadcast requires a durably persisted signed transaction and TXID");
      }
      const parsed = Transaction.fromHex(row.signed_raw_tx_hex);
      const txid = parsed.getId();
      if (txid !== row.expected_txid) throw new Error("persisted raw transaction does not match its expected TXID");

      if (["broadcast", "confirming", "confirmed"].includes(row.status)) {
        if (row.observed_txid !== txid) throw new Error("broadcast execution TXID does not match the persisted TXID");
        return { txid, broadcast: true, alreadyAcknowledged: true };
      }
      if (row.status !== "signed_persisted" ||
          !["broadcasting", "broadcast"].includes(row.withdrawal_status)) {
        throw new Error("withdrawal is not in the signed-persisted broadcastable state");
      }

      const node = await rpc.verifyMainnet();
      if (node?.chain !== "main") throw new Error("Bitcoin Core RPC did not verify Bitcoin Mainnet");

      // A retry may follow a successful node acceptance whose HTTP response
      // was lost. Check for the exact TXID/raw bytes BEFORE testmempoolaccept:
      // Core correctly rejects an already-known transaction as already in mempool.
      let alreadyKnown = false;
      try {
        const known = await rpc.getRawTransaction(txid);
        if (known?.txid !== txid ||
            String(known.rawTxHex).toLowerCase() !== row.signed_raw_tx_hex.toLowerCase()) {
          throw new Error("Bitcoin Core returned transaction bytes that differ from the persisted signed transaction");
        }
        alreadyKnown = true;
      } catch (lookupError) {
        // -5 means the transaction is not currently indexed/known. Other RPC
        // failures are ambiguous and must fail closed rather than inject blindly.
        if (lookupError?.rpcCode !== -5) throw lookupError;
      }

      let acceptedTxid;
      if (alreadyKnown) {
        acceptedTxid = txid;
      } else {
        // Direct external Mainnet injection is gated by the external node's
        // mempool policy before sendrawtransaction is invoked.
        const preflight = await rpc.testMempoolAccept(row.signed_raw_tx_hex);
        if (!preflight || preflight.allowed !== true || preflight.txid !== txid) {
          const reason = typeof preflight?.rejectReason === "string" && preflight.rejectReason
            ? preflight.rejectReason
            : "Bitcoin Core mempool preflight rejected or mismatched the persisted transaction";
          throw new Error(reason);
        }

        try {
          acceptedTxid = await rpc.sendRawTransaction(row.signed_raw_tx_hex);
        } catch (broadcastError) {
          // A lost HTTP response can occur after Core accepted the transaction.
          // Recover only if Core can return the exact same raw transaction by TXID.
          let known;
          try {
            known = await rpc.getRawTransaction(txid);
          } catch {
            throw broadcastError;
          }
          if (known?.txid !== txid ||
              String(known.rawTxHex).toLowerCase() !== row.signed_raw_tx_hex.toLowerCase()) {
            throw new Error("Bitcoin Core did not prove that the exact persisted transaction was already accepted");
          }
          acceptedTxid = known.txid;
        }
      }

      if (acceptedTxid !== txid) {
        throw new Error("Bitcoin Core broadcast returned a TXID different from the persisted signed transaction");
      }

      await tx`
        SELECT mark_bitcoin_mainnet_withdrawal_broadcast(
          ${withdrawalId}::uuid, ${acceptedTxid}
        )
      `;
      return { txid, broadcast: true, alreadyAcknowledged: false };
    });
  };
}
