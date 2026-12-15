/**
 * Fail-closed Bitcoin Core Mainnet wallet RPC adapter.
 *
 * Provides private readiness, fee estimation, fixed-input PSBT construction,
 * wallet signing, finalization and output/input verification. It is not exposed
 * through public routes and does not itself reserve customer balances or
 * orchestrate a complete withdrawal lifecycle.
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

  async listSpendableUtxos({ minConfirmations = 1, maxConfirmations = 9999999 } = {}) {
    if (!Number.isInteger(minConfirmations) || minConfirmations < 1 ||
        !Number.isInteger(maxConfirmations) || maxConfirmations < minConfirmations) {
      throw Object.assign(new Error("invalid Bitcoin reserve UTXO confirmation range"), { status: 400 });
    }
    await this.readiness();
    const rows = await this.call("listunspent", [
      minConfirmations,
      maxConfirmations,
      [],
      true
    ], { wallet: true });
    if (!Array.isArray(rows)) {
      throw Object.assign(new Error("Bitcoin Core returned an invalid reserve wallet UTXO inventory"), { status: 503 });
    }
    return rows.map(row => {
      const amount = Number(row?.amount);
      const satoshis = Math.round(amount * 100000000);
      if (!/^[0-9a-f]{64}$/i.test(row?.txid || "") ||
          !Number.isSafeInteger(row?.vout) || row.vout < 0 ||
          !Number.isFinite(amount) || amount <= 0 ||
          !Number.isSafeInteger(satoshis) || satoshis <= 0 ||
          !Number.isSafeInteger(row?.confirmations) || row.confirmations < minConfirmations ||
          typeof row?.scriptPubKey !== "string" || !/^([0-9a-f]{2})+$/i.test(row.scriptPubKey) ||
          row?.spendable !== true) {
        throw Object.assign(new Error("Bitcoin Core reserve wallet returned an unsafe or incomplete UTXO"), { status: 503 });
      }
      return {
        txid: row.txid.toLowerCase(),
        vout: row.vout,
        amountSatoshis: satoshis,
        confirmations: row.confirmations,
        scriptPubKey: row.scriptPubKey.toLowerCase(),
        address: typeof row.address === "string" ? row.address : null
      };
    });
  }

  async lockReservedUtxos(inputs) {
    if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 100 ||
        inputs.some(input => !input || !/^[0-9a-f]{64}$/i.test(input.txid) ||
          !Number.isSafeInteger(input.vout) || input.vout < 0) ||
        new Set(inputs.map(input => input.txid.toLowerCase() + ":" + input.vout)).size !== inputs.length) {
      throw Object.assign(new Error("invalid reserved UTXOs to lock"), { status: 400 });
    }
    await this.readiness();
    const locked = await this.call("lockunspent", [false, inputs.map(input => ({
      txid: input.txid.toLowerCase(), vout: input.vout
    }))], { wallet: true });
    if (locked !== true) {
      throw Object.assign(new Error("Bitcoin Core did not lock every reserved withdrawal UTXO"), { status: 503 });
    }
    return { locked: true, count: inputs.length };
  }

  async createWithdrawalPsbtDraft({
    inputs, destinationAddress, amountSatoshis, feeRateSatPerVbyte
  }) {
    if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 100 ||
        inputs.some(input => !input || !/^[0-9a-f]{64}$/i.test(input.txid) ||
          !Number.isSafeInteger(input.vout) || input.vout < 0) ||
        new Set(inputs.map(input => input.txid.toLowerCase() + ":" + input.vout)).size !== inputs.length) {
      throw Object.assign(new Error("invalid candidate Bitcoin Mainnet inputs"), { status: 400 });
    }
    if (typeof destinationAddress !== "string" || destinationAddress.length < 14 ||
        destinationAddress.length > 90 ||
        !Number.isSafeInteger(amountSatoshis) || amountSatoshis < 1 ||
        amountSatoshis > 2100000000000000 ||
        !Number.isSafeInteger(feeRateSatPerVbyte) || feeRateSatPerVbyte < 1 ||
        feeRateSatPerVbyte > 5000) {
      throw Object.assign(new Error("invalid Bitcoin Mainnet withdrawal draft parameters"), { status: 400 });
    }
    await this.readiness();
    const amount = BigInt(amountSatoshis);
    const amountBtc = (amount / 100000000n).toString() + "." +
      (amount % 100000000n).toString().padStart(8, "0");
    const created = await this.call("walletcreatefundedpsbt", [
      inputs.map(input => ({ txid: input.txid.toLowerCase(), vout: input.vout })),
      { [destinationAddress]: amountBtc },
      0,
      {
        add_inputs: false,
        includeWatching: false,
        lockUnspents: false,
        replaceable: false,
        fee_rate: feeRateSatPerVbyte / 100000
      },
      true
    ], { wallet: true });
    const feeSatoshis = Math.round(Number(created?.fee) * 100000000);
    if (typeof created?.psbt !== "string" || created.psbt.length < 20 ||
        created.psbt.length > 800000 || !Number.isSafeInteger(feeSatoshis) ||
        feeSatoshis < 1 || feeSatoshis > 100000000) {
      throw Object.assign(new Error("Bitcoin Core could not construct a valid fee-quoted withdrawal PSBT"), { status: 503 });
    }
    return {
      network: "bitcoin-mainnet",
      psbt: created.psbt,
      feeSatoshis,
      inputCount: inputs.length,
      changePosition: created.changepos
    };
  }

  async signFinalizePreparedWithdrawalPsbt({
    psbt, inputs, destinationScriptPubKey, amountSatoshis, expectedFeeSatoshis
  }) {
    if (typeof psbt !== "string" || psbt.length < 20 || psbt.length > 800000 ||
        !Array.isArray(inputs) || inputs.length < 1 || inputs.length > 100 ||
        inputs.some(input => !input || !/^[0-9a-f]{64}$/i.test(input.txid) ||
          !Number.isSafeInteger(input.vout) || input.vout < 0) ||
        new Set(inputs.map(input => input.txid.toLowerCase() + ":" + input.vout)).size !== inputs.length ||
        typeof destinationScriptPubKey !== "string" || !/^([0-9a-f]{2})+$/i.test(destinationScriptPubKey) ||
        !Number.isSafeInteger(amountSatoshis) || amountSatoshis < 1 ||
        !Number.isSafeInteger(expectedFeeSatoshis) || expectedFeeSatoshis < 1) {
      throw Object.assign(new Error("invalid reserved withdrawal PSBT parameters"), { status: 400 });
    }
    await this.readiness();
    const processed = await this.call("walletprocesspsbt", [psbt, true, "ALL", true], { wallet: true });
    if (processed?.complete !== true || typeof processed?.psbt !== "string") {
      throw Object.assign(new Error("Bitcoin Mainnet reserve wallet could not fully sign the reserved withdrawal PSBT"), { status: 503 });
    }
    const finalized = await this.call("finalizepsbt", [processed.psbt, true]);
    if (finalized?.complete !== true || typeof finalized?.hex !== "string" ||
        finalized.hex.length < 20 || finalized.hex.length > 800000 ||
        finalized.hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(finalized.hex)) {
      throw Object.assign(new Error("Bitcoin Mainnet withdrawal PSBT could not be finalized"), { status: 503 });
    }
    const decoded = await this.call("decoderawtransaction", [finalized.hex]);
    const expectedInputs = inputs.map(input => input.txid.toLowerCase() + ":" + input.vout).sort();
    const decodedInputs = Array.isArray(decoded?.vin) ? decoded.vin.map(input => {
      if (!/^[0-9a-f]{64}$/i.test(input?.txid || "") ||
          !Number.isSafeInteger(input?.vout) || input.vout < 0) return "invalid";
      return input.txid.toLowerCase() + ":" + input.vout;
    }).sort() : [];
    if (decodedInputs.length !== expectedInputs.length ||
        decodedInputs.some((outpoint, index) => outpoint !== expectedInputs[index])) {
      throw Object.assign(new Error("finalized withdrawal inputs do not match the exact reserved Mainnet UTXOs"), { status: 503 });
    }
    const destinationOutputs = Array.isArray(decoded?.vout)
      ? decoded.vout.filter(output =>
          typeof output?.scriptPubKey?.hex === "string" &&
          output.scriptPubKey.hex.toLowerCase() === destinationScriptPubKey.toLowerCase())
      : [];
    const destinationValue = Number(destinationOutputs[0]?.value);
    if (destinationOutputs.length !== 1 || !Number.isFinite(destinationValue) ||
        !Number.isSafeInteger(Math.round(destinationValue * 100000000)) ||
        BigInt(Math.round(destinationValue * 100000000)) !== BigInt(amountSatoshis)) {
      throw Object.assign(new Error("finalized withdrawal does not match the exact requested Mainnet destination and amount"), { status: 503 });
    }
    let inputTotal = 0n;
    for (const input of inputs) {
      const previous = await this.call("gettxout", [input.txid.toLowerCase(), input.vout, true]);
      const value = Number(previous?.value);
      if (!Number.isFinite(value) || value <= 0 || !Number.isSafeInteger(Math.round(value * 100000000))) {
        throw Object.assign(new Error("a reserved Mainnet input is no longer unspent or has invalid value"), { status: 503 });
      }
      inputTotal += BigInt(Math.round(value * 100000000));
    }
    const outputTotal = (Array.isArray(decoded?.vout) ? decoded.vout : []).reduce((sum, output) => {
      const value = Number(output?.value);
      if (!Number.isFinite(value) || value < 0 || !Number.isSafeInteger(Math.round(value * 100000000))) {
        throw Object.assign(new Error("finalized Mainnet transaction contains an invalid output value"), { status: 503 });
      }
      return sum + BigInt(Math.round(value * 100000000));
    }, 0n);
    const actualFee = inputTotal - outputTotal;
    if (actualFee !== BigInt(expectedFeeSatoshis) || typeof decoded?.txid !== "string" ||
        !/^[0-9a-f]{64}$/i.test(decoded.txid)) {
      throw Object.assign(new Error("finalized withdrawal fee or transaction id differs from the reserved PSBT quote"), { status: 503 });
    }
    return {
      network: "bitcoin-mainnet",
      txid: decoded.txid.toLowerCase(),
      rawTransactionHex: finalized.hex.toLowerCase(),
      rawTransactionHash: await this.sha256dHex(finalized.hex),
      feeSatoshis: Number(actualFee),
      inputCount: inputs.length
    };
  }

  async createSignFinalizeWithdrawalPsbt({
    inputs,
    destinationAddress,
    destinationScriptPubKey,
    amountSatoshis,
    feeRateSatPerVbyte
  }) {
    if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 100 ||
        inputs.some(input => !input || !/^[0-9a-f]{64}$/i.test(input.txid) ||
          !Number.isSafeInteger(input.vout) || input.vout < 0) ||
        new Set(inputs.map(input => input.txid.toLowerCase() + ":" + input.vout)).size !== inputs.length) {
      throw Object.assign(new Error("invalid reserved Bitcoin Mainnet inputs"), { status: 400 });
    }
    if (typeof destinationAddress !== "string" || destinationAddress.length < 14 ||
        destinationAddress.length > 90 ||
        typeof destinationScriptPubKey !== "string" ||
        !/^([0-9a-f]{2})+$/i.test(destinationScriptPubKey) ||
        !Number.isSafeInteger(amountSatoshis) || amountSatoshis < 1 ||
        amountSatoshis > 2100000000000000 ||
        !Number.isSafeInteger(feeRateSatPerVbyte) ||
        feeRateSatPerVbyte < 1 || feeRateSatPerVbyte > 5000) {
      throw Object.assign(new Error("invalid Bitcoin Mainnet withdrawal transaction parameters"), { status: 400 });
    }

    await this.readiness();
    const amountBtc = (BigInt(amountSatoshis) / 100000000n).toString() + "." +
      (BigInt(amountSatoshis) % 100000000n).toString().padStart(8, "0");
    const feeRateBtcPerKvbyte = feeRateSatPerVbyte / 100000;
    const created = await this.call("walletcreatefundedpsbt", [
      inputs.map(input => ({ txid: input.txid.toLowerCase(), vout: input.vout })),
      { [destinationAddress]: amountBtc },
      0,
      {
        add_inputs: false,
        includeWatching: false,
        lockUnspents: true,
        replaceable: false,
        fee_rate: feeRateBtcPerKvbyte
      },
      true
    ], { wallet: true });

    if (typeof created?.psbt !== "string" || !Number.isFinite(created?.fee) ||
        created.fee < 0 || !Number.isInteger(created?.changepos) || created.changepos < -1) {
      throw Object.assign(new Error("Bitcoin Core could not construct a funded withdrawal PSBT"), { status: 503 });
    }

    const processed = await this.call("walletprocesspsbt", [created.psbt, true, "ALL", true], { wallet: true });
    if (processed?.complete !== true || typeof processed?.psbt !== "string") {
      throw Object.assign(new Error("Bitcoin Mainnet reserve wallet could not fully sign the withdrawal PSBT"), { status: 503 });
    }
    const finalized = await this.call("finalizepsbt", [processed.psbt, true]);
    if (finalized?.complete !== true || typeof finalized?.hex !== "string" ||
        finalized.hex.length < 20 || finalized.hex.length > 800000 ||
        finalized.hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(finalized.hex)) {
      throw Object.assign(new Error("Bitcoin Mainnet withdrawal PSBT could not be finalized"), { status: 503 });
    }

    const decoded = await this.call("decoderawtransaction", [finalized.hex]);
    const expectedInputs = inputs.map(input => input.txid.toLowerCase() + ":" + input.vout).sort();
    const decodedInputs = Array.isArray(decoded?.vin)
      ? decoded.vin.map(input => {
          if (!/^[0-9a-f]{64}$/i.test(input?.txid || "") ||
              !Number.isSafeInteger(input?.vout) || input.vout < 0) return "invalid";
          return input.txid.toLowerCase() + ":" + input.vout;
        }).sort()
      : [];
    if (decodedInputs.length !== expectedInputs.length ||
        decodedInputs.some((outpoint, index) => outpoint !== expectedInputs[index])) {
      throw Object.assign(new Error("finalized withdrawal inputs do not match the reserved Mainnet UTXOs"), { status: 503 });
    }
    const expectedSatoshis = BigInt(amountSatoshis);
    const destinationOutputs = Array.isArray(decoded?.vout)
      ? decoded.vout.filter(output => {
          const script = output?.scriptPubKey?.hex;
          const value = output?.value;
          return typeof script === "string" &&
            script.toLowerCase() === destinationScriptPubKey.toLowerCase() &&
            typeof value === "number" && Number.isFinite(value) &&
            Number.isSafeInteger(Math.round(value * 100000000)) &&
            BigInt(Math.round(value * 100000000)) === expectedSatoshis;
        })
      : [];
    const feeSatoshis = Math.round(created.fee * 100000000);
    if (destinationOutputs.length !== 1 || !Number.isSafeInteger(feeSatoshis) ||
        feeSatoshis < 0 || typeof decoded?.txid !== "string" ||
        !/^[0-9a-f]{64}$/i.test(decoded.txid)) {
      throw Object.assign(new Error("finalized withdrawal does not match the requested Mainnet destination, amount, or fee"), { status: 503 });
    }

    return {
      network: "bitcoin-mainnet",
      txid: decoded.txid.toLowerCase(),
      rawTransactionHex: finalized.hex.toLowerCase(),
      rawTransactionHash: await this.sha256dHex(finalized.hex),
      feeSatoshis,
      inputCount: inputs.length
    };
  }

  async sha256dHex(hex) {
    const bytes = Buffer.from(hex, "hex");
    const first = await crypto.subtle.digest("SHA-256", bytes);
    const second = await crypto.subtle.digest("SHA-256", first);
    return [...new Uint8Array(second)].reverse().map(byte => byte.toString(16).padStart(2, "0")).join("");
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
    const decoded = await this.call("decoderawtransaction", [rawTransactionHex]);
    const expectedTxid = String(decoded?.txid || "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expectedTxid)) {
      throw Object.assign(new Error("Bitcoin Core could not derive the finalized transaction id"), { status: 503 });
    }
    try {
      const txid = await this.call("sendrawtransaction", [rawTransactionHex]);
      if (typeof txid !== "string" || !/^[0-9a-f]{64}$/i.test(txid) ||
          txid.toLowerCase() !== expectedTxid) {
        throw Object.assign(new Error("Bitcoin Core returned an unexpected transaction id"), { status: 503 });
      }
      return { txid: txid.toLowerCase(), network: "bitcoin-mainnet", alreadyKnown: false };
    } catch (broadcastError) {
      // Crash recovery: if the exact signed transaction reached the node before
      // the worker persisted its broadcast state, recognize it instead of
      // constructing or signing a second transaction.
      try {
        await this.call("getmempoolentry", [expectedTxid]);
        return { txid: expectedTxid, network: "bitcoin-mainnet", alreadyKnown: true };
      } catch {}
      try {
        const known = await this.call("gettransaction", [expectedTxid, true], { wallet: true });
        if (known && Number.isSafeInteger(known.confirmations) && known.confirmations >= 0) {
          return { txid: expectedTxid, network: "bitcoin-mainnet", alreadyKnown: true };
        }
      } catch {}
      throw broadcastError;
    }
  }
}
