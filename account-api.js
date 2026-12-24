import postgres from "postgres";

const DATABASE_URL = Bun.env.DATABASE_URL || "";
const SESSION_COOKIE = "btc_session";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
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

export async function verifyNativeDepositAddressProof({ userId, nonce, address, publicKeyHex, signatureHex }) {
  if (typeof userId !== "string" || !userId ||
      typeof nonce !== "string" || !/^[A-Za-z0-9_-]{40,60}$/.test(nonce) ||
      typeof address !== "string" || !/^btc[0-9a-f]{64}$/.test(address) ||
      typeof publicKeyHex !== "string" || !/^[0-9a-f]{64}$/i.test(publicKeyHex) ||
      typeof signatureHex !== "string" || !/^[0-9a-f]{128}$/i.test(signatureHex)) return false;
  const publicKey = Buffer.from(publicKeyHex, "hex");
  const signature = Buffer.from(signatureHex, "hex");
  const addressDigest = Buffer.from(await crypto.subtle.digest("SHA-256", publicKey)).toString("hex");
  if ("btc" + addressDigest !== address) return false;
  try {
    const key = await crypto.subtle.importKey("raw", publicKey, { name: "Ed25519" }, false, ["verify"]);
    const message = "BTC-NATIVE-DEPOSIT-ADDRESS-V1|" + userId + "|" + nonce + "|" + address;
    return await crypto.subtle.verify({ name: "Ed25519" }, key, signature, new TextEncoder().encode(message));
  } catch {
    return false;
  }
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

export async function handleAccountRequest(req) {
  const url = new URL(req.url);
  const path = url.pathname;
  if (!path.startsWith("/api/account/")) return null;
  if (!["GET", "POST"].includes(req.method)) return json({ error: "method not allowed" }, 405, { allow: "GET, POST" });
  const client = db();
  if (!client) return json({ error: "account service unavailable: DATABASE_URL is not configured" }, 503);

  try {
    if (path === "/api/account/register" && req.method === "POST") {
      if (rateLimited(clientKey(req))) return json({ error: "too many attempts; retry later" }, 429);
      const body = await readJson(req);
      if (body.error) return json({ error: body.error }, 400);
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (!EMAIL_RE.test(email) || email.length > 254) return json({ error: "valid email required" }, 400);
      if (password.length < 12 || password.length > 256) return json({ error: "password must be 12–256 characters" }, 400);
      const passwordHash = await Bun.password.hash(password);
      const userId = crypto.randomUUID();
      const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
      const tokenHash = await sha256(token);
      const sessionId = crypto.randomUUID();
      const rows = await client.begin(async tx => {
        const inserted = await tx`
          INSERT INTO app_users (id, email, password_hash)
          VALUES (${userId}, ${email}, ${passwordHash})
          RETURNING id, email, created_at
        `;
        await tx`
          INSERT INTO auth_sessions (id, user_id, token_hash, expires_at)
          VALUES (${sessionId}, ${userId}, ${tokenHash}, now() + interval '30 days')
        `;
        return inserted;
      });
      return json({ user: rows[0] }, 201, { "set-cookie": setCookie(token) });
    }

    if (path === "/api/account/login" && req.method === "POST") {
      if (rateLimited(clientKey(req))) return json({ error: "too many attempts; retry later" }, 429);
      const body = await readJson(req);
      if (body.error) return json({ error: body.error }, 400);
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (!EMAIL_RE.test(email) || password.length > 256) return json({ error: "invalid email or password" }, 401);
      const rows = await client`SELECT id, email, password_hash, created_at FROM app_users WHERE email = ${email} AND status = 'active' LIMIT 1`;
      if (!rows[0] || !(await Bun.password.verify(password, rows[0].password_hash))) return json({ error: "invalid email or password" }, 401);
      const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
      const tokenHash = await sha256(token);
      await client`
        INSERT INTO auth_sessions (id, user_id, token_hash, expires_at)
        VALUES (${crypto.randomUUID()}, ${rows[0].id}, ${tokenHash}, now() + interval '30 days')
      `;
      return json({ user: { id: rows[0].id, email: rows[0].email, created_at: rows[0].created_at } }, 200, { "set-cookie": setCookie(token) });
    }

    if (path === "/api/account/me" && req.method === "GET") {
      const user = await currentUser(req, client);
      if (!user) return json({ error: "authentication required" }, 401);
      return json({ user });
    }

    if (path === "/api/account/native-btc-deposit-addresses" && req.method === "GET") {
      const user = await currentUser(req, client);
      if (!user) return json({ error: "authentication required" }, 401);
      const rows = await client`
        SELECT id, network_id, address, status, created_at
          FROM native_btc_deposit_addresses
         WHERE user_id = ${user.id} AND status = 'active'
         ORDER BY created_at DESC
      `;
      return json({ addresses: rows });
    }

    if (path === "/api/account/native-btc-deposit-addresses/challenge" && req.method === "POST") {
      const origin = req.headers.get("origin");
      if (!origin || new URL(origin).origin !== url.origin) return json({ error: "same-origin request required" }, 403);
      const user = await currentUser(req, client);
      if (!user) return json({ error: "authentication required" }, 401);
      const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
      const nonceHash = await sha256(nonce);
      await client`
        INSERT INTO native_btc_deposit_address_challenges(user_id, nonce_hash, expires_at)
        VALUES (${user.id}, ${nonceHash}, now() + interval '5 minutes')
      `;
      return json({ networkId: "btc-mainnet-v10", nonce, expiresInSeconds: 300 });
    }

    if (path === "/api/account/native-btc-deposit-addresses/register" && req.method === "POST") {
      const origin = req.headers.get("origin");
      if (!origin || new URL(origin).origin !== url.origin) return json({ error: "same-origin request required" }, 403);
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
