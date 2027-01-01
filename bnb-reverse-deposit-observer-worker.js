import postgres from "postgres";

const RPC_URL = Bun.env.BNB_MAINNET_RPC_URL || "";
const DATABASE_URL = Bun.env.DATABASE_URL || "";
const CUSTODY = (Bun.env.BNB_REVERSE_DEPOSIT_CUSTODY_ADDRESS || "").toLowerCase();
const CONFIRMATIONS = Number(Bun.env.BNB_REVERSE_DEPOSIT_CONFIRMATIONS || "15");
const POLL_MS = Number(Bun.env.BNB_REVERSE_DEPOSIT_POLL_MS || "5000");
const START_BLOCK = Bun.env.BNB_REVERSE_DEPOSIT_START_BLOCK;
const ZERO = "0x0000000000000000000000000000000000000000";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

function validAddress(value) {
  return typeof value === "string" && /^0x[0-9a-f]{40}$/.test(value) && value !== ZERO;
}
function hexBig(value, name) {
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) {
    throw new Error("Invalid RPC " + name);
  }
  return BigInt(value);
}
function topicAddress(address) {
  return "0x" + address.slice(2).padStart(64, "0");
}

async function main() {
  if (!DATABASE_URL || !RPC_URL || !validAddress(CUSTODY)) {
    throw new Error("DATABASE_URL, BNB_MAINNET_RPC_URL and valid BNB_REVERSE_DEPOSIT_CUSTODY_ADDRESS are required");
  }
  if (!RPC_URL.startsWith("https://")) throw new Error("BNB Mainnet RPC must use HTTPS");
  if (!Number.isInteger(CONFIRMATIONS) || CONFIRMATIONS < 1 || CONFIRMATIONS > 1000) {
    throw new Error("Invalid confirmation threshold");
  }
  if (!Number.isInteger(POLL_MS) || POLL_MS < 1000 || POLL_MS > 300000) {
    throw new Error("Invalid polling interval");
  }
  if (START_BLOCK !== undefined && !/^\d+$/.test(START_BLOCK)) {
    throw new Error("BNB_REVERSE_DEPOSIT_START_BLOCK must be a non-negative integer");
  }

  const sql = postgres(DATABASE_URL, { max: 3, idle_timeout: 10, connect_timeout: 15 });
  let requestId = 0;
  async function rpc(method, params) {
    const id = ++requestId;
    const response = await fetch(RPC_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new Error("BNB RPC HTTP " + response.status);
    const data = await response.json();
    if (data.id !== id || data.error || !Object.hasOwn(data, "result")) {
      throw new Error("BNB RPC " + method + " failed");
    }
    return data.result;
  }
  async function blockAt(number) {
    const block = await rpc("eth_getBlockByNumber", ["0x" + BigInt(number).toString(16), true]);
    if (!block?.hash || !block?.parentHash || BigInt(block.number) !== BigInt(number) ||
        !/^0x[0-9a-f]{64}$/i.test(block.hash) || !/^0x[0-9a-f]{64}$/i.test(block.parentHash)) {
      throw new Error("Invalid canonical BNB block " + number);
    }
    return block;
  }

  try {
    const chainId = await rpc("eth_chainId", []);
    if (typeof chainId !== "string" || BigInt(chainId) !== 56n) {
      throw new Error("RPC chain ID mismatch; expected BNB Mainnet 56");
    }
    const head = hexBig(await rpc("eth_blockNumber", []), "head");
    const stateRows = await sql`SELECT next_block::text FROM bnb_reverse_observer_state WHERE chain_id=56`;
    let next;
    if (!stateRows.length) {
      // Default to the current head. Historical backfill requires an explicit start block.
      next = START_BLOCK !== undefined ? BigInt(START_BLOCK) : head;
      if (next < 0n || next > head) throw new Error("Start block must be <= current BNB head");
      // Persist the canonical parent as an anchor before creating the cursor. This makes
      // a crash during first startup recoverable and validates the first scanned block.
      if (next > 0n) {
        const anchor = await blockAt(next - 1n);
        await sql`INSERT INTO bnb_reverse_observer_blocks(chain_id,block_number,block_hash,parent_hash)
                   VALUES(56,${(next - 1n).toString()},${anchor.hash.toLowerCase()},${anchor.parentHash.toLowerCase()})
                   ON CONFLICT(chain_id,block_number) DO NOTHING`;
      }
      await sql`INSERT INTO bnb_reverse_observer_state(chain_id,next_block)
                 VALUES(56,${next.toString()}) ON CONFLICT(chain_id) DO NOTHING`;
    } else {
      next = BigInt(stateRows[0].next_block);
    }

    // Reconcile the latest persisted canonical block before advancing the cursor.
    if (next > 0n) {
      const last = next - 1n;
      const saved = await sql`
        SELECT block_number::text, block_hash
        FROM bnb_reverse_observer_blocks
        WHERE chain_id=56
          AND block_number BETWEEN ${(last > 256n ? last - 256n : 0n).toString()} AND ${last.toString()}
        ORDER BY block_number DESC
      `;
      if (!saved.length) throw new Error("Observer cursor has no block-hash history; refusing unsafe continuation");
      let ancestor = null;
      for (const row of saved) {
        const canonical = await blockAt(BigInt(row.block_number));
        if (canonical.hash.toLowerCase() === row.block_hash) {
          ancestor = BigInt(row.block_number);
          break;
        }
      }
      if (ancestor === null) {
        throw new Error("No common ancestor in 256-block reconciliation window; manual recovery required");
      }
      if (ancestor !== last) {
        const rewind = ancestor + 1n;
        await sql.begin(async tx => {
          await tx`UPDATE bnb_reverse_deposit_observations
                    SET status='reorged', confirmations=0, updated_at=now()
                    WHERE chain_id=56 AND block_number >= ${rewind.toString()}`;
          await tx`DELETE FROM bnb_reverse_observer_blocks
                    WHERE chain_id=56 AND block_number >= ${rewind.toString()}`;
          await tx`UPDATE bnb_reverse_observer_state
                    SET next_block=${rewind.toString()}, updated_at=now()
                    WHERE chain_id=56`;
        });
        next = rewind;
        console.warn("BNB reorg detected; observer rewound", rewind.toString());
      }
    }

    const assets = await sql`
      SELECT symbol, lower(token_address) AS token_address, decimals
      FROM bnb_mainnet_assets
      WHERE chain_id=56
        AND symbol IN ('BTC','BTCB','USDT','WBNB')
        AND verification_status='verified'
        AND token_address ~ '^0x[0-9a-fA-F]{40}$'
      ORDER BY symbol
    `;
    const custodyTopic = topicAddress(CUSTODY);
    let processed = 0;

    while (next <= head && processed < 20) {
      const block = await blockAt(next);
      if (next > 0n) {
        const parentRows = await sql`
          SELECT block_hash FROM bnb_reverse_observer_blocks
          WHERE chain_id=56 AND block_number=${(next - 1n).toString()}
        `;
        if (!parentRows.length || block.parentHash.toLowerCase() !== parentRows[0].block_hash) {
          throw new Error("BNB parent hash mismatch at block " + next.toString() + "; refusing to advance cursor");
        }
      }

      const blockHex = "0x" + next.toString(16);
      for (const tx of block.transactions || []) {
        if (!tx || typeof tx !== "object" || typeof tx.to !== "string" ||
            tx.to.toLowerCase() !== CUSTODY || !/^0x[0-9a-f]{64}$/i.test(tx.hash || "")) continue;
        const receipt = await rpc("eth_getTransactionReceipt", [tx.hash]);
        if (!receipt || String(receipt.status).toLowerCase() !== "0x1" ||
            String(receipt.blockHash).toLowerCase() !== block.hash.toLowerCase() ||
            hexBig(receipt.blockNumber, "receipt block number") !== next ||
            String(receipt.transactionHash).toLowerCase() !== tx.hash.toLowerCase()) continue;
        const value = hexBig(tx.value || "0x0", "transaction value");
        const sender = String(tx.from || "").toLowerCase();
        if (value > 0n && validAddress(sender)) {
          await sql`
            INSERT INTO bnb_reverse_deposit_observations
              (chain_id,tx_hash,log_index,block_number,block_hash,from_address,custody_address,
               asset_symbol,token_address,amount_base_units)
            VALUES(56,${tx.hash.toLowerCase()},-1,${next.toString()},${block.hash.toLowerCase()},
                   ${sender},${CUSTODY},'BNB',NULL,${value.toString()})
            ON CONFLICT(chain_id,tx_hash,log_index) DO UPDATE
              SET block_hash=EXCLUDED.block_hash, block_number=EXCLUDED.block_number,
                  status='observed_unassigned', confirmations=0, updated_at=now()
          `;
        }
      }

      for (const asset of assets) {
        const logs = await rpc("eth_getLogs", [{
          fromBlock: blockHex, toBlock: blockHex, address: asset.token_address,
          topics: [TRANSFER_TOPIC, null, custodyTopic]
        }]);
        for (const log of logs || []) {
          if (!Array.isArray(log.topics) || log.topics.length < 3 ||
              String(log.topics[0]).toLowerCase() !== TRANSFER_TOPIC ||
              String(log.address).toLowerCase() !== asset.token_address ||
              String(log.topics[2]).toLowerCase() !== custodyTopic ||
              !/^0x[0-9a-f]{64}$/i.test(log.topics[1] || "") ||
              !/^0x[0-9a-f]{64}$/i.test(log.data || "") ||
              !/^0x[0-9a-f]{64}$/i.test(log.transactionHash || "") ||
              String(log.blockHash).toLowerCase() !== block.hash.toLowerCase() ||
              hexBig(log.blockNumber, "log block number") !== next) continue;

          const logIndex = hexBig(log.logIndex, "log index");
          if (logIndex > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Unsafe ERC-20 log index");
          const receipt = await rpc("eth_getTransactionReceipt", [log.transactionHash]);
          if (!receipt || String(receipt.status).toLowerCase() !== "0x1" ||
              String(receipt.blockHash).toLowerCase() !== block.hash.toLowerCase() ||
              hexBig(receipt.blockNumber, "receipt block number") !== next ||
              String(receipt.transactionHash).toLowerCase() !== log.transactionHash.toLowerCase()) continue;

          const amount = BigInt(log.data);
          if (amount <= 0n) continue;
          const sender = ("0x" + log.topics[1].slice(-40)).toLowerCase();
          if (!validAddress(sender)) continue;
          await sql`
            INSERT INTO bnb_reverse_deposit_observations
              (chain_id,tx_hash,log_index,block_number,block_hash,from_address,custody_address,
               asset_symbol,token_address,amount_base_units)
            VALUES(56,${log.transactionHash.toLowerCase()},${Number(logIndex)},${next.toString()},
                   ${block.hash.toLowerCase()},${sender},${CUSTODY},${asset.symbol},
                   ${asset.token_address},${amount.toString()})
            ON CONFLICT(chain_id,tx_hash,log_index) DO UPDATE
              SET block_hash=EXCLUDED.block_hash, block_number=EXCLUDED.block_number,
                  status='observed_unassigned', confirmations=0, updated_at=now()
          `;
        }
      }

      await sql.begin(async tx => {
        await tx`INSERT INTO bnb_reverse_observer_blocks(chain_id,block_number,block_hash,parent_hash)
                  VALUES(56,${next.toString()},${block.hash.toLowerCase()},${block.parentHash.toLowerCase()})
                  ON CONFLICT(chain_id,block_number) DO UPDATE
                    SET block_hash=EXCLUDED.block_hash,parent_hash=EXCLUDED.parent_hash`;
        await tx`UPDATE bnb_reverse_observer_state
                  SET next_block=${(next + 1n).toString()},updated_at=now()
                  WHERE chain_id=56`;
      });
      next++;
      processed++;
    }

    const confirmedBefore = head - BigInt(CONFIRMATIONS) + 1n;
    if (confirmedBefore >= 0n) {
      await sql`
        UPDATE bnb_reverse_deposit_observations
        SET confirmations=GREATEST(0,(${head.toString()}::numeric-block_number+1)::integer),
            status=CASE WHEN block_number <= ${confirmedBefore.toString()}
                        THEN 'confirmed_unassigned' ELSE 'observed_unassigned' END,
            updated_at=now()
        WHERE chain_id=56 AND status <> 'reorged' AND block_number <= ${head.toString()}
      `;
    }
    console.log(JSON.stringify({
      network: "bnb-smart-chain-mainnet", chainId: 56, custody: CUSTODY,
      head: head.toString(), processed, nextBlock: next.toString(),
      confirmationsRequired: CONFIRMATIONS,
      mode: "observe-only; deposits remain unassigned; no ledger credit or payout"
    }));
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function loop() {
  for (;;) {
    try { await main(); }
    catch (error) { console.error("BNB reverse deposit observer error:", error?.message || String(error)); }
    await Bun.sleep(POLL_MS);
  }
}
if (Bun.env.BNB_REVERSE_DEPOSIT_OBSERVER_ENABLED !== "true") {
  throw new Error("BNB_REVERSE_DEPOSIT_OBSERVER_ENABLED=true required");
}
loop();
