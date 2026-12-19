import { handleAccountRequest, authenticateAccountRequest } from "./account-api.js";
import { isSameOriginBroadcastRequest } from "./bitcoin-mainnet-broadcast-auth.js";
import { inspectBitcoinMainnetAddress } from "./bitcoin-mainnet-address.js";
import postgres from "postgres";
import { startBitcoinMainnetObservationSync, validateEvent, mirrorEvent } from "./bitcoin-observer-sync.js";
import { startNativeNetworkReserveSync, getNativeNetworkReserveStatus } from "./native-network-reserve-sync.js";
import { listExchangeMarkets, listExchangeMarketCatalog, getExchangeOrderBook, placeLimitOrder, cancelLimitOrder, listUserExchangeOrders, listUserExchangeTrades, listExchangeTrades, listUserExchangeBalances, checkExchangeDatabase, getExchangeHealth, listUserDeposits, listUserDepositAddresses, createUserBitcoinMainnetDepositAddress, listUserWithdrawals, listStakingPrograms, listUserStakingPositions } from "./exchange-service.js";
import { createWithdrawalRequest, releaseWithdrawalReservation } from "./withdrawal-service.js";
import { listAmmPools, getAmmQuote, executeAmmSwap } from "./amm-service.js";
const PORT = Number(Bun.env.PORT || 3000);
const NODE = (Bun.env.BTC_NODE_URL || "http://btc-mainnet-node.railway.internal:8081").replace(/\/$/, "");
const MAINNET_OBSERVER = (Bun.env.MAINNET_OBSERVER_URL || "").replace(/\/$/, "");
const MAINNET_OBSERVER_TOKEN = Bun.env.MAINNET_OBSERVER_TOKEN || "";
const MINING_ADMIN_TOKEN = Bun.env.MINING_ADMIN_TOKEN || "";
const noStore = {"cache-control":"no-store"};
let observerRegistrySql;
function observerRegistryDb() {
 if (!Bun.env.DATABASE_URL) throw new Error("DATABASE_URL is not configured");
 if (!observerRegistrySql) observerRegistrySql=postgres(Bun.env.DATABASE_URL,{max:1,idle_timeout:10,connect_timeout:10});
 return observerRegistrySql;
}
const MAX_TX_BYTES = 1 << 20;
let miningInProgress = false;
let lastMiningStartedAt = 0;

// Only explicitly reviewed read-only RPC paths are exposed through the public website.
// Mining, peer control, and all unknown/mutation API routes remain unreachable.
const READ_ONLY_PATHS = new Set([
  "/chain",
  "/balance",
  "/utxos",
  "/mempool",
  "/api/v1/amm/pools",
  "/api/v1/amm/reserves",
  "/api/v1/amm/state",
  "/api/v1/wallet/balance",
  "/api/v1/wallet/assets",
  "/api/v1/wallet/history",
  "/api/v1/swap/assets",
  "/api/v1/swap/quote",
  "/api/v1/market/summary",
  "/api/v1/market/holders",
  "/api/v1/market/pools",
  "/api/v1/market/price",
  "/api/v1/liquidity/reserves",
  "/api/v1/liquidity/pool",
  "/api/v1/liquidity/owners",
  "/api/v1/liquidity/positions",
  "/api/v1/liquidity/utxos",
  "/api/v1/network/identity",
  "/peers",
  "/network",
  "/api/v1/tx",
  "/api/v1/node/mempool",
  "/api/v1/mining/status",
  "/api/v1/bitcoin/mainnet/status"
]);

