import { address as btcAddress, Transaction, networks } from "bitcoinjs-lib";

const SATS_PER_BTC = 100_000_000n;
const TXID_RE = /^[0-9a-f]{64}$/;
const HEX_RE = /^(?:[0-9a-f]{2})+$/i;

function btcToSats(value) {
  const text = String(value);
  const match = /^(0|[1-9][0-9]*)(?:\\.([0-9]{1,8}))?$/.exec(text);
  if (!match) throw new Error("Bitcoin Core returned an invalid BTC amount");
  return (BigInt(match[1]) * SATS_PER_BTC + BigInt((match[2] || "").padEnd(8, "0") || "0")).toString();
}

function satsToBtc(value) {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2_100_000_000_000_000) {
    throw new Error("withdrawal amount is outside the supported satoshi range");
  }
  const sats = BigInt(value);
  return (sats / SATS_PER_BTC).toString() + "." + (sats % SATS_PER_BTC).toString().padStart(8, "0");
}

function scriptFor(address) {
  try { return btcAddress.toOutputScript(address, networks.bitcoin); }
  catch { throw new Error("signer destination or change address is not valid Bitcoin Mainnet"); }
}

export function createBitcoinCoreWalletRpc({ url, username, password, walletName, fetchImpl = fetch, timeoutMs = 20_000 }) {
  if (typeof url !== "string" || !/^https?:\\/\\//i.test(url)) throw new Error("Bitcoin Core RPC URL is required");
  const parsed = new URL(url);
  const privateHost = ["localhost", "127.0.0.1", "::1"].includes(parsed.hostname) || parsed.hostname.endsWith(".railway.internal");
  if (parsed.protocol !== "https:" && !privateHost) throw new Error("Bitcoin Core wallet RPC credentials require HTTPS or private Railway networking");
  if (!username || !password || !walletName || typeof fetchImpl !== "function") throw new Error("Bitcoin Core wallet RPC credentials and wallet name are required");
  const walletUrl = new URL(url);
  walletUrl.pathname = walletUrl.pathname.replace(/\\/$/, "") + "/wallet/" + encodeURIComponent(walletName);
  let id = 0;
  async function call(method, params = [], wallet = false) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(wallet ? walletUrl.toString() : url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Basic " + Buffer.from(username + ":" + password).toString("base64"),
        },
        body: JSON.stringify({ jsonrpc: "1.0", id: ++id, method, params }),
        signal: controller.signal,
      });
      if (!response?.ok) throw new Error("Bitcoin Core wallet RPC HTTP failure");
      const payload = await response.json();
      if (!payload || payload.error) {
        const error = new Error("Bitcoin Core wallet RPC method failed: " + (payload?.error?.code ?? "unknown"));
        error.rpcCode = payload?.error?.code ?? null;
        throw error;
      }
      return payload.result;
    } catch (error) {
      if (error?.name === "AbortError") throw new Error("Bitcoin Core wallet RPC request timed out");
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  return Object.freeze({ call });
}

