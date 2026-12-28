import postgres from "postgres";
import { address as btcAddress, networks as btcNetworks } from "bitcoinjs-lib";
import { quoteNativeBtcToBnb } from "./native-btc-bnb-conversion.js";

const DATABASE_URL = Bun.env.DATABASE_URL || "";
const SESSION_COOKIE = "btc_session";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const EXPECTED_BNB_PAYOUT_ASSETS = Object.freeze({
  BNB: Object.freeze({ address: "0x0000000000000000000000000000000000000000", decimals: 18, payoutMode: "native" }),
  BTCB: Object.freeze({ address: "0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c", decimals: 18, payoutMode: "erc20" }),
  USDT: Object.freeze({ address: "0x55d398326f99059fF775485246999027B3197955", decimals: 18, payoutMode: "erc20" })
});
let sql;
const attempts = new Map();

function db() {
  if (!DATABASE_URL) return null;
  if (!sql) sql = postgres(DATABASE_URL, { max: 10, idle_timeout: 20, connect_timeout: 10 });
  return sql;
}

function json(data, status = 200, extraHeaders = {}) {
  return Response.json(data, { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff", ...extraHeaders } });
}

function rateLimited(key) {
  const now = Date.now();
  const entry = attempts.get(key);
  if (!entry || now - entry.startedAt > 10 * 60 * 1000) {
    attempts.set(key, { startedAt: now, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > 10;
}

function clientKey(req) {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
}

// Railway terminates HTTPS before forwarding requests to Bun. Compare the
// browser Origin with the externally visible host, not Bun's internal URL scheme.
function isSameOriginRequest(req, requestUrl) {
  const rawOrigin = req.headers.get("origin");
  if (!rawOrigin) return false;
  let origin;
  try { origin = new URL(rawOrigin); } catch { return false; }
  const forwardedHost = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const expectedHost = (forwardedHost || requestUrl.host || req.headers.get("host") || "").toLowerCase();
  if (!expectedHost || origin.host.toLowerCase() !== expectedHost) return false;
  if (origin.protocol === "https:") return true;
  return requestUrl.hostname === "localhost" && origin.protocol === "http:";
}

async function readJson(req) {
  const type = (req.headers.get("content-type") || "").toLowerCase();
  if (!type.startsWith("application/json")) return { error: "application/json required" };
  const raw = await req.text();
  if (raw.length > 8192) return { error: "request too large" };
  try { return JSON.parse(raw); } catch { return { error: "invalid JSON" }; }
}

function cookieValue(req) {
  const raw = req.headers.get("cookie") || "";
  for (const part of raw.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === SESSION_COOKIE) return rest.join("=");
  }
  return "";
}

async function sha256(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Buffer.from(digest);
}

export function nativeDepositAddressListing() {
  return {
    addresses: [],
    enabled: false,
    warning: "Native BTC deposits are disabled until V31 address derivation and on-chain ownership verification are complete. Do not send funds to previously generated addresses."
  };
}

export async function verifyNativeDepositAddressProof() {
  // The former "btc" + SHA256(Ed25519 public key) format is not a Bitcoin
  // Mainnet address and must never be accepted for real deposits. Address
  // derivation and ownership proof must use the chain's reviewed secp256k1 /
  // Bitcoin-compatible address implementation before this can be enabled.
  return false;
}

export async function verifyWalletLoginProof({ address, nonce, publicKeyHex, signatureHex }) {
  if (typeof address !== "string" || !/^btc[0-9a-f]{64}$/.test(address) ||
      typeof nonce !== "string" || !/^[A-Za-z0-9_-]{40,60}$/.test(nonce) ||
      typeof publicKeyHex !== "string" || !/^[0-9a-f]{64}$/i.test(publicKeyHex) ||
      typeof signatureHex !== "string" || !/^[0-9a-f]{128}$/i.test(signatureHex)) return false;
  const publicKey = Buffer.from(publicKeyHex, "hex");
  const addressDigest = Buffer.from(await crypto.subtle.digest("SHA-256", publicKey)).toString("hex");
  if ("btc" + addressDigest !== address) return false;
  try {
    const key = await crypto.subtle.importKey("raw", publicKey, { name: "Ed25519" }, false, ["verify"]);
    const message = "BTC-WALLET-LOGIN-V1|" + address + "|" + nonce;
    return await crypto.subtle.verify({ name: "Ed25519" }, key, Buffer.from(signatureHex, "hex"), new TextEncoder().encode(message));
  } catch { return false; }
}

function setCookie(token, maxAge = SESSION_TTL_SECONDS) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

function clearCookie() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

async function currentUser(req, client) {
  const token = cookieValue(req);
  if (!/^[A-Za-z0-9_-]{40,100}$/.test(token)) return null;
  const tokenHash = await sha256(token);
  const rows = await client`
    SELECT u.id, u.email, u.created_at
    FROM auth_sessions s
    JOIN app_users u ON u.id = s.user_id
    WHERE s.token_hash = ${tokenHash}
      AND s.revoked_at IS NULL
      AND s.expires_at > now()
      AND u.status = 'active'
    LIMIT 1
  `;
  return rows[0] || null;
}

export async function authenticateAccountRequest(req) {
  const client = db();
  if (!client) return { error: "database unavailable", status: 503 };
  try {
    const user = await currentUser(req, client);
    return user ? { user } : { error: "authentication required", status: 401 };
  } catch {
    return { error: "authentication service unavailable", status: 503 };
  }
}


async function readBnbMainnetQuoteBlock() {
  const rpcUrl = Bun.env.BNB_MAINNET_RPC_URL || "";
  if (!rpcUrl) throw Object.assign(new Error("BNB Mainnet RPC is not configured"), { status: 503 });
  let endpoint;
  try { endpoint = new URL(rpcUrl); } catch { throw Object.assign(new Error("BNB Mainnet RPC URL is invalid"), { status: 503 }); }
  if (endpoint.protocol !== "https:") throw Object.assign(new Error("HTTPS BNB Mainnet RPC is required"), { status: 503 });
  const call = async (method) => {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }),
      signal: AbortSignal.timeout(6000)
    });
    if (!response.ok) throw new Error("BNB Mainnet RPC request failed");
    const data = await response.json();
    if (data.error || typeof data.result !== "string") throw new Error("BNB Mainnet RPC returned an invalid response");
    return data.result;
  };
  try {
    const chainId = await call("eth_chainId");
    if (chainId.toLowerCase() !== "0x38") throw new Error("RPC endpoint is not BNB Smart Chain Mainnet (chain ID 56)");
    const blockHex = await call("eth_blockNumber");
    if (!/^0x[0-9a-f]+$/i.test(blockHex)) throw new Error("BNB Mainnet block number is invalid");
    const block = BigInt(blockHex);
    if (block <= 0n) throw new Error("BNB Mainnet block number is unavailable");
    return block.toString();
  } catch (error) {
    throw Object.assign(new Error(error.message || "BNB Mainnet RPC unavailable"), { status: 503 });
  }
}

