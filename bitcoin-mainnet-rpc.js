const MAINNET_GENESIS = "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f";
const MAX_MONEY_SAT = 2_100_000_000_000_000n;
const COINBASE_MATURITY = 100;

function configFromEnv(env) {
  const rawUrl = env.BITCOIN_MAINNET_RPC_URL || "";
  const username = env.BITCOIN_MAINNET_RPC_USER || "";
  const password = env.BITCOIN_MAINNET_RPC_PASSWORD || "";
  const wallet = env.BITCOIN_MAINNET_RPC_WALLET || "";
  if (!rawUrl || !username || !password || !wallet) {
    throw new Error("Bitcoin Mainnet RPC credentials and wallet name are required");
  }
  const addresses = parseAddresses(env.BITCOIN_MAINNET_TREASURY_ADDRESSES || "");
  if (addresses.length === 0) throw new Error("Bitcoin Mainnet treasury address allowlist is required");
  const url = new URL(rawUrl);
  const host = url.hostname.toLowerCase();
  const privateHost = host.endsWith(".railway.internal") || host === "localhost" || host === "127.0.0.1";
  if (!privateHost || !["http:", "https:"].includes(url.protocol) ||
      url.username || url.password || url.search || url.hash ||
      (url.pathname !== "/" && url.pathname !== "")) {
    throw new Error("Bitcoin Core RPC must use a private Railway or loopback origin without embedded credentials");
  }
  return { url: url.origin, username, password, wallet, addresses };
}

function parseAddresses(raw) {
  let value;
  try { value = JSON.parse(raw); } catch { throw new Error("Bitcoin Mainnet treasury address allowlist must be JSON"); }
  if (!Array.isArray(value) || value.length < 1 || value.length > 1000 ||
      value.some(a => typeof a !== "string" || a.length < 14 || a.length > 90) ||
      new Set(value).size !== value.length) {
    throw new Error("Bitcoin Mainnet treasury address allowlist is invalid");
  }
  return value;
}

function btcToSatoshis(value) {
  const text = String(value);
  if (!/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,8})?$/.test(text)) {
    throw new Error("Bitcoin Core returned an invalid BTC amount");
  }
  const [whole, fraction = ""] = text.split(".");
  const sats = BigInt(whole) * 100_000_000n + BigInt((fraction + "00000000").slice(0, 8));
  if (sats <= 0n || sats > MAX_MONEY_SAT) throw new Error("Bitcoin Core amount is outside the monetary range");
  return sats;
}

export function createBitcoinMainnetRpc({ env = process.env, fetchImpl = fetch } = {}) {
  const config = configFromEnv(env);
  let requestId = 0;

  async function call(method, params = []) {
    const url = config.url + "/wallet/" + encodeURIComponent(config.wallet);
    const id = ++requestId;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        redirect: "error",
        signal: controller.signal,
        headers: {
          authorization: "Basic " + Buffer.from(config.username + ":" + config.password).toString("base64"),
          "content-type": "application/json",
          accept: "application/json"
        },
        body: JSON.stringify({ jsonrpc: "1.0", id, method, params })
      });
      if (!response.ok) throw new Error("Bitcoin Core RPC returned HTTP " + response.status);
      const payload = await response.json();
      if (payload.id !== id) throw new Error("Bitcoin Core RPC response ID mismatch");
      if (payload.error) {
        const error = new Error("Bitcoin Core RPC error: " + String(payload.error.message || "unknown").slice(0, 180));
        error.rpcCode = Number(payload.error.code);
        throw error;
      }
      if (payload.result === undefined || payload.result === null) throw new Error("Bitcoin Core RPC returned an empty result");
      return payload.result;
    } finally {
      clearTimeout(timeout);
    }
  }

  async function verifyMainnet() {
    const info = await call("getblockchaininfo");
    if (info.chain !== "main") throw new Error("Configured Bitcoin Core node is not on Bitcoin Mainnet");
    const genesis = await call("getblockhash", [0]);
    if (genesis !== MAINNET_GENESIS) throw new Error("Bitcoin Core genesis hash does not match Bitcoin Mainnet");
    return { chain: info.chain, blocks: Number(info.blocks), bestBlockHash: info.bestblockhash };
  }

  async function estimateFee(targetBlocks = 6) {
    if (!Number.isInteger(targetBlocks) || targetBlocks < 1 || targetBlocks > 1008) {
      throw new Error("Fee target must be between 1 and 1008 blocks");
    }
    await verifyMainnet();
    const result = await call("estimatesmartfee", [targetBlocks]);
    const feeRate = Number(result.feerate);
    if (!Number.isFinite(feeRate) || feeRate <= 0 || (result.errors || []).length) {
      throw new Error("Bitcoin Core has no usable fee estimate; quote is unavailable");
    }
    // Bitcoin Core reports BTC/kvB. Return a decimal string in sat/vB to avoid UI rounding.
    const satPerVbyte = (feeRate * 100_000).toFixed(3).replace(/\.?0+$/, "");
    return { satPerVbyte, estimatedBlocks: Number(result.blocks), source: "bitcoin-core-estimatesmartfee" };
  }

  async function listTreasuryUtxos(minConfirmations = 1) {
    if (!Number.isInteger(minConfirmations) || minConfirmations < 0 || minConfirmations > 100_000_000) {
      throw new Error("Invalid minimum confirmation count");
    }
    await verifyMainnet();
    const rows = await call("listunspent", [minConfirmations, 9_999_999, config.addresses, false]);
    if (!Array.isArray(rows) || rows.length > 100_000) throw new Error("Bitcoin Core returned an invalid UTXO set");
    return rows.map(row => {
      if (!config.addresses.includes(row.address) ||
          !/^[0-9a-f]{64}$/.test(row.txid || "") ||
          !Number.isInteger(row.vout) || row.vout < 0 ||
          !Number.isInteger(row.confirmations) || row.confirmations < minConfirmations ||
          typeof row.spendable !== "boolean" || typeof row.solvable !== "boolean" ||
          typeof row.safe !== "boolean" || typeof row.scriptPubKey !== "string" ||
          !/^(?:[0-9a-f]{2})+$/i.test(row.scriptPubKey)) {
        throw new Error("Bitcoin Core returned a malformed or out-of-allowlist treasury UTXO");
      }
      const coinbase = row.generated === true || row.coinbase === true;
      const satoshis = btcToSatoshis(row.amount);
      return {
        txid: row.txid,
        vout: row.vout,
        satoshis: satoshis.toString(),
        address: row.address,
        scriptPubKey: row.scriptPubKey.toLowerCase(),
        confirmations: row.confirmations,
        spendable: row.spendable,
        solvable: row.solvable,
        safe: row.safe,
        coinbase,
        eligible: row.spendable && row.solvable && row.safe &&
          (!coinbase || row.confirmations >= COINBASE_MATURITY)
      };
    });
  }

  async function verifyOutpointUnspent(txid, vout) {
    if (!/^[0-9a-f]{64}$/.test(txid) || !Number.isInteger(vout) || vout < 0) {
      throw new Error("Invalid Bitcoin UTXO outpoint");
    }
    await verifyMainnet();
    const result = await call("gettxout", [txid, vout, true]);
    return result !== null;
  }

  return Object.freeze({ verifyMainnet, estimateFee, listTreasuryUtxos, verifyOutpointUnspent });
}

export const BITCOIN_MAINNET_GENESIS_HASH = MAINNET_GENESIS;