export function createBitcoinMainnetCoreWalletSigner({ rpc, changeAddress }) {
  if (!rpc || typeof rpc.call !== "function") throw new Error("Bitcoin Core wallet RPC adapter is required");
  const changeScript = scriptFor(changeAddress);
  return Object.freeze({
    async signPsbt({ network, destination, amount_sats, max_fee_sats, fee_rate_sat_vbyte, reserved_inputs }) {
      if (network !== "bitcoin-mainnet") throw new Error("signer only accepts Bitcoin Mainnet");
      const amount = Number(amount_sats), maxFee = Number(max_fee_sats), feeRate = Number(fee_rate_sat_vbyte);
      if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 2_100_000_000_000_000 ||
          !Number.isSafeInteger(maxFee) || maxFee <= 0 || maxFee > 2_100_000_000_000_000 ||
          !Number.isSafeInteger(feeRate) || feeRate < 1 || feeRate > 100_000) {
        throw new Error("invalid approved amount, fee cap, or fee rate");
      }
      const destinationScript = scriptFor(destination);
      if (!Array.isArray(reserved_inputs) || reserved_inputs.length < 1 || reserved_inputs.length > 100) {
        throw new Error("one to 100 database-reserved Bitcoin inputs are required");
      }
      const seen = new Set();
      const inputs = reserved_inputs.map((input) => {
        const txid = String(input?.txid || "").toLowerCase();
        const vout = Number(input?.vout);
        if (!TXID_RE.test(txid) || !Number.isSafeInteger(vout) || vout < 0 || vout > 0xffffffff) {
          throw new Error("invalid reserved Bitcoin outpoint");
        }
        const key = txid + ":" + vout;
        if (seen.has(key)) throw new Error("duplicate reserved Bitcoin outpoint");
        seen.add(key);
        return { txid, vout, sequence: 0xfffffffd };
      });

      const chain = await rpc.call("getblockchaininfo");
      if (chain?.chain !== "main") throw new Error("Bitcoin Core wallet signer is not connected to Bitcoin Mainnet");
      const wallet = await rpc.call("getwalletinfo", [], true);
      if (!wallet || (Object.hasOwn(wallet, "unlocked_until") && Number(wallet.unlocked_until) <= 0)) {
        throw new Error("Bitcoin Core signing wallet is locked or unavailable");
      }

      const funded = await rpc.call("walletcreatefundedpsbt", [
        inputs,
        [{ [destination]: satsToBtc(amount) }],
        0,
        {
          add_inputs: false,
          changeAddress,
          fee_rate: feeRate * 0.00001,
          lockUnspents: false,
          replaceable: true,
        },
        true,
      ], true);
      if (!funded || typeof funded.psbt !== "string" || !funded.psbt || funded.fee == null) {
        throw new Error("Bitcoin Core did not return a funded PSBT");
      }
      const feeSats = btcToSats(funded.fee);
      if (BigInt(feeSats) > BigInt(maxFee)) throw new Error("Bitcoin Core PSBT fee exceeds the approved fee ceiling");

      const processed = await rpc.call("walletprocesspsbt", [funded.psbt, true, "ALL", true], true);
      if (!processed || typeof processed.psbt !== "string") throw new Error("Bitcoin Core did not process the PSBT");
      const finalized = await rpc.call("finalizepsbt", [processed.psbt, true], true);
      if (!finalized || finalized.complete !== true || typeof finalized.hex !== "string" ||
          finalized.hex.length % 2 !== 0 || !HEX_RE.test(finalized.hex)) {
        throw new Error("Bitcoin Core could not completely finalize the PSBT");
      }

      const tx = Transaction.fromHex(finalized.hex);
      if (tx.ins.length !== inputs.length) throw new Error("finalized transaction input count differs from reserved UTXOs");
      const actualInputs = tx.ins.map((input) => Buffer.from(input.hash).reverse().toString("hex") + ":" + input.index).sort();
      const expectedInputs = inputs.map((input) => input.txid + ":" + input.vout).sort();
      if (actualInputs.some((value, index) => value !== expectedInputs[index])) {
        throw new Error("finalized transaction spends inputs outside the reserved UTXO set");
      }
      let destinationOutputs = 0, destinationValue = 0n;
      for (const output of tx.outs) {
        const script = output.script;
        if (script.equals(destinationScript)) {
          destinationOutputs++;
          destinationValue += BigInt(output.value);
        } else if (!script.equals(changeScript)) {
          throw new Error("finalized transaction contains a non-destination output outside the approved change address");
        }
      }
      if (destinationOutputs !== 1 || destinationValue !== BigInt(amount)) {
        throw new Error("finalized transaction does not pay the exact approved destination amount");
      }

      return Object.freeze({
        network: "bitcoin-mainnet",
        signed: true,
        broadcast: false,
        txid: tx.getId(),
        raw_tx_hex: finalized.hex.toLowerCase(),
        fee_sats: feeSats,
        reserved_inputs: inputs.map(({ txid, vout }) => ({ txid, vout })),
      });
    },
  });
}

export function createBitcoinMainnetSignerHttpHandler({ signer, apiToken, maxBodyBytes = 16_384 }) {
  if (!signer || typeof signer.signPsbt !== "function" || typeof apiToken !== "string" || apiToken.length < 32) {
    throw new Error("isolated signer and a 32-character API token are required");
  }
  return async function handle(request) {
    const url = new URL(request.url);
    if (url.pathname !== "/sign" || request.method !== "POST") {
      return Response.json({ error: "not found" }, { status: 404, headers: { "cache-control": "no-store" } });
    }
    if (request.headers.get("x-bitcoin-signer-token") !== apiToken) {
      return Response.json({ error: "unauthorized" }, { status: 401, headers: { "cache-control": "no-store" } });
    }
    if (!(request.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) {
      return Response.json({ error: "application/json required" }, { status: 415 });
    }
    const declared = Number(request.headers.get("content-length") || 0);
    if (declared > maxBodyBytes) return Response.json({ error: "request too large" }, { status: 413 });
    const raw = await request.text();
    if (!raw || raw.length > maxBodyBytes) return Response.json({ error: "invalid request size" }, { status: 413 });
    let body;
    try { body = JSON.parse(raw); } catch { return Response.json({ error: "invalid JSON" }, { status: 400 }); }
    try {
      const result = await signer.signPsbt(body);
      return Response.json(result, { headers: { "cache-control": "no-store" } });
    } catch (error) {
      return Response.json({ error: error?.message || "signing failed" }, { status: 422, headers: { "cache-control": "no-store" } });
    }
  };
}

if (import.meta.main) {
  const apiToken = Bun.env.BITCOIN_MAINNET_SIGNER_API_TOKEN || "";
  const rpc = createBitcoinCoreWalletRpc({
    url: Bun.env.BITCOIN_MAINNET_RPC_URL || "",
    username: Bun.env.BITCOIN_MAINNET_RPC_USERNAME || "",
    password: Bun.env.BITCOIN_MAINNET_RPC_PASSWORD || "",
    walletName: Bun.env.BITCOIN_MAINNET_WALLET_NAME || "",
  });
  const signer = createBitcoinMainnetCoreWalletSigner({
    rpc,
    changeAddress: Bun.env.BITCOIN_MAINNET_CHANGE_ADDRESS || "",
  });
  const handle = createBitcoinMainnetSignerHttpHandler({ signer, apiToken });
  const port = Number(Bun.env.PORT || 3010);
  Bun.serve({ hostname: "0.0.0.0", port, fetch: handle });
  console.log("Isolated Bitcoin Mainnet Core wallet signer listening on private service port", port);
}
