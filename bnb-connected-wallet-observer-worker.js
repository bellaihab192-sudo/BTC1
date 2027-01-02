import postgres from "postgres";
import { assertBnbAssetCatalogueIdentity, assertVerifiedAssetCatalogue, bnbRpcEndpointList, shouldFailoverBnbRpc, shouldFailoverBnbNetworkError, verifyBnbRpcChainId, chunkValues, decodeAbiText, decodeTransferLog, initialCheckpoint, isSuccessfulCanonicalReceipt, normalizeAddress, normalizeHash, toHexBlock as hex } from "./bnb-observer-core.js";

const RPC_ENDPOINTS = bnbRpcEndpointList(Bun.env.BNB_MAINNET_RPC_URL, Bun.env.BNB_MAINNET_LOGS_RPC_URL);
const DATABASE_URL = Bun.env.DATABASE_URL || "";
const ENABLED = Bun.env.BNB_CONNECTED_WALLET_OBSERVER_ENABLED === "true";
const REQUIRED_CONFIRMATIONS = Number(Bun.env.BNB_DEPOSIT_CONFIRMATIONS || 15);
const POLL_MS = Number(Bun.env.BNB_OBSERVER_POLL_MS || 5000);
const START_BLOCK = Bun.env.BNB_OBSERVER_START_BLOCK;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  if (!ENABLED) throw new Error("BNB_CONNECTED_WALLET_OBSERVER_ENABLED=true is required");
  if (!RPC_ENDPOINTS.length || !DATABASE_URL) throw new Error("BNB_MAINNET_RPC_URL (and optional BNB_MAINNET_LOGS_RPC_URL) plus DATABASE_URL are required");
  if (!Number.isInteger(REQUIRED_CONFIRMATIONS) || REQUIRED_CONFIRMATIONS < 1 || REQUIRED_CONFIRMATIONS > 1000) throw new Error("Invalid BNB_DEPOSIT_CONFIRMATIONS");
  if (!START_BLOCK || (START_BLOCK !== "latest" && !/^\d+$/.test(START_BLOCK))) throw new Error("Set BNB_OBSERVER_START_BLOCK to latest or an explicitly reviewed block number");

  let activeEndpointIndex = 0;
  let rpcId = 0;
  async function rpc(method, params) {
    const requestBody = JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params });
    let retryAttempt = 0;
    for (;;) {
      let response;
      try {
        response = await fetch(RPC_ENDPOINTS[activeEndpointIndex], {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: requestBody,
          signal: AbortSignal.timeout(20000)
        });
      } catch (error) {
        retryAttempt += 1;
        if (shouldFailoverBnbNetworkError(retryAttempt) && activeEndpointIndex + 1 < RPC_ENDPOINTS.length) {
          const fallback = RPC_ENDPOINTS[activeEndpointIndex + 1];
          try {
            await verifyBnbRpcChainId(fallback);
          } catch {
            console.warn("Configured BNB fallback failed chain ID verification; retaining the current endpoint.");
            retryAttempt = 0;
            await sleep(30000);
            continue;
          }
          activeEndpointIndex += 1;
          console.warn("BNB RPC network request failed; switched to configured fallback after verifying chain ID 56.");
          retryAttempt = 0;
          continue;
        }
        const delay = Math.min(60000, 3000 * (2 ** Math.min(retryAttempt - 1, 5)));
        console.warn("BNB RPC network request failed for " + method + "; retrying after " + delay + " ms (attempt " + retryAttempt + ").");
        await sleep(delay);
        continue;
      }
      if (response.ok) {
        const body = await response.json();
        if (body.error || body.result === undefined) throw new Error("BNB RPC " + method + " failed: " + (body.error?.message || "missing result"));
        return body.result;
      }

      // A forbidden/unauthorized primary endpoint is usually a credential or
      // provider-policy failure, not a transient outage. Try the separately
      // configured fallback only after proving that it is BNB Mainnet.
      if (shouldFailoverBnbRpc(response.status, retryAttempt) && activeEndpointIndex + 1 < RPC_ENDPOINTS.length) {
        const fallback = RPC_ENDPOINTS[activeEndpointIndex + 1];
        try {
          await verifyBnbRpcChainId(fallback);
        } catch {
          console.warn("Configured BNB fallback failed chain ID verification; retaining the current endpoint.");
          retryAttempt = 0;
          await response.body?.cancel().catch(() => {});
          await sleep(30000);
          continue;
        }
        activeEndpointIndex += 1;
        console.warn("BNB RPC endpoint returned HTTP " + response.status + "; switched to configured fallback after verifying chain ID 56.");
        retryAttempt = 0;
        await response.body?.cancel().catch(() => {});
        continue;
      }

      // Provider throttling and temporary upstream failures must not terminate
      // the scanner: its supervisor would otherwise create a restart loop.
      if (![429, 500, 502, 503, 504].includes(response.status)) {
        throw new Error("BNB RPC HTTP " + response.status);
      }
      retryAttempt += 1;
      const retryAfter = Number(response.headers.get("retry-after"));
      const exponentialDelay = Math.min(60000, 3000 * (2 ** Math.min(retryAttempt - 1, 5)));
      const delay = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(120000, Math.max(exponentialDelay, retryAfter * 1000))
        : exponentialDelay;
      console.warn("BNB RPC temporarily unavailable (HTTP " + response.status + "); retrying " + method + " after " + delay + " ms (attempt " + retryAttempt + ").");
      await response.body?.cancel().catch(() => {});
      await sleep(delay);
    }
  }

  if (BigInt(await rpc("eth_chainId", [])) !== 56n) throw new Error("RPC is not BNB Smart Chain Mainnet (chain ID 56)");
  const sql = postgres(DATABASE_URL, { max: 2, connect_timeout: 15, idle_timeout: 20 });
  const workerId = crypto.randomUUID();

  async function renewLease() {
    const rows = await sql`UPDATE bnb_wallet_observer_state
      SET lease_until=now()+interval '120 seconds', updated_at=now()
      WHERE chain_id=56 AND lease_owner=${workerId} AND lease_until > now()
      RETURNING chain_id`;
    if (!rows.length) throw new Error("BNB observer lease lost; stopping safely to prevent concurrent scanners");
  }

  try {
    const assets = await sql`SELECT symbol, lower(token_address) AS address, decimals, verification_status
      FROM bnb_mainnet_assets
      WHERE chain_id=56 AND payout_mode='erc20'
        AND symbol IN ('BTC','BTCB','USDT','WBNB')
      ORDER BY symbol`;
    assertBnbAssetCatalogueIdentity(assets);
    for (const asset of assets) {
      normalizeAddress(asset.address);
      const code = await rpc("eth_getCode", [asset.address, "latest"]);
      if (!code || code === "0x" || code === "0x0") throw new Error("Verified BNB asset has no contract code: " + asset.symbol);
      const [symbolData, decimalsData] = await Promise.all([
        rpc("eth_call", [{ to: asset.address, data: "0x95d89b41" }, "latest"]),
        rpc("eth_call", [{ to: asset.address, data: "0x313ce567" }, "latest"])
      ]);
      if (decodeAbiText(symbolData) !== asset.symbol) {
        throw new Error("On-chain token symbol does not match BNB asset catalogue: " + asset.symbol);
      }
      if (BigInt(decimalsData) !== BigInt(asset.decimals)) {
        throw new Error("On-chain decimals do not match BNB asset catalogue: " + asset.symbol);
      }
      const verificationBlock = await rpc("eth_blockNumber", []);
      const verified = await sql`UPDATE bnb_mainnet_assets
        SET verification_status='verified',verified_at=now(),
          verification_block=${BigInt(verificationBlock).toString()},updated_at=now()
        WHERE chain_id=56 AND payout_mode='erc20' AND symbol=${asset.symbol}
          AND lower(token_address)=${asset.address} AND decimals=${asset.decimals}
          AND verification_status IN ('pending','verified')
        RETURNING symbol`;
      if (verified.length !== 1) {
        throw new Error("Could not persist on-chain verification for BNB asset: " + asset.symbol);
      }
    }
    assertVerifiedAssetCatalogue(assets.map(asset => ({ ...asset, verification_status: "verified" })));

    let state = (await sql`SELECT last_block,last_block_hash FROM bnb_wallet_observer_state WHERE chain_id=56`)[0];
    if (!state) {
      const currentHead = await rpc("eth_blockNumber", []);
      const checkpoint = initialCheckpoint(START_BLOCK, currentHead);
      const block = await rpc("eth_getBlockByNumber", [hex(checkpoint), false]);
      if (!block?.hash) throw new Error("BNB observer checkpoint block is unavailable");
      await sql`INSERT INTO bnb_wallet_observer_state(chain_id,last_block,last_block_hash)
        VALUES(56,${checkpoint.toString()},${normalizeHash(block.hash)}) ON CONFLICT(chain_id) DO NOTHING`;
      state = (await sql`SELECT last_block,last_block_hash FROM bnb_wallet_observer_state WHERE chain_id=56`)[0];
    }

    console.log("BNB connected-wallet observer started in read-only mode; no ledger credits or signing.");
    for (;;) {
      const lease = await sql`UPDATE bnb_wallet_observer_state
        SET lease_owner=${workerId},lease_until=now()+interval '120 seconds',updated_at=now()
        WHERE chain_id=56 AND (lease_until IS NULL OR lease_until < now() OR lease_owner=${workerId})
        RETURNING chain_id`;
      if (!lease.length) { await sleep(POLL_MS); continue; }

      // Refresh the persisted cursor after acquiring the lease. Another replica
      // may have advanced it while this worker was waiting for the lease.
      state = (await sql`SELECT last_block,last_block_hash FROM bnb_wallet_observer_state WHERE chain_id=56 AND lease_owner=${workerId}`)[0];
      if (!state) throw new Error("BNB observer lease lost before cursor refresh");
      const head = BigInt(await rpc("eth_blockNumber", []));
      let cursor = BigInt(state.last_block);
      const canonical = await rpc("eth_getBlockByNumber", [hex(cursor), false]);
      if (!canonical?.hash || normalizeHash(canonical.hash) !== normalizeHash(state.last_block_hash)) {
        const rewind = cursor > 12n ? cursor - 12n : 0n;
        const prior = await rpc("eth_getBlockByNumber", [hex(rewind), false]);
        if (!prior?.hash) throw new Error("BNB canonical reorg checkpoint is unavailable");
        await renewLease();
        await sql`UPDATE bnb_wallet_observations SET status='reorged',updated_at=now()
          WHERE chain_id=56 AND block_number > ${rewind.toString()} AND status <> 'reorged'`;
        const changed = await sql`UPDATE bnb_wallet_observer_state
          SET last_block=${rewind.toString()},last_block_hash=${normalizeHash(prior.hash)},updated_at=now()
          WHERE chain_id=56 AND lease_owner=${workerId} RETURNING chain_id`;
        if (!changed.length) throw new Error("BNB observer lease lost while recording reorg");
        state = { last_block: rewind.toString(), last_block_hash: normalizeHash(prior.hash) };
        cursor = rewind;
      }

      const wallets = await sql`SELECT id,user_id,lower(address) AS address
        FROM wallet_links
        WHERE chain_key='bnb-smart-chain' AND verified_at IS NOT NULL
          AND address ~ '^0x[0-9a-fA-F]{40}$'`;
      const byAddress = new Map();
      for (const wallet of wallets) {
        if (byAddress.has(wallet.address)) {
          throw new Error("Duplicate verified BNB wallet address is linked more than once; resolve ownership before observing deposits");
        }
        byAddress.set(wallet.address, wallet);
      }
      const addresses = [...byAddress.keys()];
      const target = head > 0n ? head - 1n : 0n;

      // Drain the available block backlog in one pass; one block per poll would
      // fall behind BNB Mainnet when the poll interval exceeds block time.
      while (cursor + 1n <= target) {
        const next = cursor + 1n;
        await renewLease();
        const block = await rpc("eth_getBlockByNumber", [hex(next), true]);
        if (!block?.hash) throw new Error("BNB block unavailable at " + next);
        for (const tx of (block.transactions || [])) {
          if (tx.blockNumber && BigInt(tx.blockNumber) !== next) throw new Error("BNB RPC returned a native transaction from a different block");
          if (tx.blockHash && normalizeHash(tx.blockHash) !== normalizeHash(block.hash)) throw new Error("BNB native transaction block hash mismatch");
          const to = (tx.to || "").toLowerCase();
          const link = byAddress.get(to);
          const value = BigInt(tx.value || "0x0");
          if (link && value > 0n) {
            await renewLease();
            const receipt = await rpc("eth_getTransactionReceipt", [normalizeHash(tx.hash)]);
            if (!receipt || receipt.status === undefined || receipt.status === null) {
              throw new Error("BNB RPC did not return a transaction receipt status; refusing to record a native transfer");
            }
            if (BigInt(receipt.status) === 1n) {
              if (!isSuccessfulCanonicalReceipt(receipt, tx.hash, block.hash, next)) {
                throw new Error("BNB native transaction receipt does not match its canonical block");
              }
              await sql`INSERT INTO bnb_wallet_observations(user_id,wallet_link_id,asset_symbol,token_address,tx_hash,event_index,block_number,block_hash,from_address,to_address,amount_base_units,confirmations,status)
                VALUES(${link.user_id},${link.id},'BNB',NULL,${normalizeHash(tx.hash)},-1,${next.toString()},${normalizeHash(block.hash)},${tx.from?.toLowerCase() || null},${to},${value.toString()},0,'confirming')
                ON CONFLICT(chain_id,tx_hash,event_index) DO UPDATE SET block_hash=EXCLUDED.block_hash,block_number=EXCLUDED.block_number,status='confirming',updated_at=now()`;
            }
          }
        }

        if (addresses.length) {
          const receiptCache = new Map();
          for (const asset of assets) {
            for (const recipientChunk of chunkValues(addresses, 100)) {
              await renewLease();
              const topics = ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", null,
                recipientChunk.map(a => "0x" + a.slice(2).padStart(64, "0"))];
              const logs = await rpc("eth_getLogs", [{
                fromBlock: hex(next), toBlock: hex(next), address: asset.address, topics
              }]);
              for (const log of logs) {
                const decoded = decodeTransferLog(log, asset, byAddress);
                if (!decoded) continue;
                if (BigInt(decoded.blockNumber) !== next || decoded.blockHash !== normalizeHash(block.hash)) {
                  throw new Error("BNB RPC returned a transfer log inconsistent with its requested canonical block");
                }
                let receipt = receiptCache.get(decoded.txHash);
                if (!receiptCache.has(decoded.txHash)) {
                  await renewLease();
                  receipt = await rpc("eth_getTransactionReceipt", [decoded.txHash]);
                  receiptCache.set(decoded.txHash, receipt);
                }
                if (!receipt) throw new Error("BNB RPC omitted ERC-20 transaction receipt");
                if (BigInt(receipt.status ?? "0x0") !== 1n) continue;
                if (!isSuccessfulCanonicalReceipt(receipt, decoded.txHash, block.hash, next)) {
                  throw new Error("BNB ERC-20 receipt does not match its canonical transaction and block");
                }
                await renewLease();
                await sql`INSERT INTO bnb_wallet_observations(user_id,wallet_link_id,asset_symbol,token_address,tx_hash,event_index,block_number,block_hash,from_address,to_address,amount_base_units,confirmations,status)
                  VALUES(${decoded.link.user_id},${decoded.link.id},${asset.symbol},${asset.address},${decoded.txHash},${decoded.eventIndex},${next.toString()},${decoded.blockHash},${decoded.from},${decoded.to},${decoded.amount},0,'confirming')
                  ON CONFLICT(chain_id,tx_hash,event_index) DO UPDATE SET block_hash=EXCLUDED.block_hash,block_number=EXCLUDED.block_number,status='confirming',updated_at=now()`;
              }
            }
          }
        }

        await renewLease();
        const changed = await sql`UPDATE bnb_wallet_observer_state
          SET last_block=${next.toString()},last_block_hash=${normalizeHash(block.hash)},updated_at=now()
          WHERE chain_id=56 AND lease_owner=${workerId} RETURNING chain_id`;
        if (!changed.length) throw new Error("BNB observer lease lost while advancing scan cursor");
        state = { last_block: next.toString(), last_block_hash: normalizeHash(block.hash) };
        cursor = next;
      }

      await renewLease();
      await sql`UPDATE bnb_wallet_observations
        SET confirmations=LEAST(2147483647,GREATEST(0,(${head.toString()}-block_number+1)))::integer,
          status=CASE WHEN (${head.toString()}-block_number+1)>=${REQUIRED_CONFIRMATIONS} THEN 'confirmed' ELSE 'confirming' END,
          updated_at=now()
        WHERE chain_id=56 AND status <> 'reorged' AND block_number <= ${head.toString()}`;
      await sleep(POLL_MS);
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch(error => {
  console.error("BNB connected-wallet observer stopped:", error?.message || String(error));
  process.exitCode = 1;
});
