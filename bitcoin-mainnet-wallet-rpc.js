/**
 * Fail-closed Bitcoin Core Mainnet wallet RPC adapter.
 *
 * This module is deliberately not wired to public routes or withdrawal workers.
 * It provides a narrowly scoped readiness check and a gated broadcast primitive;
 * it does not create/sign transactions or reserve customer/custody funds.
 */
function configFromEnv(env = Bun.env) {
  const endpoint = String(env.BTC_MAINNET_WALLET_RPC_URL || "").trim();
  const username = String(env.BTC_MAINNET_WALLET_RPC_USER || "");
  const password = String(env.BTC_MAINNET_WALLET_RPC_PASSWORD || "");
  const wallet = String(env.BTC_MAINNET_WALLET_NAME || "").trim();

  if (!endpoint || !username || !password || !wallet) {
    throw Object.assign(new Error("Bitcoin Mainnet wallet RPC is not fully configured"), { status: 503 });
  }

  let parsed;
  try { parsed = new URL(endpoint); }
  catch { throw Object.assign(new Error("Bitcoin Mainnet wallet RPC URL is invalid"), { status: 503 }); }

  const local = ["localhost", "127.0.0.1", "::1"].includes(parsed.hostname);
  const privateRailway = parsed.hostname.endsWith(".railway.internal");
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && (local || privateRailway))) {
    throw Object.assign(new Error("Bitcoin Mainnet wallet RPC must use HTTPS or a private local network"), { status: 503 });
  }
  return { endpoint: parsed, username, password, wallet };
}

export class BitcoinMainnetWalletRpc {
  constructor({ endpoint, username, password, wallet, fetchImpl = fetch, timeoutMs = 10000 }) {
    this.endpoint = endpoint instanceof URL ? endpoint : new URL(endpoint);
    this.username = username;
    this.password = password;
    this.wallet = wallet;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.nextId = 1;
  }

  static fromEnvironment(env = Bun.env, options = {}) {
    return new BitcoinMainnetWalletRpc({ ...configFromEnv(env), ...options });
  }

  async call(method, params = [], { wallet = false } = {}) {
    if (!/^[a-z][a-z0-9_]*$/i.test(method) || !Array.isArray(params)) {
      throw Object.assign(new Error("invalid Bitcoin Core RPC call"), { status: 400 });
    }
    const url = new URL(this.endpoint);
    url.pathname = wallet
      ? `/wallet/${encodeURIComponent(this.wallet)}`
      : (url.pathname.replace(/\/$/, "") || "/");
    const auth = Buffer.from(`${this.username}:${this.password}`).toString("base64");
    let response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: `Basic ${auth}`,
          "content-type": "application/json"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: this.nextId++, method, params }),
        signal: AbortSignal.timeout(this.timeoutMs)
      });
    } catch {
      throw Object.assign(new Error("Bitcoin Mainnet wallet RPC is unreachable"), { status: 503 });
    }
    if (!response.ok) {
      throw Object.assign(new Error(`Bitcoin Mainnet wallet RPC returned HTTP ${response.status}`), { status: 503 });
    }
    let payload;
    try { payload = await response.json(); }
    catch { throw Object.assign(new Error("Bitcoin Mainnet wallet RPC returned invalid JSON"), { status: 503 }); }
    if (payload?.error) {
      const error = new Error("Bitcoin Core RPC rejected the request");
      error.status = 503;
      error.rpcCode = Number(payload.error.code) || undefined;
      throw error;
    }
    if (!Object.hasOwn(payload || {}, "result")) {
      throw Object.assign(new Error("Bitcoin Mainnet wallet RPC response is incomplete"), { status: 503 });
    }
    return payload.result;
  }

  async readiness() {
    const [chain, wallet] = await Promise.all([
      this.call("getblockchaininfo"),
      this.call("getwalletinfo", [], { wallet: true })
    ]);
    if (chain?.chain !== "main") {
      throw Object.assign(new Error("Bitcoin Core is not connected to Bitcoin Mainnet"), { status: 503 });
    }
    if (chain?.initialblockdownload !== false || !Number.isSafeInteger(chain?.blocks) ||
        !Number.isSafeInteger(chain?.headers) || chain.blocks < 1 || chain.headers < chain.blocks) {
      throw Object.assign(new Error("Bitcoin Mainnet node is not fully synchronized"), { status: 503 });
    }
    if (!wallet || typeof wallet.walletname !== "string" || wallet.walletname !== this.wallet) {
      throw Object.assign(new Error("configured Bitcoin Mainnet wallet is not loaded"), { status: 503 });
    }
    return {
      ready: true,
      chain: "main",
      blocks: chain.blocks,
      headers: chain.headers,
      wallet: wallet.walletname
    };
  }

  async estimateFeeRateSatPerVbyte(targetBlocks = 6) {
    if (!Number.isInteger(targetBlocks) || targetBlocks < 1 || targetBlocks > 1008) {
      throw Object.assign(new Error("invalid Bitcoin fee confirmation target"), { status: 400 });
    }
    await this.readiness();
    const estimate = await this.call("estimatesmartfee", [targetBlocks, "CONSERVATIVE"]);
    const btcPerKvbyte = Number(estimate?.feerate);
    if (!Number.isFinite(btcPerKvbyte) || btcPerKvbyte <= 0 || btcPerKvbyte > 0.05) {
      throw Object.assign(new Error("Bitcoin Mainnet fee estimate is unavailable or outside policy bounds"), { status: 503 });
    }
    // Bitcoin Core reports BTC/kvB. Convert to sat/vB and round upward so
    // the caller never underpays because of fractional satoshis per vbyte.
    const satPerVbyte = Math.ceil(btcPerKvbyte * 100000);
    if (!Number.isSafeInteger(satPerVbyte) || satPerVbyte < 1 || satPerVbyte > 5000) {
      throw Object.assign(new Error("Bitcoin Mainnet fee estimate is outside policy bounds"), { status: 503 });
    }
    return {
      network: "bitcoin-mainnet",
      targetBlocks,
      satPerVbyte,
      source: "bitcoincore-estimatesmartfee",
      errors: Array.isArray(estimate?.errors) ? estimate.errors.slice(0, 3) : []
    };
  }

  async broadcastFinalizedTransaction(rawTransactionHex) {
    if (Bun.env.BTC_MAINNET_BROADCAST_ENABLED !== "true") {
      throw Object.assign(new Error("Bitcoin Mainnet broadcasting is disabled"), { status: 503 });
    }
    if (typeof rawTransactionHex !== "string" || rawTransactionHex.length < 20 ||
        rawTransactionHex.length > 800000 || rawTransactionHex.length % 2 !== 0 ||
        !/^[0-9a-f]+$/i.test(rawTransactionHex)) {
      throw Object.assign(new Error("invalid finalized Bitcoin transaction hex"), { status: 400 });
    }
    await this.readiness();
    const txid = await this.call("sendrawtransaction", [rawTransactionHex]);
    if (typeof txid !== "string" || !/^[0-9a-f]{64}$/i.test(txid)) {
      throw Object.assign(new Error("Bitcoin Core returned an invalid transaction id"), { status: 503 });
    }
    return { txid: txid.toLowerCase(), network: "bitcoin-mainnet" };
  }
}
