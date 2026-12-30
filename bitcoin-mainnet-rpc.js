const SATOSHIS_PER_BTC = 100_000_000n;
const BTC_DECIMAL_RE = /^(0|[1-9][0-9]*)(?:\.([0-9]{1,8}))?$/;

function decimalString(value) {
  let decimal = String(value);
  if (/e/i.test(decimal)) {
    const [coefficient, exponentText] = decimal.toLowerCase().split("e");
    const exponent = Number(exponentText);
    const [whole, fraction = ""] = coefficient.split(".");
    const digits = whole + fraction;
    const point = whole.length + exponent;
    decimal = point <= 0
      ? "0." + "0".repeat(-point) + digits
      : point >= digits.length
        ? digits + "0".repeat(point - digits.length)
        : digits.slice(0, point) + "." + digits.slice(point);
  }
  return decimal;
}

function btcToSatoshis(value) {
  const decimal = decimalString(value);
  const match = BTC_DECIMAL_RE.exec(decimal);
  if (!match) throw new Error("Bitcoin Core returned an invalid BTC amount");
  const whole = BigInt(match[1]);
  const fraction = BigInt((match[2] ?? "").padEnd(8, "0") || "0");
  return (whole * SATOSHIS_PER_BTC + fraction).toString();
}

/**
 * Minimal, fail-closed Bitcoin Core JSON-RPC adapter for Bitcoin Mainnet.
 * Credentials are supplied by the runtime secret manager and are never logged.
 */