async function proxy(req, path) {
  const url = new URL(req.url);
  const isRead = req.method === "GET" && READ_ONLY_PATHS.has(path);
  const isSignedTxSubmission = path === "/tx" && req.method === "POST";
  const isMiningStart = path === "/api/v1/mining/start" && req.method === "POST";
  const isMiningStop = path === "/api/v1/mining/stop" && req.method === "POST";
  const isBitcoinMainnetBroadcast = path === "/api/v1/bitcoin/mainnet/broadcast" && req.method === "POST";
  const isBitcoinMainnetStatus = path === "/api/v1/bitcoin/mainnet/status" && req.method === "GET";

  if (!isRead && !isSignedTxSubmission && !isMiningStart && !isMiningStop && !isBitcoinMainnetBroadcast) {
    return Response.json({error:"RPC route or method is not publicly available"}, {status:405, headers:noStore});
  }
  if (isBitcoinMainnetBroadcast) {
    // Browser-origin check prevents cross-site form/fetch abuse of the authenticated session.
    if (!isSameOriginBroadcastRequest(req, url)) {
      return Response.json({error:"same-origin request required"}, {status:403, headers:noStore});
    }
    const auth = await authenticateAccountRequest(req);
    if (auth.error) {
      return Response.json({error:auth.error}, {status:auth.status, headers:noStore});
    }
  }
  if (isMiningStart || isMiningStop) {
    const supplied = req.headers.get("x-mining-admin-token") || "";
    if (!MINING_ADMIN_TOKEN || supplied !== MINING_ADMIN_TOKEN) {
      return Response.json({error:"mining operator authorization required"}, {status:401, headers:noStore});
    }
  }

  const headers = {"cache-control":"no-store"};
  if (Bun.env.BTC_NODE_TOKEN) headers["x-token"] = Bun.env.BTC_NODE_TOKEN;
  let body;
  if (isSignedTxSubmission || isMiningStart || isBitcoinMainnetBroadcast) {
    if (!(req.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) {
      return Response.json({error:"application/json required"}, {status:415, headers:noStore});
    }
    const declared = Number(req.headers.get("content-length") || 0);
    if (declared > MAX_TX_BYTES) {
      return Response.json({error:"request payload too large"}, {status:413, headers:noStore});
    }
    body = await req.arrayBuffer();
    if (body.byteLength === 0 || body.byteLength > MAX_TX_BYTES) {
      return Response.json({error:"invalid request payload size"}, {status:413, headers:noStore});
    }
    if (isMiningStart) {
      let payload;
      try { payload = JSON.parse(new TextDecoder().decode(body)); }
      catch { return Response.json({error:"invalid mining request JSON"}, {status:400, headers:noStore}); }
      if (!/^btc[0-9a-f]{64}$/.test(payload?.address || "")) {
        return Response.json({error:"valid BTC wallet address required"}, {status:400, headers:noStore});
      }
    }
    if (isBitcoinMainnetBroadcast) {
      let payload;
      try { payload = JSON.parse(new TextDecoder().decode(body)); }
      catch { return Response.json({error:"invalid Bitcoin broadcast JSON"}, {status:400, headers:noStore}); }
      if (typeof payload?.raw_tx_hex !== "string" || !/^(?:[0-9a-fA-F]{2})+$/.test(payload.raw_tx_hex) || payload.raw_tx_hex.length > 800000) {
        return Response.json({error:"a valid signed raw Bitcoin transaction (hex, max 400 KB) is required"}, {status:400, headers:noStore});
      }
    }
    headers["content-type"] = "application/json";
  }
  if (isBitcoinMainnetStatus) {
    if (!MAINNET_OBSERVER_TOKEN) {
      return Response.json({error:"Bitcoin Mainnet observer authorization is not configured"},{status:503,headers:noStore});
    }
    try {
      const upstream = await fetch(MAINNET_OBSERVER + "/bridge/btc/status", {
        method:"GET",
        headers:{authorization:"Bearer " + MAINNET_OBSERVER_TOKEN,accept:"application/json"},
        signal:AbortSignal.timeout(20000)
      });
      const raw = await upstream.text();
      let data;
      try { data = JSON.parse(raw); } catch { data = {error:"invalid Bitcoin observer response"}; }
      return Response.json(data,{status:upstream.status,headers:noStore});
    } catch (e) {
      return Response.json({error:"Bitcoin Mainnet observer unavailable",detail:String(e)},{status:502,headers:noStore});
    }
  }

  if (isBitcoinMainnetBroadcast) {
    if (!MAINNET_OBSERVER_TOKEN) {
      return Response.json({error:"Bitcoin Mainnet observer authorization is not configured"},{status:503,headers:noStore});
    }
    try {
      const upstream = await fetch(MAINNET_OBSERVER + "/bridge/btc/broadcast", {
        method:"POST",
        headers:{authorization:"Bearer " + MAINNET_OBSERVER_TOKEN,"content-type":"application/json",accept:"application/json"},
        body,
        signal:AbortSignal.timeout(20000)
      });
      const raw = await upstream.text();
      let data;
      try { data = JSON.parse(raw); } catch { data = {error:"invalid Bitcoin observer response"}; }
      return Response.json(data,{status:upstream.status,headers:noStore});
    } catch (e) {
      return Response.json({error:"Bitcoin Mainnet observer unavailable",detail:String(e)},{status:502,headers:noStore});
    }
  }

  if (isMiningStart) {
    if (miningInProgress) return Response.json({error:"another mining request is already running"}, {status:409, headers:noStore});
    if (Date.now() - lastMiningStartedAt < 15000) {
      const retryAfter = Math.max(1, Math.ceil((15000 - (Date.now() - lastMiningStartedAt)) / 1000));
      return Response.json({error:"mining cooldown: wait before the next start",retry_after_seconds:retryAfter}, {status:429,headers:{...noStore,"retry-after":String(retryAfter)}});
    }
    miningInProgress = true;
    lastMiningStartedAt = Date.now();
  }

  try {
    const upstream = await fetch(NODE + path + url.search, {
      method: req.method,
      headers,
      body,
      signal: AbortSignal.timeout(15000)
    });
    const responseHeaders = new Headers();
    for (const key of ["content-type","content-disposition"]) {
      const value = upstream.headers.get(key);
      if (value) responseHeaders.set(key, value);
    }
    responseHeaders.set("cache-control","no-store");
    responseHeaders.set("x-content-type-options","nosniff");
    return new Response(upstream.body,{status:upstream.status,headers:responseHeaders});
  } catch (e) {
    return Response.json({error:"BTC node unavailable",detail:String(e)},{status:502,headers:noStore});
  } finally {
    if (isMiningStart) miningInProgress = false;
  }
}

Bun.serve({
  hostname:"0.0.0.0",port:PORT,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/internal/observer/bitcoin/events") {
      if (req.method !== "POST") return Response.json({error:"POST required"},{status:405,headers:noStore});
      const supplied=(req.headers.get("authorization") || "").replace(/^Bearer\s+/i,"");
      if (!MAINNET_OBSERVER_TOKEN || supplied !== MAINNET_OBSERVER_TOKEN) return Response.json({error:"unauthorized"},{status:401,headers:noStore});
      const declared=Number(req.headers.get("content-length") || 0);
      if (declared > 1048576) return Response.json({error:"request too large"},{status:413,headers:noStore});
      const raw=await req.text();
      if (!raw || raw.length > 1048576) return Response.json({error:"invalid request size"},{status:413,headers:noStore});
      let payload;
      try { payload=JSON.parse(raw); } catch { return Response.json({error:"invalid JSON"},{status:400,headers:noStore}); }
      if (payload?.network !== "bitcoin-mainnet" || !Array.isArray(payload.events) || payload.events.length < 1 || payload.events.length > 500) {
        return Response.json({error:"bitcoin-mainnet and 1..500 events are required"},{status:400,headers:noStore});
      }
      if (!payload.events.every(validateEvent)) return Response.json({error:"one or more Bitcoin Mainnet observations failed validation"},{status:400,headers:noStore});
      try {
        const db=observerRegistryDb();
        await db.begin(async tx => {
          for (const event of payload.events) await mirrorEvent(tx,event);
        });
        return Response.json({network:"bitcoin-mainnet",received:payload.events.length,mirrored:payload.events.length},{headers:noStore});
      } catch(error) {
        console.error("Bitcoin Mainnet observation ingestion failed:",error?.message || String(error));
        return Response.json({error:"observation ingestion failed"},{status:503,headers:noStore});
      }
    }
    if (url.pathname === "/internal/observer/bitcoin/scripts") {
      if (req.method !== "GET") return Response.json({error:"GET required"},{status:405,headers:noStore});
      const supplied=(req.headers.get("authorization") || "").replace(/^Bearer\s+/i,"");
      if (!MAINNET_OBSERVER_TOKEN || supplied !== MAINNET_OBSERVER_TOKEN) return Response.json({error:"unauthorized"},{status:401,headers:noStore});
      try {
        const rows=await observerRegistryDb()`
          SELECT script_pub_key
          FROM (
            SELECT lower(script_pub_key) AS script_pub_key
            FROM user_deposit_addresses
            WHERE network_id='bitcoin-mainnet' AND status='active' AND script_pub_key IS NOT NULL
            UNION
            SELECT lower(script_pub_key) AS script_pub_key
            FROM platform_deposit_addresses
            WHERE network_id='bitcoin-mainnet' AND status='active'
          ) AS active_deposit_scripts
          ORDER BY script_pub_key LIMIT 10000
        `;
        const scripts=rows.map(row=>row.script_pub_key).filter(value=>typeof value==="string" && /^(?:[0-9a-f]{2})+$/.test(value));
        return Response.json({network:"bitcoin-mainnet",scripts},{headers:noStore});
      } catch(error) {
        console.error("Bitcoin deposit script registry unavailable:",error?.message || String(error));
        return Response.json({error:"deposit script registry unavailable"},{status:503,headers:noStore});
      }
    }
    const accountResponse = await handleAccountRequest(req);
    if (accountResponse) return accountResponse;
    if (url.pathname.startsWith("/api/v1/exchange/")) {
      const fail = (message, status=400) => Response.json({error:message},{status,headers:noStore});
      try {
        if (url.pathname === "/api/v1/exchange/native-reserve-status" && req.method === "GET") {
          return Response.json(await getNativeNetworkReserveStatus(),{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/mining/reserve-status" && req.method === "GET") {
          const address = Bun.env.BITCOIN_MAINNET_RESERVE_ADDRESS || "";
          if (!address) return Response.json({configured:false,verified:false,payoutsEnabled:false},
            {headers:noStore});
          const inspected = inspectBitcoinMainnetAddress(address);
          const db = observerRegistryDb();
          await db`
            INSERT INTO bitcoin_mainnet_reserve_addresses
              (address,address_type,script_pub_key,status)
            VALUES (${inspected.address},${inspected.addressType},${inspected.scriptPubKey},'active')
            ON CONFLICT (address) DO UPDATE SET
              address_type=EXCLUDED.address_type,
              script_pub_key=EXCLUDED.script_pub_key,
              status='active',
              updated_at=now()
          `;
          const [balance,history,sync] = await Promise.all([
            db`SELECT verified_unspent_satoshis::text AS "verifiedUnspentSatoshis",
              verified_unspent_output_count AS "verifiedUnspentOutputCount"
              FROM bitcoin_mainnet_reserve_balance WHERE address=${inspected.address}`,
            db`SELECT count(*)::int AS "historicalOutputCount",
              coalesce(sum(amount_satoshis),0)::text AS "grossConfirmedReceivedSats",
              max(confirmations)::int AS "maxConfirmations",
              max(source_observed_at) AS "lastObservedAt"
              FROM bitcoin_mainnet_observations
              WHERE script_pub_key=${inspected.scriptPubKey}
                AND state='confirmed_observation' AND proof_verified=true
                AND confirmations >= 6`,
            db`SELECT status,"node_chain" AS chain,"node_height" AS height,
              finished_at AS "finishedAt",error_code AS "errorCode"
              FROM bitcoin_mainnet_reserve_sync_runs ORDER BY started_at DESC LIMIT 1`
          ]);
          const verified = BigInt(balance[0]?.verifiedUnspentSatoshis || "0");
          return Response.json({configured:true,address:inspected.address,network:"bitcoin-mainnet",
            historicalOutputCount:history[0].historicalOutputCount,
            grossConfirmedReceivedSats:history[0].grossConfirmedReceivedSats,
            maxConfirmations:history[0].maxConfirmations || 0,
            lastObservedAt:history[0].lastObservedAt,
            verifiedUnspentSatoshis:verified.toString(),
            verifiedUnspentOutputCount:balance[0]?.verifiedUnspentOutputCount || 0,
            reserveSync:sync[0] || null,
            currentUtxoBalanceVerified:verified > 0,
            spendabilityVerified:false,payoutsEnabled:false,
            note:"Only proof-verified, confirmed_unspent UTXOs are counted. Historical observations are not treated as spendable reserve. Payouts remain disabled until independent spendability and custody controls pass."},
            {headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/mining/payout-status" && req.method === "GET") {
          const auth = await authenticateAccountRequest(req);
          if (auth.error) return fail(auth.error,auth.status);
          const db = observerRegistryDb();
          const [rewards,requests] = await Promise.all([
            db`SELECT id,reward_atomic::text AS "rewardAtomic",status,
              source_block_hash AS "sourceBlockHash",created_at AS "createdAt",matured_at AS "maturedAt"
              FROM network_mining_rewards
              WHERE user_id=${auth.user.id} AND network_id='btc-independent-mainnet'
              ORDER BY created_at DESC LIMIT 100`,
            db`SELECT id,source_reward_id AS "rewardId",payout_address AS "payoutAddress",
              source_reward_atomic::text AS "sourceRewardAtomic",requested_btc_sats::text AS "requestedBtcSats",
              status,reserve_proof_txid AS "reserveProofTxid",payout_txid AS "payoutTxid",
              confirmations,created_at AS "createdAt",confirmed_at AS "confirmedAt"
              FROM bitcoin_mainnet_mining_payout_requests
              WHERE user_id=${auth.user.id} ORDER BY created_at DESC LIMIT 100`
          ]);
          const policies = await observerRegistryDb()`SELECT policy_version AS "policyVersion",enabled,updated_at AS "updatedAt"
            FROM network_mining_btc_conversion_policy WHERE id=1`;
          return Response.json({network:"btc-independent-mainnet",payoutNetwork:"bitcoin-mainnet",
            rewards,requests,conversionRateConfigured:Boolean(policies[0]?.enabled),
            conversionPolicy:policies[0] || null,payoutsEnabled:false},
            {headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/mining/payout-request" && req.method === "POST") {
          const auth = await authenticateAccountRequest(req);
          if (auth.error) return fail(auth.error,auth.status);
          const raw = await req.text();
          if (raw.length > 2048) return fail("request too large",413);
          let body;
          try { body = JSON.parse(raw); } catch { return fail("invalid JSON",400); }
          const rewardId = Number(body?.rewardId);
          if (!Number.isSafeInteger(rewardId) || rewardId <= 0 || Object.hasOwn(body || {}, "requestedBtcSats")) {
            return fail("a valid rewardId is required; payout amount is calculated only by the approved server-side policy",400);
          }
          try {
            const db = observerRegistryDb();
            const policy = await db`SELECT policy_version AS "policyVersion" FROM network_mining_btc_conversion_policy WHERE id=1 AND enabled=true`;
            if (!policy.length) return fail("Bitcoin payout conversion policy is not configured and approved; requests are disabled",409);
            const rows = await db`
              INSERT INTO bitcoin_mainnet_mining_payout_requests
                (user_id,source_reward_id,payout_address,source_reward_atomic,requested_btc_sats,status)
              SELECT r.user_id,r.id,a.address,r.reward_atomic,
                floor(r.reward_atomic * p.sats_numerator / p.reward_atomic_denominator)::bigint,'awaiting_reserve'
              FROM network_mining_rewards r
              JOIN bitcoin_mainnet_mining_payout_addresses a ON a.user_id=r.user_id
              CROSS JOIN network_mining_btc_conversion_policy p
              WHERE r.id=${rewardId} AND r.user_id=${auth.user.id}
                AND r.network_id='btc-independent-mainnet' AND r.status='matured'
                AND a.network_id='bitcoin-mainnet' AND a.status='active'
                AND p.id=1 AND p.enabled=true
                AND floor(r.reward_atomic * p.sats_numerator / p.reward_atomic_denominator) BETWEEN 1 AND 2100000000000000
              RETURNING id,status,payout_address AS "payoutAddress",
                source_reward_id AS "rewardId",source_reward_atomic AS "sourceRewardAtomic",
                requested_btc_sats AS "requestedBtcSats",created_at AS "createdAt"`;
            if (!rows.length) return fail("no eligible matured reward, active Bitcoin address, or valid conversion result found",409);
            return Response.json({request:rows[0],policyVersion:policy[0].policyVersion,payoutsEnabled:false,
              message:"Request recorded as awaiting_reserve. No BTC was sent and no BTC balance was credited."},
              {status:201,headers:noStore});
          } catch(error) {
            if (error?.code === "23505") return fail("a payout request already exists for this mining reward",409);
            throw error;
          }
        }
        if (url.pathname === "/api/v1/exchange/mining/payout-address" && req.method === "GET") {
          const auth = await authenticateAccountRequest(req);
          if (auth.error) return fail(auth.error,auth.status);
          const rows = await observerRegistryDb()`SELECT address, address_type AS "addressType", network_id AS network, status, created_at AS "createdAt", updated_at AS "updatedAt"
            FROM bitcoin_mainnet_mining_payout_addresses WHERE user_id=${auth.user.id}`;
          return Response.json({address:rows[0] || null},{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/mining/payout-address" && req.method === "POST") {
          const auth = await authenticateAccountRequest(req);
          if (auth.error) return fail(auth.error,auth.status);
          const raw = await req.text();
          if (raw.length > 2048) return fail("request too large",413);
          let body;
          try { body = JSON.parse(raw); } catch { return fail("invalid JSON",400); }
          const destination = inspectBitcoinMainnetAddress(body?.address);
          try {
            const rows = await observerRegistryDb()`INSERT INTO bitcoin_mainnet_mining_payout_addresses
              (user_id,address,address_type,script_pub_key,network_id,status,updated_at)
              VALUES (${auth.user.id},${destination.address},${destination.addressType},${destination.scriptPubKey},'bitcoin-mainnet','active',now())
              ON CONFLICT (user_id) DO UPDATE SET address=EXCLUDED.address,
                address_type=EXCLUDED.address_type,script_pub_key=EXCLUDED.script_pub_key,
                network_id='bitcoin-mainnet',status='active',updated_at=now()
              RETURNING address,address_type AS "addressType",network_id AS network,status,created_at AS "createdAt",updated_at AS "updatedAt"`;
            return Response.json({address:rows[0],validation:"valid-bitcoin-mainnet-address",payouts_enabled:false,
              message:"Destination saved. This does not start Bitcoin mining or issue a payout; an independently funded Bitcoin Mainnet payout worker is still required."},
              {status:200,headers:noStore});
          } catch (error) {
            if (error?.code === "23505") return fail("this Bitcoin address is already assigned to another account",409);
            throw error;
          }
        }
        if (url.pathname === "/api/v1/exchange/amm/pools" && req.method === "GET") {
          return Response.json({pools:await listAmmPools()},{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/amm/quote" && req.method === "GET") {
          return Response.json(await getAmmQuote({
            poolId:url.searchParams.get("poolId") || "",
            assetInId:url.searchParams.get("assetInId") || "",
            amountIn:url.searchParams.get("amountIn") || ""
          }),{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/amm/swap" && req.method === "POST") {
          const auth = await authenticateAccountRequest(req);
          if (auth.error) return fail(auth.error,auth.status);
          const raw = await req.text();
          if (raw.length > 8192) return fail("request too large",413);
          let body;
          try { body = JSON.parse(raw); } catch { return fail("invalid JSON",400); }
          const result = await executeAmmSwap({
            userId:auth.user.id, poolId:body.poolId, assetInId:body.assetInId,
            amountIn:body.amountIn, minAmountOut:body.minAmountOut,
            idempotencyKey:req.headers.get("idempotency-key") || ""
          });
          return Response.json(result,{status:201,headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/health" && req.method === "GET") { return Response.json(await getExchangeHealth(),{headers:noStore}); }
        if (url.pathname === "/api/v1/exchange/deposit-addresses" && req.method === "POST") {
          const auth = await authenticateAccountRequest(req);
          if (auth.error) return fail(auth.error,auth.status);
          const raw = await req.text();
          if (raw.length > 2048) return fail("request too large",413);
          let body = {};
          try { body = raw ? JSON.parse(raw) : {}; } catch { return fail("invalid JSON",400); }
          if (body.network && body.network !== "bitcoin-mainnet") return fail("only Bitcoin Mainnet address allocation is supported",400);
          const address = await createUserBitcoinMainnetDepositAddress(auth.user.id);
          return Response.json({address},{status:address.created?201:200,headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/deposit-addresses" && req.method === "GET") {
          const auth = await authenticateAccountRequest(req);
          if (auth.error) return fail(auth.error,auth.status);
          return Response.json({addresses:await listUserDepositAddresses(auth.user.id,url.searchParams.get("network") || "bitcoin-mainnet")},{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/deposits" && req.method === "GET") {
          const auth = await authenticateAccountRequest(req);
          if (auth.error) return fail(auth.error,auth.status);
          return Response.json({deposits:await listUserDeposits(auth.user.id,url.searchParams.get("limit"))},{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/withdrawals" && req.method === "GET") {
          const auth = await authenticateAccountRequest(req);
          if (auth.error) return fail(auth.error,auth.status);
          return Response.json({withdrawals:await listUserWithdrawals(auth.user.id,url.searchParams.get("limit"))},{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/withdrawals" && req.method === "POST") {
          if (Bun.env.EXCHANGE_WITHDRAWAL_REQUESTS_ENABLED !== "true")
            return fail("withdrawal requests are disabled pending custody and signing release checks",503);
          if (!isSameOriginBroadcastRequest(req,url)) return fail("same-origin request required",403);
          const auth = await authenticateAccountRequest(req);
          if (auth.error) return fail(auth.error,auth.status);
          if (!(req.headers.get("content-type") || "").toLowerCase().startsWith("application/json"))
            return fail("application/json required",415);
          const raw = await req.text();
          if (!raw || raw.length > 2048) return fail("invalid request size",413);
          let body;
          try { body = JSON.parse(raw); } catch { return fail("invalid JSON",400); }
          if (Object.hasOwn(body || {}, "feeBaseUnits"))
            return fail("withdrawal fee is calculated by the server and cannot be supplied by the client",400);
          const serverFee = Bun.env.BTC_NATIVE_WITHDRAWAL_FEE_BASE_UNITS;
          if (typeof serverFee !== "string" || !/^(?:0|[1-9][0-9]*)$/.test(serverFee))
            return fail("server withdrawal fee policy is not configured",503);
          try {
            const result = await createWithdrawalRequest({
              userId:auth.user.id,
              assetId:body?.assetId,
              networkId:body?.networkId,
              destinationAddress:body?.destinationAddress,
              destinationTag:body?.destinationTag,
              amountBaseUnits:body?.amountBaseUnits,
              feeBaseUnits:serverFee,
              idempotencyKey:req.headers.get("idempotency-key")
            });
            return Response.json(result,{status:result.replayed?200:201,headers:noStore});
          } catch(error) {
            return fail(error?.message || "withdrawal request failed",error?.status || 503);
          }
        }
        const submitSignedWithdrawal = url.pathname.match(/^\/api\/v1\/exchange\/withdrawals\/([0-9a-f-]{36})\/submit$/i);
        if (submitSignedWithdrawal && req.method === "POST") {
          if (!isSameOriginBroadcastRequest(req,url)) return fail("same-origin request required",403);
          const auth = await authenticateAccountRequest(req);
          if (auth.error) return fail(auth.error,auth.status);
          if (!(req.headers.get("content-type") || "").toLowerCase().startsWith("application/json"))
            return fail("application/json required",415);
          const raw = await req.text();
          if (!raw || raw.length > MAX_TX_BYTES) return fail("invalid request size",413);
          let body;
          try { body = JSON.parse(raw); } catch { return fail("invalid JSON",400); }
          if (!body?.transaction || typeof body.transaction !== "object" || Array.isArray(body.transaction))
            return fail("signed transaction object required",400);
          const db = observerRegistryDb();
          let handoff;
          try {
            handoff = await db.begin(async tx => {
              const rows = await tx`
                SELECT id::text,user_id::text,asset_id,network_id,destination_address,
                  amount_base_units::text,fee_base_units::text,idempotency_key,status,txid,
                  ledger_journal_id::text
                FROM multichain_withdrawal_requests
                WHERE id=${submitSignedWithdrawal[1]} AND user_id=${auth.user.id}
                FOR UPDATE
              `;
              const w = rows[0];
              if (!w) throw Object.assign(new Error("withdrawal not found"),{status:404});
              if (w.asset_id !== "btc-native" || w.network_id !== "btc-native")
                throw Object.assign(new Error("only BTC Native V31 signed withdrawals are supported here"),{status:409});
              if (w.status !== "approved" || w.txid)
                throw Object.assign(new Error("withdrawal must be approved and not previously submitted"),{status:409});
              if (!w.ledger_journal_id)
                throw Object.assign(new Error("withdrawal reservation journal is missing"),{status:409});
              const reservation = await tx`
                SELECT j.status,count(p.id)::int AS posting_count,
                  coalesce(sum(p.amount_base_units) FILTER (
                    WHERE a.owner_user_id=${w.user_id} AND a.account_type='user_locked'
                      AND p.asset_key=${w.asset_id}),0)::text AS locked_delta,
                  coalesce(sum(p.amount_base_units) FILTER (
                    WHERE a.owner_user_id=${w.user_id} AND a.account_type='user_available'
                      AND p.asset_key=${w.asset_id}),0)::text AS available_delta,
                  count(*) FILTER (WHERE p.asset_key<>${w.asset_id})::int AS other_asset_postings
                FROM ledger_journals j
                LEFT JOIN ledger_postings p ON p.journal_id=j.id
                LEFT JOIN ledger_accounts a ON a.id=p.account_id
                WHERE j.id=${w.ledger_journal_id}
                GROUP BY j.id
              `;
              const expected = (BigInt(w.amount_base_units) + BigInt(w.fee_base_units)).toString();
              if (!reservation[0] || reservation[0].status !== "posted" ||
                  reservation[0].posting_count !== 2 ||
                  reservation[0].locked_delta !== expected ||
                  reservation[0].available_delta !== "-" + expected ||
                  reservation[0].other_asset_postings !== 0)
                throw Object.assign(new Error("withdrawal reservation journal failed integrity verification"),{status:409});
              await tx`UPDATE multichain_withdrawal_requests SET status='broadcasting',updated_at=now()
                WHERE id=${w.id} AND status='approved' AND txid IS NULL`;
              return {
                withdrawalId:w.id, destinationAddress:w.destination_address,
                amountBaseUnits:w.amount_base_units, feeBaseUnits:w.fee_base_units,
                idempotencyKey:w.idempotency_key
              };
            });
          } catch(error) {
            return fail(error?.message || "withdrawal claim failed",error?.status || 503);
          }
          if (!Bun.env.BTC_NODE_TOKEN) return fail("BTC node authentication is not configured; request remains in broadcasting for reconciliation",503);
          try {
            const upstream = await fetch(NODE + "/api/v1/withdrawal/submit",{
              method:"POST",
              headers:{"content-type":"application/json","x-token":Bun.env.BTC_NODE_TOKEN,accept:"application/json"},
              body:JSON.stringify({
                request:{
                  exchange:"btc-exchange",network_id:"btc-native-v31",asset:"BTC",
                  address:handoff.destinationAddress,amount_base_units:handoff.amountBaseUnits,
                  idempotency_key:handoff.idempotencyKey
                },
                max_fee_base_units:handoff.feeBaseUnits,
                transaction:body.transaction
              }),
              signal:AbortSignal.timeout(20000)
            });
            const responseText = await upstream.text();
            let result;
            try { result=JSON.parse(responseText); } catch { result={error:"invalid node response"}; }
            if (!upstream.ok) {
              if (upstream.status >= 400 && upstream.status < 500) {
                await db`UPDATE multichain_withdrawal_requests SET status='approved',updated_at=now()
                  WHERE id=${handoff.withdrawalId} AND status='broadcasting' AND txid IS NULL`;
              }
              return fail(result.error || "node rejected signed withdrawal",upstream.status);
            }
            if (upstream.status !== 202 || result.network_id !== "btc-native-v31" ||
                result.withdrawal_idempotency_key !== handoff.idempotencyKey ||
                typeof result.txid !== "string" || !/^[0-9a-f]{64}$/.test(result.txid)) {
              return fail("node response did not prove accepted BTC Native V31 transaction; manual reconciliation required",502);
            }
            const saved = await db`
              UPDATE multichain_withdrawal_requests SET status='broadcast',txid=${result.txid},
                broadcast_at=now(),updated_at=now()
              WHERE id=${handoff.withdrawalId} AND status='broadcasting' AND txid IS NULL
              RETURNING id::text,status,txid,broadcast_at
            `;
            if (!saved[0]) return fail("broadcast accepted but database state needs manual reconciliation",503);
            return Response.json({withdrawal:saved[0],nodeStatus:result.status,
              peersAttempted:result.peers_attempted,peersAccepted:result.peers_accepted},
              {status:202,headers:noStore});
          } catch(error) {
            console.error("signed withdrawal handoff requires reconciliation:",error?.message || String(error));
            return fail("withdrawal submission outcome is unknown; reservation retained for chain reconciliation",503);
          }
        }
        const cancelWithdrawal = url.pathname.match(/^\/api\/v1\/exchange\/withdrawals\/([0-9a-f-]{36})\/cancel$/i);
        if (cancelWithdrawal && req.method === "POST") {
          if (!isSameOriginBroadcastRequest(req,url)) return fail("same-origin request required",403);
          const auth = await authenticateAccountRequest(req);
          if (auth.error) return fail(auth.error,auth.status);
          try {
            return Response.json(await releaseWithdrawalReservation({
              userId:auth.user.id,withdrawalId:cancelWithdrawal[1],reason:"cancelled"
            }),{headers:noStore});
          } catch(error) {
            return fail(error?.message || "withdrawal cancellation failed",error?.status || 503);
          }
        }
        if (url.pathname === "/api/v1/exchange/staking/programs" && req.method === "GET") {
          return Response.json({programs:await listStakingPrograms()},{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/staking/positions" && req.method === "GET") {
          const auth = await authenticateAccountRequest(req);
          if (auth.error) return fail(auth.error,auth.status);
          return Response.json({positions:await listUserStakingPositions(auth.user.id,url.searchParams.get("limit"))},{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/markets" && req.method === "GET") {
          return Response.json({markets:await listExchangeMarkets()},{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/market-catalog" && req.method === "GET") {
          return Response.json({markets:await listExchangeMarketCatalog()},{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/book" && req.method === "GET") {
          return Response.json(await getExchangeOrderBook(url.searchParams.get("market") || "",url.searchParams.get("depth")),{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/orders" && req.method === "GET") {
          const auth = await authenticateAccountRequest(req);
          if (auth.error) return fail(auth.error,auth.status);
          return Response.json({orders:await listUserExchangeOrders(auth.user.id,url.searchParams.get("limit"))},{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/trades" && req.method === "GET") {
          return Response.json({trades:await listExchangeTrades(url.searchParams.get("market") || null,url.searchParams.get("limit"))},{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/my-trades" && req.method === "GET") {
          const auth = await authenticateAccountRequest(req);
          if (auth.error) return fail(auth.error,auth.status);
          return Response.json({trades:await listUserExchangeTrades(auth.user.id,url.searchParams.get("limit"))},{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/balances" && req.method === "GET") {
          const auth = await authenticateAccountRequest(req);
          if (auth.error) return fail(auth.error,auth.status);
          return Response.json({balances:await listUserExchangeBalances(auth.user.id)},{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/orders" && req.method === "POST") {
          const auth = await authenticateAccountRequest(req);
          if (auth.error) return fail(auth.error,auth.status);
          const raw = await req.text();
          if (raw.length > 8192) return fail("request too large",413);
          let body;
          try { body = JSON.parse(raw); } catch { return fail("invalid JSON",400); }
          const result = await placeLimitOrder({
            userId:auth.user.id, marketId:body.marketId, side:body.side,
            price:body.price, quantity:body.quantity,
            idempotencyKey:req.headers.get("idempotency-key") || ""
          });
          return Response.json(result,{status:201,headers:noStore});
        }
        const cancelMatch = url.pathname.match(/^[/]api[/]v1[/]exchange[/]orders[/]([0-9a-f-]{36})[/]cancel$/i);
        if (cancelMatch && req.method === "POST") {
          const auth = await authenticateAccountRequest(req);
          if (auth.error) return fail(auth.error,auth.status);
          return Response.json(await cancelLimitOrder({userId:auth.user.id,orderId:cancelMatch[1]}),{headers:noStore});
        }
        return fail("exchange route or method not available",405);
      } catch (error) {
        return fail(error?.status && error.status < 500 ? error.message : "exchange service unavailable",error?.status || 500);
      }
    }
    if (url.pathname === "/health" || url.pathname === "/healthz")
      return Response.json({status:"ok",service:"btc-official-web"},{headers:noStore});
    if (url.pathname === "/api/mainnet/status" || url.pathname === "/api/v1/bitcoin/mainnet/status") {
      if (req.method !== "GET") return Response.json({error:"GET required"},{status:405,headers:noStore});
      if (!MAINNET_OBSERVER_TOKEN) return Response.json({ok:false,error:"Mainnet observer token is not configured"},{status:503,headers:noStore});
      try {
        const r = await fetch(MAINNET_OBSERVER + "/bridge/btc/status", {
          headers: {authorization:"Bearer " + MAINNET_OBSERVER_TOKEN, accept:"application/json"},
          signal: AbortSignal.timeout(15000)
        });
        const raw = await r.text();
        let data;
        try { data = JSON.parse(raw); } catch { data = {error:"invalid observer response"}; }
        return Response.json(data,{status:r.status,headers:noStore});
      } catch (e) {
        return Response.json({ok:false,error:"Mainnet observer unavailable",detail:String(e)},{status:502,headers:noStore});
      }
    }
    if (url.pathname === "/ready") {
      try {
        const database = await checkExchangeDatabase();
        const r = await fetch(NODE + "/api/v1/network/identity",{signal:AbortSignal.timeout(5000),headers:{...noStore,...(Bun.env.BTC_NODE_TOKEN?{"x-token":Bun.env.BTC_NODE_TOKEN}:{})}});
        if (!r.ok) throw Error("BTC node returned HTTP " + r.status);
        const identity = await r.json();
        return Response.json({status:"ready",database,node:"reachable",network_id:identity.chain_id,symbol:identity.symbol},{headers:noStore});
      } catch(e) {
        return Response.json({status:"degraded",database:"unverified",detail:e?.message || String(e)},{status:503,headers:noStore});
      }
    }
    if (url.pathname === "/") {
      if (req.method !== "GET" && req.method !== "HEAD") return new Response("GET required",{status:405});
      const page = await Bun.file("index.html").text();
      return new Response(page,{headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff","referrer-policy":"strict-origin-when-cross-origin"}});
    }
    if (["/explorer","/wallet","/swap","/exchange","/evm"].includes(url.pathname)) {
      if (req.method !== "GET" && req.method !== "HEAD") return new Response("GET required",{status:405});
      try {
        const page = await Bun.file(url.pathname.slice(1) + ".html").text();
        return new Response(page,{headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff","referrer-policy":"strict-origin-when-cross-origin"}});
      } catch {
        return new Response("Page unavailable",{status:500});
      }
    }
    if (url.pathname === "/mine" || url.pathname === "/tx" || url.pathname === "/chain" || url.pathname === "/balance" || url.pathname === "/utxos" || url.pathname === "/mempool" || url.pathname === "/peers" || url.pathname === "/network" || url.pathname.startsWith("/api/"))
      return proxy(req,url.pathname);
    return new Response("Not found",{status:404,headers:noStore});
  }
});

// Bitcoin Mainnet customer receive-address allocation is authenticated and xpub-only.
startBitcoinMainnetObservationSync();
startNativeNetworkReserveSync();