async function callMainnetWithdrawalWorker(route, body) {
  const raw = Bun.env.WITHDRAWAL_WORKER_URL || "";
  const token = Bun.env.WITHDRAWAL_WORKER_STATUS_TOKEN || "";
  if (!raw || !token) throw Object.assign(new Error("Bitcoin Mainnet withdrawal service is not configured"), { status:503 });
  let base;
  try { base = new URL(raw); } catch { throw Object.assign(new Error("Bitcoin Mainnet withdrawal service URL is invalid"), { status:503 }); }
  if (base.protocol !== "http:" || !base.hostname.endsWith(".railway.internal") || base.username || base.password || base.search || base.hash) throw Object.assign(new Error("Bitcoin Mainnet withdrawal service must use a private Railway URL"), { status:503 });
  const response = await fetch(new URL(route, base.origin), { method:"POST", redirect:"error", signal:AbortSignal.timeout(15000), headers:{ authorization:"Bearer " + token, "content-type":"application/json", accept:"application/json" }, body:JSON.stringify(body) });
  const payload = await response.json().catch(() => ({ error:"withdrawal worker returned invalid JSON" }));
  if (!response.ok) throw Object.assign(new Error(payload.error || "Bitcoin Mainnet withdrawal service rejected the request"), { status:response.status });
  return payload;
}
export async function handleAccountRequest(req) {
  const url = new URL(req.url);
  const path = url.pathname;
  if (!path.startsWith("/api/account/")) return null;
  if (!["GET", "POST"].includes(req.method)) return json({ error: "method not allowed" }, 405, { allow: "GET, POST" });
  const client = db();
  if (!client) return json({ error: "account service unavailable: DATABASE_URL is not configured" }, 503);

  try {

    if (path === "/api/account/bitcoin-mainnet/withdrawal/request" && req.method === "POST") {
      if (!isSameOriginRequest(req, url)) return json({ error:"same-origin request required" },403);
      const user = await currentUser(req, client);
      if (!user) return json({ error:"authentication required" },401);
      const body = await readJson(req);
      if (body.error) return json({ error:body.error },400);
      if (!body || Object.keys(body).some(k => !["destination","amountSats","idempotencyKey"].includes(k)) ||
          typeof body.destination !== "string" || typeof body.amountSats !== "string" ||
          !/^[1-9][0-9]{0,14}$/.test(body.amountSats) ||
          !/^[0-9a-f-]{36}$/i.test(body.idempotencyKey || "")) {
        return json({ error:"invalid Bitcoin Mainnet withdrawal request" },400);
      }
      try { btcAddress.toOutputScript(body.destination, btcNetworks.bitcoin); }
      catch { return json({ error:"destination is not a valid Bitcoin Mainnet address" },400); }
      const result = await client.begin(async tx => {
        const [network] = await tx`
          SELECT n.id FROM exchange_networks n
          JOIN exchange_assets a ON a.id=n.native_asset_id
          WHERE n.id='bitcoin-mainnet' AND n.family='bitcoin'
            AND n.chain_id='mainnet' AND n.native_asset_id='bitcoin-mainnet'
            AND n.withdrawal_enabled=FALSE AND n.bridge_enabled=FALSE
            AND a.id='bitcoin-mainnet' AND a.decimals=8
        `;
        if (!network) return { error:"Bitcoin Mainnet withdrawal request registry is unavailable or unsafe", status:503 };
        const [existing] = await tx`
          SELECT id::text, destination_address, amount_base_units::text, status
          FROM multichain_withdrawal_requests
          WHERE user_id=${user.id} AND idempotency_key=${body.idempotencyKey}
          FOR UPDATE
        `;
        if (existing) {
          if (existing.destination_address !== body.destination || existing.amount_base_units !== body.amountSats) {
            return { error:"idempotency key was already used with different withdrawal terms", status:409 };
          }
          return { requestId:existing.id, status:existing.status, alreadyExists:true };
        }
        const [created] = await tx`
          INSERT INTO multichain_withdrawal_requests
            (user_id, asset_id, network_id, destination_address,
             amount_base_units, fee_base_units, status, idempotency_key)
          VALUES
            (${user.id}, 'bitcoin-mainnet', 'bitcoin-mainnet', ${body.destination},
             ${body.amountSats}::numeric, 0, 'requested', ${body.idempotencyKey})
          RETURNING id::text, status
        `;
        return { requestId:created.id, status:created.status, alreadyExists:false };
      });
      if (result.error) return json({ error:result.error },result.status);
      return json({
        ...result, network:"bitcoin-mainnet", destination:body.destination,
        amountSats:body.amountSats, approvalRequired:true, quoteReady:false,
        signingEnabled:false, broadcastEnabled:false,
        notice:"Request created only. A reviewer must approve the request and set the exact network fee before a quote or reservation is available. No funds were moved and no transaction was signed or broadcast."
      }, result.alreadyExists ? 200 : 201);
    }

    if (path === "/api/account/bitcoin-mainnet/withdrawal/quote" && req.method === "POST") {
      if (!isSameOriginRequest(req, url)) return json({ error:"same-origin request required" },403);
      const user = await currentUser(req, client);
      if (!user) return json({ error:"authentication required" },401);
      const body = await readJson(req);
      if (body.error) return json({ error:body.error },400);
      if (Object.keys(body).some(k => !["requestId","destination","amountSats"].includes(k)) || !/^[0-9a-f-]{36}$/i.test(body.requestId || "") || typeof body.destination !== "string" || typeof body.amountSats !== "string") return json({ error:"invalid Bitcoin Mainnet quote request" },400);
      const [owned] = await client`SELECT id FROM multichain_withdrawal_requests WHERE id=${body.requestId}::uuid AND user_id=${user.id} AND network_id='bitcoin-mainnet' AND asset_id='bitcoin-mainnet'`;
      if (!owned) return json({ error:"withdrawal request not found" },404);
      const quote = await callMainnetWithdrawalWorker("/quote", { network:"bitcoin-mainnet", requestId:body.requestId, destination:body.destination, amountSats:body.amountSats });
      return json(quote);
    }

    if (path === "/api/account/bitcoin-mainnet/withdrawal/reserve" && req.method === "POST") {
      if (!isSameOriginRequest(req, url)) return json({ error:"same-origin request required" },403);
      const user = await currentUser(req, client);
      if (!user) return json({ error:"authentication required" },401);
      const body = await readJson(req);
      if (body.error) return json({ error:body.error },400);
      if (!/^[0-9a-f-]{36}$/i.test(body.requestId || "") || !/^[0-9a-f-]{36}$/i.test(body.quoteId || "")) return json({ error:"invalid reservation identifiers" },400);
      const [owned] = await client`SELECT id FROM multichain_withdrawal_requests WHERE id=${body.requestId}::uuid AND user_id=${user.id} AND network_id='bitcoin-mainnet' AND asset_id='bitcoin-mainnet'`;
      if (!owned) return json({ error:"withdrawal request not found" },404);
      const allowed = ["requestId","quoteId","destination","amountSats","feeSats","totalInputSats","feeRateSatVbyte","estimatedVbytes","quoteExpiresAt","selectedOutpoints"];
      if (Object.keys(body).some(k => !allowed.includes(k))) return json({ error:"unexpected reservation fields" },400);
      const result = await callMainnetWithdrawalWorker("/reserve", body);
      return json(result);
    }
    if (path === "/api/account/wallet-login/challenge" && req.method === "POST") {
      if (!isSameOriginRequest(req, url)) return json({ error: "same-origin request required" }, 403);
      if (rateLimited(clientKey(req))) return json({ error: "too many attempts; retry later" }, 429);
      const body = await readJson(req);
      if (body.error) return json({ error: body.error }, 400);
      const address = typeof body.address === "string" ? body.address.trim() : "";
      if (!/^btc[0-9a-f]{64}$/.test(address)) return json({ error: "valid native BTC wallet address required" }, 400);
      const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
      await client`
        INSERT INTO wallet_auth_challenges(address, nonce_hash, expires_at)
        VALUES (${address}, ${await sha256(nonce)}, now() + interval '5 minutes')
      `;
      return json({ nonce, message: "BTC-WALLET-LOGIN-V1|" + address + "|" + nonce, expiresInSeconds: 300 });
    }

    if (path === "/api/account/wallet-login" && req.method === "POST") {
      if (!isSameOriginRequest(req, url)) return json({ error: "same-origin request required" }, 403);
      if (rateLimited(clientKey(req))) return json({ error: "too many attempts; retry later" }, 429);
      const body = await readJson(req);
      if (body.error) return json({ error: body.error }, 400);
      const address = typeof body.address === "string" ? body.address.trim() : "";
      const { nonce, public_key: publicKeyHex, signature: signatureHex } = body;
      if (!(await verifyWalletLoginProof({ address, nonce, publicKeyHex, signatureHex }))) {
        return json({ error: "invalid wallet ownership proof" }, 401);
      }
      const nonceHash = await sha256(nonce);
      const result = await client.begin(async tx => {
        const challenges = await tx`
          SELECT id FROM wallet_auth_challenges
           WHERE address=${address} AND nonce_hash=${nonceHash}
             AND user_id IS NULL AND used_at IS NULL AND expires_at > now()
           FOR UPDATE
        `;
        if (!challenges[0]) return { error: "wallet login challenge expired or already used", status: 409 };
        let links = await tx`
          SELECT u.id, u.email, u.created_at
            FROM native_btc_deposit_addresses a
            JOIN app_users u ON u.id=a.user_id
           WHERE a.network_id='btc-mainnet-v10' AND a.address=${address}
             AND a.status='active' AND u.status='active'
           LIMIT 1
        `;
        if (!links[0]) {
          // First use of a newly created/restored wallet creates a wallet-only account.
          // The synthetic internal email is never shown or used for authentication.
          const userId = crypto.randomUUID();
          const internalEmail = "wallet-" + address + "@wallet.invalid";
          const unusablePasswordHash = await Bun.password.hash(
            Buffer.from(crypto.getRandomValues(new Uint8Array(48))).toString("base64url")
          );
          const created = await tx`
            INSERT INTO app_users (id, email, password_hash)
            VALUES (${userId}, ${internalEmail}, ${unusablePasswordHash})
            RETURNING id, email, created_at
          `;
          await tx`
            INSERT INTO native_btc_deposit_addresses (user_id, network_id, address, status)
            VALUES (${userId}, 'btc-mainnet-v10', ${address}, 'active')
          `;
          links = created;
        }
        await tx`UPDATE wallet_auth_challenges SET used_at=now() WHERE id=${challenges[0].id}`;
        return { user: links[0] };
      });
      if (result.error) return json({ error: result.error }, result.status);
      const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
      const tokenHash = await sha256(token);
      await client`
        INSERT INTO auth_sessions (id, user_id, token_hash, expires_at)
        VALUES (${crypto.randomUUID()}, ${result.user.id}, ${tokenHash}, now() + interval '30 days')
      `;
      return json({ user: result.user, loginMethod: "native-wallet" }, 200, { "set-cookie": setCookie(token) });
    }

    if (path === "/api/account/wallet-link/challenge" && req.method === "POST") {
      if (!isSameOriginRequest(req, url)) return json({ error: "same-origin request required" }, 403);
      const user = await currentUser(req, client);
      if (!user) return json({ error: "authentication required" }, 401);
      const body = await readJson(req);
      if (body.error) return json({ error: body.error }, 400);
      const address = typeof body.address === "string" ? body.address.trim() : "";
      if (!/^btc[0-9a-f]{64}$/.test(address)) return json({ error: "valid native BTC wallet address required" }, 400);
      const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
      await client`
        INSERT INTO wallet_auth_challenges(address, user_id, nonce_hash, expires_at)
        VALUES (${address}, ${user.id}, ${await sha256(nonce)}, now() + interval '5 minutes')
      `;
      return json({ nonce, message: "BTC-WALLET-LOGIN-V1|" + address + "|" + nonce, expiresInSeconds: 300 });
    }

    if (path === "/api/account/wallet-link" && req.method === "POST") {
      if (!isSameOriginRequest(req, url)) return json({ error: "same-origin request required" }, 403);
      const user = await currentUser(req, client);
      if (!user) return json({ error: "authentication required" }, 401);
      const body = await readJson(req);
      if (body.error) return json({ error: body.error }, 400);
      const address = typeof body.address === "string" ? body.address.trim() : "";
      const { nonce, public_key: publicKeyHex, signature: signatureHex } = body;
      if (!(await verifyWalletLoginProof({ address, nonce, publicKeyHex, signatureHex }))) {
        return json({ error: "invalid wallet ownership proof" }, 400);
      }
      const nonceHash = await sha256(nonce);
      const result = await client.begin(async tx => {
        const challenges = await tx`
          SELECT id FROM wallet_auth_challenges
           WHERE address=${address} AND user_id=${user.id} AND nonce_hash=${nonceHash}
             AND used_at IS NULL AND expires_at > now()
           FOR UPDATE
        `;
        if (!challenges[0]) return { error: "wallet link challenge expired or already used", status: 409 };
        const existing = await tx`
          SELECT user_id FROM native_btc_deposit_addresses
           WHERE network_id='btc-mainnet-v10' AND address=${address} FOR UPDATE
        `;
        if (existing[0] && existing[0].user_id !== user.id) {
          return { error: "هذه المحفظة مرتبطة بحساب آخر.", status: 409 };
        }
        if (!existing[0]) {
          await tx`
            INSERT INTO native_btc_deposit_addresses(user_id,network_id,address)
            VALUES (${user.id},'btc-mainnet-v10',${address})
          `;
        }
        await tx`UPDATE wallet_auth_challenges SET used_at=now() WHERE id=${challenges[0].id}`;
        return { linked: true, address };
      });
      if (result.error) return json({ error: result.error }, result.status);
      return json(result, 201);
    }

    if ((path === "/api/account/register" || path === "/api/account/login") && req.method === "POST") {
      return json({ error: "Email authentication is disabled. Create or restore a native BTC wallet to sign in." }, 410);
    }

    if (path === "/api/account/me" && req.method === "GET") {
      const user = await currentUser(req, client);
      if (!user) return json({ error: "authentication required" }, 401);
      return json({ user });
    }

    if (path === "/api/account/native-btc-deposit-addresses" && req.method === "GET") {
      const user = await currentUser(req, client);
      if (!user) return json({ error: "authentication required" }, 401);
      // Never display legacy addresses as deposit destinations while their
      // derivation and on-chain script ownership remain unverified.
      return json(nativeDepositAddressListing());
    }

    if (path === "/api/account/native-btc-deposit-addresses/challenge" && req.method === "POST") {
      if (!isSameOriginRequest(req, url)) return json({ error: "same-origin request required" }, 403);
      const user = await currentUser(req, client);
      if (!user) return json({ error: "authentication required" }, 401);
      return json({
        error: "Native BTC deposit addresses are temporarily disabled until V31 address derivation and ownership proofs are verified. Do not send funds to a generated address."
      }, 503);
    }

    if (path === "/api/account/native-btc-deposit-addresses/register" && req.method === "POST") {
      if (!isSameOriginRequest(req, url)) return json({ error: "same-origin request required" }, 403);
      const user = await currentUser(req, client);
      if (!user) return json({ error: "authentication required" }, 401);
      const body = await readJson(req);
      if (body.error) return json({ error: body.error }, 400);
      const { nonce, address, public_key: publicKeyHex, signature: signatureHex } = body;
      if (!(await verifyNativeDepositAddressProof({
        userId: user.id, nonce, address, publicKeyHex, signatureHex
      }))) return json({ error: "invalid native wallet ownership proof" }, 400);
      const nonceHash = await sha256(nonce);
      const result = await client.begin(async tx => {
        const challenges = await tx`
          SELECT id FROM native_btc_deposit_address_challenges
           WHERE user_id = ${user.id} AND nonce_hash = ${nonceHash}
             AND used_at IS NULL AND expires_at > now()
           FOR UPDATE
        `;
        if (!challenges[0]) return { error: "challenge expired, missing or already used", status: 409 };
        const existing = await tx`
          SELECT user_id FROM native_btc_deposit_addresses
           WHERE address = ${address} FOR UPDATE
        `;
        if (existing[0] && existing[0].user_id !== user.id) {
          return { error: "address is already registered to another account", status: 409 };
        }
        if (!existing[0]) {
          await tx`
            INSERT INTO native_btc_deposit_addresses(user_id, network_id, address)
            VALUES (${user.id}, 'btc-mainnet-v10', ${address})
          `;
        }
        await tx`
          UPDATE native_btc_deposit_address_challenges SET used_at = now()
           WHERE id = ${challenges[0].id}
        `;
        return { registered: true, address, networkId: "btc-mainnet-v10", custody: "non_custodial" };
      });
      if (result.error) return json({ error: result.error }, result.status);
      return json(result, 201);
    }


    if (path === "/api/account/cross-chain-deposits" && req.method === "POST") {
      if (!isSameOriginRequest(req, url)) return json({ error: "same-origin request required" }, 403);
      const user = await currentUser(req, client);
      if (!user) return json({ error: "authentication required" }, 401);
      const body = await readJson(req);
      if (body.error) return json({ error: body.error }, 400);
      const receiveAsset = typeof body.receiveAsset === "string" ? body.receiveAsset.toUpperCase() : "";
      const recipient = typeof body.recipientAddress === "string" ? body.recipientAddress.trim() : "";
      const sourceAddress = typeof body.sourceAddress === "string" ? body.sourceAddress.trim() : "";
      if (!["BNB","BTCB","USDT"].includes(receiveAsset)) return json({ error: "receiveAsset must be BNB, BTCB, or USDT" }, 400);
      if (!/^0x[a-fA-F0-9]{40}$/.test(recipient) || /^0x0{40}$/i.test(recipient)) return json({ error: "valid nonzero BNB Mainnet recipient address required" }, 400);
      if (!/^btc[0-9a-f]{64}$/.test(sourceAddress)) return json({ error: "registered native BTC Mainnet source address required" }, 400);
      let quote;
      try { quote = quoteNativeBtcToBnb({ amount: body.sourceAmount, receiveAsset }); }
      catch (error) { return json({ error: error.message || "invalid quote request" }, 400); }
      const [addressRows, assetRows] = await Promise.all([
        client`SELECT address FROM native_btc_deposit_addresses
          WHERE user_id=${user.id} AND address=${sourceAddress}
            AND network_id='btc-mainnet-v10' AND status='active' LIMIT 1`,
        client`SELECT symbol,token_address,decimals,payout_mode,verification_status,verification_block,
                 inventory_verification_status,inventory_verified_at,inventory_verified_block,
                 inventory_holder_address,verified_inventory_base_units::text AS verified_inventory_base_units
          FROM bnb_mainnet_assets WHERE symbol=${receiveAsset} LIMIT 1`
      ]);
      if (!addressRows[0]) return json({ error: "source address is not registered to this account" }, 403);
      const asset = assetRows[0];
      const expectedAsset = EXPECTED_BNB_PAYOUT_ASSETS[receiveAsset];
      if (!asset || asset.verification_status !== "verified" || !asset.verification_block ||
          asset.token_address?.toLowerCase() !== expectedAsset.address.toLowerCase() ||
          Number(asset.decimals) !== expectedAsset.decimals ||
          asset.payout_mode !== expectedAsset.payoutMode) {
        return json({ error: "destination token contract identity, bytecode metadata, or decimals have not passed BNB Mainnet verification; order creation is disabled", assetVerificationStatus: asset?.verification_status || "missing", orderCreated: false }, 409);
      }
      if (asset.inventory_verification_status !== "verified" ||
          !asset.inventory_verified_at || !asset.inventory_verified_block ||
          !/^0x[a-fA-F0-9]{40}$/.test(asset.inventory_holder_address || "") ||
          BigInt(asset.verified_inventory_base_units || "0") <= 0n) {
        return json({ error: "funded BNB payout inventory has not been independently verified at a canonical block; order creation is disabled", inventoryVerificationStatus: asset?.inventory_verification_status || "missing", orderCreated: false }, 409);
      }
      const quoteBlock = await readBnbMainnetQuoteBlock();
      const sourceAmountSats = quote.source.amountBaseUnits;
      const result = await client.begin(async tx => {
        const inserted = await tx`
          INSERT INTO cross_chain_deposit_orders
            (user_id,source_network_id,source_deposit_address,source_asset_id,
             source_amount_sats,native_required_confirmations,target_symbol,
             target_chain_id,bnb_recipient,quote_amount_out,min_amount_out,
             quote_block_number,quote_valid_until,quote_route,status)
          VALUES
            (${user.id},'btc-mainnet-v10',${sourceAddress},'btc-native',
             ${sourceAmountSats},6,${receiveAsset},56,${recipient},
             ${quote.destination.amountBaseUnits},${quote.destination.amountBaseUnits},
             ${quoteBlock},now()+interval '5 minutes',${tx.json({
               quoteType:"user_fixed_rate",
               fixedRate:quote.fixedRate,
               source:quote.source,
               destination:quote.destination,
               destinationContract:asset.token_address,
               destinationDecimals:asset.decimals,
               destinationPayoutMode:asset.payout_mode,
               inventoryHolder:asset.inventory_holder_address,
               verifiedInventoryBaseUnits:asset.verified_inventory_base_units,
               inventoryVerificationBlock:asset.inventory_verified_block,
               quoteBlockNumber:quoteBlock,
               executionEnabled:false
             })},'awaiting_native_deposit')
          RETURNING id,status,source_amount_sats::text AS source_amount_sats,
            target_symbol,bnb_recipient,quote_amount_out::text AS quote_amount_out,
            min_amount_out::text AS min_amount_out,quote_block_number,
            quote_valid_until,created_at
        `;
        await tx`
          INSERT INTO cross_chain_deposit_events(deposit_order_id,event_type,event_data)
          VALUES (${inserted[0].id},'quote_created',${tx.json({
            quoteBlockNumber:quoteBlock,receiveAsset,
            sourceAmountSats,recipientAddress:recipient,
            rateType:"user_fixed_rate",automaticLock:false,
            automaticPayout:false
          })})
        `;
        return inserted[0];
      });
      return json({
        order:result,
        quote,
        instructions:{depositEnabled:false,reason:"Deposit instructions remain disabled until the destination contract and funded inventory are independently verified and the source-chain deposit address is confirmed by the operator."},
        executionEnabled:false,
        automaticLock:false,
        automaticPayout:false
      },201);
    }

    if (path === "/api/account/cross-chain-deposits" && req.method === "GET") {
      const user = await currentUser(req, client);
      if (!user) return json({ error: "authentication required" }, 401);
      const rows = await client`
        SELECT id, source_network_id, source_amount_sats::text AS source_amount_sats,
               native_txid, native_block_height, native_confirmations,
               native_required_confirmations, target_symbol, target_chain_id,
               bnb_recipient, status, manual_approved, manual_approved_at,
               bnb_tx_hash, created_at, updated_at
          FROM cross_chain_deposit_orders
         WHERE user_id = ${user.id}
         ORDER BY created_at DESC
         LIMIT 100
      `;
      return json({ orders: rows });
    }

    const approvalMatch = path.match(/^\/api\/account\/cross-chain-deposits\/([0-9a-f-]{36})\/approve$/i);
    if (approvalMatch && req.method === "POST") {
      const origin = req.headers.get("origin");
      if (!origin || new URL(origin).origin !== url.origin) {
        return json({ error: "same-origin request required" }, 403);
      }
      const user = await currentUser(req, client);
      if (!user) return json({ error: "authentication required" }, 401);
      const body = await readJson(req);
      if (body.error) return json({ error: body.error }, 400);
      if (body.confirm !== true) return json({ error: "explicit confirmation required" }, 400);
      const orderId = approvalMatch[1];
      const result = await client.begin(async tx => {
        const rows = await tx`
          SELECT id, status, manual_approved, quote_valid_until
            FROM cross_chain_deposit_orders
           WHERE id = ${orderId} AND user_id = ${user.id}
           FOR UPDATE
        `;
        const order = rows[0];
        if (!order) return { error: "order not found", status: 404 };
        if (order.status !== "native_confirmed") {
          return { error: "order is not natively confirmed and cannot be approved", status: 409 };
        }
        if (order.manual_approved) return { approved: true, alreadyApproved: true };
        if (new Date(order.quote_valid_until).getTime() <= Date.now()) {
          return { error: "quote expired; create a fresh quote before approval", status: 409 };
        }
        await tx`
          UPDATE cross_chain_deposit_orders
             SET manual_approved = TRUE, manual_approved_at = now(),
                 manual_approved_by = ${user.id}, updated_at = now()
           WHERE id = ${order.id}
        `;
        await tx`
          INSERT INTO cross_chain_deposit_events(deposit_order_id,event_type,event_data)
          VALUES (${order.id},'manual_approved',${tx.json({user_id:user.id,approval_source:"authenticated_wallet_confirmation",settlement_enqueued:false})})
        `;
        return { approved: true, settlementEnqueued: false };
      });
      if (result.error) return json({ error: result.error }, result.status);
      return json(result);
    }

    if (path === "/api/account/logout" && req.method === "POST") {
      const token = cookieValue(req);
      if (token) await client`UPDATE auth_sessions SET revoked_at = now() WHERE token_hash = ${await sha256(token)} AND revoked_at IS NULL`;
      return json({ ok: true }, 200, { "set-cookie": clearCookie() });
    }

    return json({ error: "account route not found" }, 404);
  } catch (error) {
    if (error?.code === "23505") return json({ error: "an account with this email already exists" }, 409);
    return json({ error: "account service error" }, 500);
  }
}
