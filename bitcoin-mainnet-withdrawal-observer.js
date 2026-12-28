/**
 * Polls already-broadcast Bitcoin Mainnet withdrawals and records canonical
 * confirmation/reorg evidence. Ledger settlement is intentionally separate.
 */
export function createBitcoinMainnetWithdrawalObserver({ sql, rpc, batchSize = 25 }) {
  if (typeof sql !== "function" || typeof sql.begin !== "function") {
    throw new Error("persistent PostgreSQL client is required");
  }
  if (!rpc || typeof rpc.verifyMainnet !== "function" ||
      typeof rpc.verifyObserverReady !== "function" ||
      typeof rpc.getTransactionObservation !== "function") {
    throw new Error("Bitcoin Mainnet canonical transaction observer RPC is required");
  }
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 100) {
    throw new Error("observer batch size must be between 1 and 100");
  }

  return async function observePendingWithdrawals() {
    const node = await rpc.verifyMainnet();
    if (node?.chain !== "main") throw new Error("Bitcoin Core RPC did not verify Bitcoin Mainnet");
    await rpc.verifyObserverReady();

    return sql.begin(async (tx) => {
      const rows = await tx`
        SELECT e.withdrawal_id::text, e.observed_txid, e.status
          FROM bitcoin_mainnet_withdrawal_executions e
         WHERE e.status IN ('broadcast','confirming','confirmed','reorged')
           AND e.observed_txid IS NOT NULL
         ORDER BY e.updated_at ASC
         LIMIT ${batchSize}
         FOR UPDATE SKIP LOCKED
      `;
      const outcomes = [];
      for (const row of rows) {
        const observation = await rpc.getTransactionObservation(row.observed_txid);
        if (!observation || observation.txid !== row.observed_txid ||
            !Number.isSafeInteger(observation.confirmations) || observation.confirmations < 0 ||
            typeof observation.canonical !== "boolean") {
          throw new Error("Bitcoin Core returned an invalid canonical withdrawal observation");
        }
        if (observation.confirmations > 0 &&
            (!observation.canonical || !/^[0-9a-f]{64}$/.test(observation.blockHash ?? "") ||
             !Number.isSafeInteger(observation.blockHeight) || observation.blockHeight < 0)) {
          throw new Error("confirmed transaction is missing canonical block evidence");
        }
        const result = await tx`
          SELECT observe_bitcoin_mainnet_withdrawal(
            ${observation.txid},
            ${observation.confirmations},
            ${observation.blockHash},
            ${observation.blockHeight},
            ${observation.canonical}
          ) AS state
        `;
        if (result[0]?.state === "confirmed") {
          await tx`SELECT settle_bitcoin_mainnet_withdrawal(${row.withdrawal_id}::uuid, NULL)`;
        } else if (result[0]?.state === "reorged") {
          await tx`SELECT reverse_bitcoin_mainnet_withdrawal_settlement(${row.withdrawal_id}::uuid)`;
        }
        outcomes.push(Object.freeze({
          withdrawalId: row.withdrawal_id,
          txid: row.observed_txid,
          state: result[0]?.state ?? null,
          confirmations: observation.confirmations,
          canonical: observation.canonical,
          inMempool: observation.inMempool === true,
        }));
      }
      return Object.freeze({ observed: outcomes.length, outcomes });
    });
  };
}