export function createBitcoinMainnetRpc({ url, username, password, fetchImpl = fetch, timeoutMs = 10_000 }) {
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) throw new Error("Bitcoin Core RPC URL is required");
  const parsedUrl = new URL(url);
  const localOrPrivate = ["localhost", "127.0.0.1", "::1"].includes(parsedUrl.hostname) ||
    parsedUrl.hostname.endsWith(".railway.internal");
  if (parsedUrl.protocol !== "https:" && !localOrPrivate) {
    throw new Error("Bitcoin Core RPC credentials require HTTPS outside loopback or private Railway networking");
  }
  const chainstackKeyProtected = parsedUrl.protocol === "https:" &&
    parsedUrl.hostname === "bitcoin-mainnet.core.chainstack.com" &&
    parsedUrl.pathname.split("/").filter(Boolean).length === 1 &&
    parsedUrl.pathname.length > 1;
  const hasBasicAuth = typeof username === "string" && username.length > 0 &&
    typeof password === "string" && password.length > 0;
  if (!chainstackKeyProtected && !hasBasicAuth) {
    throw new Error("Bitcoin Core RPC credentials are required");
  }
  if ((typeof username === "string" && username.length > 0) !==
      (typeof password === "string" && password.length > 0)) {
    throw new Error("both Bitcoin Core RPC username and password are required for Basic Auth");
  }
  if (typeof fetchImpl !== "function" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 100) {
    throw new Error("valid Bitcoin Core RPC transport and timeout are required");
  }

  let requestId = 0;
  async function call(method, params = []) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: (() => {
          const headers = { "content-type": "application/json" };
          if (hasBasicAuth) {
            headers.authorization = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
          }
          return headers;
        })(),
        body: JSON.stringify({ jsonrpc: "1.0", id: ++requestId, method, params }),
        signal: controller.signal,
      });
      if (!response || !response.ok) throw new Error(`Bitcoin Core RPC HTTP failure (${response?.status ?? "no response"})`);
      const payload = await response.json();
      if (!payload || payload.error) {
        const error = new Error(`Bitcoin Core RPC method failed: ${payload?.error?.code ?? "unknown"}`);
        error.rpcCode = payload?.error?.code ?? null;
        throw error;
      }
      return payload.result;
    } catch (error) {
      if (error?.name === "AbortError") throw new Error("Bitcoin Core RPC request timed out");
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  return Object.freeze({
    async verifyMainnet() {
      const info = await call("getblockchaininfo");
      if (!info || info.chain !== "main") throw new Error("Bitcoin Core is not on Bitcoin Mainnet");
      return Object.freeze({ chain: info.chain, blocks: info.blocks, bestBlockHash: info.bestblockhash });
    },
    async verifyObserverReady() {
      const info = await call("getindexinfo");
      if (!info || !info.txindex || info.txindex.synced !== true) {
        throw new Error("Bitcoin Core txindex must be enabled and fully synchronized for reliable confirmation/reorg observation");
      }
      return Object.freeze({ txindexSynced: true, txindexBestBlock: info.txindex.best_block_height ?? null });
    },
    async getTxOut(txid, vout) {
      if (!/^[0-9a-f]{64}$/.test(txid) || !Number.isSafeInteger(vout) || vout < 0) {
        throw new Error("invalid Bitcoin Mainnet outpoint");
      }
      const result = await call("gettxout", [txid, vout, true]);
      if (result === null) return null;
      if (!result || !result.scriptPubKey?.hex || !Number.isSafeInteger(result.confirmations)) {
        throw new Error("Bitcoin Core returned incomplete gettxout data");
      }
      return Object.freeze({
        spent: false,
        valueSatoshis: btcToSatoshis(result.value),
        scriptPubKeyHex: String(result.scriptPubKey.hex).toLowerCase(),
        confirmations: result.confirmations,
      });
    },
    async sendRawTransaction(rawTxHex) {
      if (typeof rawTxHex !== "string" || rawTxHex.length % 2 !== 0 || !/^(?:[0-9a-f]{2})+$/i.test(rawTxHex)) {
        throw new Error("invalid signed transaction hex");
      }
      const txid = await call("sendrawtransaction", [rawTxHex]);
      if (typeof txid !== "string" || !/^[0-9a-f]{64}$/.test(txid)) {
        throw new Error("Bitcoin Core returned an invalid broadcast TXID");
      }
      return txid;
    },
    async getRawTransaction(txid) {
      if (typeof txid !== "string" || !/^[0-9a-f]{64}$/.test(txid)) {
        throw new Error("invalid Bitcoin Mainnet transaction ID");
      }
      const result = await call("getrawtransaction", [txid, true]);
      if (!result || result.txid !== txid || typeof result.hex !== "string" ||
          result.hex.length % 2 !== 0 || !/^(?:[0-9a-f]{2})+$/i.test(result.hex)) {
        throw new Error("Bitcoin Core returned an invalid raw transaction lookup");
      }
      return Object.freeze({ txid: result.txid, rawTxHex: result.hex.toLowerCase() });
    },
    async getTransactionObservation(txid) {
      if (typeof txid !== "string" || !/^[0-9a-f]{64}$/.test(txid)) {
        throw new Error("invalid Bitcoin Mainnet transaction ID");
      }
      let transaction = null;
      try {
        transaction = await call("getrawtransaction", [txid, true]);
      } catch (error) {
        if (error?.rpcCode !== -5) throw error;
      }
      if (transaction) {
        if (transaction.txid !== txid || !Number.isSafeInteger(transaction.confirmations)) {
          throw new Error("Bitcoin Core returned invalid transaction observation data");
        }
        if (transaction.confirmations > 0 && typeof transaction.blockhash === "string") {
          const header = await call("getblockheader", [transaction.blockhash, true]);
          if (!header || !Number.isSafeInteger(header.height) || !Number.isSafeInteger(header.confirmations)) {
            throw new Error("Bitcoin Core returned invalid canonical block header data");
          }
          return Object.freeze({
            txid,
            confirmations: Math.max(0, transaction.confirmations),
            blockHash: transaction.blockhash,
            blockHeight: header.height,
            canonical: header.confirmations >= 0,
            inMempool: false,
          });
        }
        try {
          await call("getmempoolentry", [txid]);
          return Object.freeze({ txid, confirmations: 0, blockHash: null, blockHeight: null, canonical: true, inMempool: true });
        } catch (error) {
          if (error?.rpcCode !== -5) throw error;
          return Object.freeze({ txid, confirmations: 0, blockHash: null, blockHeight: null, canonical: false, inMempool: false });
        }
      }
      try {
        await call("getmempoolentry", [txid]);
        return Object.freeze({ txid, confirmations: 0, blockHash: null, blockHeight: null, canonical: true, inMempool: true });
      } catch (error) {
        if (error?.rpcCode === -5) {
          return Object.freeze({ txid, confirmations: 0, blockHash: null, blockHeight: null, canonical: false, inMempool: false });
        }
        throw error;
      }
    },
    async testMempoolAccept(rawTxHex) {
      if (typeof rawTxHex !== "string" || rawTxHex.length % 2 !== 0 || !/^(?:[0-9a-f]{2})+$/i.test(rawTxHex)) {
        throw new Error("invalid signed transaction hex");
      }
      const results = await call("testmempoolaccept", [[rawTxHex]]);
      if (!Array.isArray(results) || results.length !== 1 || typeof results[0]?.allowed !== "boolean") {
        throw new Error("Bitcoin Core returned an invalid testmempoolaccept response");
      }
      return Object.freeze({
        allowed: results[0].allowed,
        txid: results[0].txid ?? null,
        rejectReason: results[0]["reject-reason"] ?? null,
      });
    },
  });
}
