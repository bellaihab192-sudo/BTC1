import { handleAccountRequest, authenticateAccountRequest } from "./account-api.js";
import { inspectBitcoinMainnetAddress } from "./bitcoin-mainnet-address.js";
import postgres from "postgres";
import { startBitcoinMainnetObservationSync, validateEvent, mirrorEvent } from "./bitcoin-observer-sync.js";
import { startNativeNetworkReserveSync, getNativeNetworkReserveStatus } from "./native-network-reserve-sync.js";
import { startNativeNetworkWithdrawalWorker } from "./native-network-withdrawal-worker.js";
import { listExchangeAssets, listExchangeMarkets, listExchangeMarketCatalog, getExchangeOrderBook, placeLimitOrder, cancelLimitOrder, listUserExchangeOrders, listUserExchangeTrades, listExchangeTrades, listUserExchangeBalances, checkExchangeDatabase, getExchangeHealth, getNativeWithdrawalReadiness, listUserDeposits, listUserBnbWalletObservations, listUserDepositAddresses, createUserBitcoinMainnetDepositAddress, createUserNativeNetworkWithdrawal, listUserWithdrawals, listStakingPrograms, listUserStakingPositions } from "./exchange-service.js";
import { listAmmPools, getAmmQuote, executeAmmSwap, listAmmAprAnalytics } from "./amm-service.js";
import { readBnbTokenStatus } from "./bnb-token-verification.js";
import { readAndStoreBnbWalletBalances, getBnbWalletBalanceDiagnosticCode } from "./bnb-wallet-balance.js";
import { readBnbInfinityDeploymentStatus } from "./bnb-infinity-verification.js";
import { advanceBnbBinPoolIndex, getBnbBinPoolIndexStatus, startBnbBinPoolIndexer } from "./bnb-bin-pool-indexer.js";
import { readPancakeV2LiquidityStatus } from "./pancakeswap-v2-liquidity-verification.js";
import { readConfiguredPancakeV2Pair } from "./pancakeswap-v2-configured-pair.js";
import { preparePancakeV2CreatePair } from "./pancakeswap-v2-pair-creation.js";
import { getGrossChainPancakeQuotes } from "./gross-chain-aggregator.js";
import { quoteNativeBtcToBnb } from "./native-btc-bnb-conversion.js";
import { buildNativeBtcPancakeV2Quote, nativeBtcAmountToTokenUnits } from "./native-btc-pancakeswap-quote.js";
import { getNativeMainnetBtcBtcbPool } from "./native-mainnet-btc-btcb-pool.js";
import { quoteBnbAssetToNativeBtc } from "./bidirectional-native-btc-swap-quotes.js";
const PORT = Number(Bun.env.PORT || 3000);
const NODE = (Bun.env.BTC_NODE_URL || "http://btc-mainnet-node.railway.internal:8081").replace(/\/$/, "");
const MAINNET_OBSERVER = (Bun.env.MAINNET_OBSERVER_URL || "").replace(/\/$/, "");
const MAINNET_OBSERVER_TOKEN = Bun.env.MAINNET_OBSERVER_TOKEN || "";
const MINING_ADMIN_TOKEN = Bun.env.MINING_ADMIN_TOKEN || "";
const noStore = {"cache-control":"no-store"};

function constantTimeTextEqual(expected, supplied) {
  if (!expected || expected.length < 32 || supplied.length !== expected.length) return false;
  let diff = 0;
  for (let i=0;i<expected.length;i++) diff |= expected.charCodeAt(i) ^ supplied.charCodeAt(i);
  return diff === 0;
}

const RESPONSIVE_CSS = `
  *,*::before,*::after{box-sizing:border-box}
  html{width:100%;min-width:320px;-webkit-text-size-adjust:100%;text-size-adjust:100%;scroll-padding-top:76px}
  body{width:100%;min-width:320px;max-width:100%;overflow-x:hidden}
  img,svg,video,canvas,iframe{max-width:100%}
  input,select,textarea,button{max-width:100%;min-width:0}
  pre,code,.hash,.mono{overflow-wrap:anywhere;word-break:break-word}
  table{max-width:100%}
  [class*=table-wrap],[class*=table-container],.table-scroll{max-width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch}
  @media(max-width:900px){
    .layout{grid-template-columns:minmax(0,1fr)!important}
    .hero{grid-template-columns:minmax(0,1fr)!important}
    .data-grid,.services{grid-template-columns:minmax(0,1fr)!important}
    main{max-width:100%;width:100%}
  }
  @media(max-width:760px){
    header{max-width:100%;width:100%}
    header .nav,.nav,.navlinks,nav{max-width:100%;flex-wrap:wrap;gap:10px}
    main{width:100%;max-width:100%;padding-left:14px;padding-right:14px}
    .layout,.left,.grid{grid-template-columns:minmax(0,1fr)!important}
    .marketbar,.stats{grid-template-columns:repeat(2,minmax(0,1fr))!important}
    main,section,article,.panel,.card{min-width:0;max-width:100%}
    .table,.table-wrap,.table-container{max-width:100%;overflow-x:auto}
    img,video,canvas,svg{height:auto;max-width:100%}
    .panel,.card,.metric,.service,.glass{min-width:0;max-width:100%}
    .search,.search-row,.actions{max-width:100%;flex-wrap:wrap}
    .search input,.search-row input{width:100%;min-width:0}
    button,.btn,[role=button]{min-height:44px;touch-action:manipulation}
    input,select,textarea{font-size:16px}
    header{padding-top:env(safe-area-inset-top,0px)}
    body{padding-bottom:env(safe-area-inset-bottom,0px)}
  }
  @media(max-width:420px){
    main{padding-left:10px;padding-right:10px}
    .marketbar,.stats{gap:8px}
    .metric,.stat,.card,.panel{padding:12px}
    .nav,.navlinks,nav{gap:8px}
    h1{overflow-wrap:anywhere}
  }
  @media(orientation:landscape) and (max-height:520px) and (max-width:900px){
    header{position:relative}
    .hero{min-height:0}
  }
  @media(prefers-reduced-motion:reduce){
    *,*::before,*::after{scroll-behavior:auto!important;animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important}
  }
`;
function applyResponsiveDocument(html){
  const viewport='<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">';
  let page=String(html);
  if(/<meta\s+name=["']viewport["']/i.test(page)){
    page=page.replace(/<meta\s+name=["']viewport["'][^>]*>/i,viewport);
  }else{
    page=page.replace(/<head([^>]*)>/i,'<head$1>\n'+viewport);
  }
  if(!/id=["']btc-global-responsive["']/i.test(page)){
    page=page.replace(/<\/head>/i,'<style id="btc-global-responsive">'+RESPONSIVE_CSS+'</style>\n</head>');
  }
  return page;
}

let observerRegistrySql;
function observerRegistryDb() {
 if (!Bun.env.DATABASE_URL) throw new Error("DATABASE_URL is not configured");
 if (!observerRegistrySql) observerRegistrySql=postgres(Bun.env.DATABASE_URL,{max:1,idle_timeout:10,connect_timeout:10});
 return observerRegistrySql;
}
const MAX_TX_BYTES = 1 << 20;
let miningInProgress = false;
let lastMiningStartedAt = 0;

// BNB Infinity discovery is read-only and expensive (historical log scan).
// Share one in-flight scan and reuse successful snapshots briefly to protect public RPC quotas.
const BNB_INFINITY_CACHE_TTL_MS = 60_000;
let bnbInfinityCache = null;
let bnbInfinityCacheAt = 0;
let bnbInfinityInFlight = null;
async function getCachedBnbInfinityStatus() {
  const now = Date.now();
  if (bnbInfinityCache && now - bnbInfinityCacheAt < BNB_INFINITY_CACHE_TTL_MS) {
    return { ...bnbInfinityCache, cache: { hit: true, ageMs: now - bnbInfinityCacheAt, ttlMs: BNB_INFINITY_CACHE_TTL_MS } };
  }
  if (!bnbInfinityInFlight) {
    const rpcUrl = Bun.env.BNB_MAINNET_RPC_URL || undefined;
    bnbInfinityInFlight = readBnbInfinityDeploymentStatus({ rpcUrl, logsRpcUrl: Bun.env.BNB_MAINNET_LOGS_RPC_URL || undefined })
      .then(result => {
        bnbInfinityCache = result;
        bnbInfinityCacheAt = Date.now();
        return result;
      })
      .finally(() => { bnbInfinityInFlight = null; });
  }
  const result = await bnbInfinityInFlight;
  return { ...result, cache: { hit: false, ageMs: 0, ttlMs: BNB_INFINITY_CACHE_TTL_MS } };
}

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

  if (!isRead && !isSignedTxSubmission && !isMiningStart && !isMiningStop) {
    return Response.json({error:"RPC route or method is not publicly available"}, {status:405, headers:noStore});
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
  if (isSignedTxSubmission || isMiningStart) {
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
    headers["content-type"] = "application/json";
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
        if (url.pathname === "/api/v1/exchange/bridge/native-target-addresses" && req.method === "GET") {
          const auth = await authenticateAccountRequest(req);
          if (auth.error) return fail(auth.error,auth.status);
          const db = observerRegistryDb();
          const addresses = await db`
            SELECT address,created_at AS "createdAt"
              FROM native_btc_deposit_addresses
             WHERE user_id=${auth.user.id} AND network_id='btc-mainnet-v10' AND status='active'
             ORDER BY created_at DESC LIMIT 20
          `;
          return Response.json({networkId:"btc-mainnet-v10",addresses},{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/bridge/reverse-orders" && req.method === "GET") {
          const auth = await authenticateAccountRequest(req);
          if (auth.error) return fail(auth.error,auth.status);
          const db = observerRegistryDb();
          const orders = await db`
            SELECT id,status,source_asset_symbol,source_amount_base_units::text AS "sourceAmountBaseUnits",
                   source_token_address AS "sourceTokenAddress",source_custody_address AS "depositAddress",
                   quote_reference->'source'->>'amount' AS "sourceAmountText",
                   quote_reference->'destination'->>'amount' AS "quoteAmountBtc",
                   source_observed_amount_base_units::text AS "observedAmountBaseUnits",
                   source_tx_hash AS "sourceTxHash",source_confirmations AS "sourceConfirmations",
                   source_required_confirmations AS "requiredConfirmations",
                   target_address AS "targetAddress",quote_amount_satoshis::text AS "quoteAmountSatoshis",
                   quote_expires_at AS "quoteExpiresAt",native_withdrawal_id AS "nativeWithdrawalId",
                   created_at AS "createdAt",updated_at AS "updatedAt"
              FROM bnb_to_native_btc_orders
             WHERE user_id=${auth.user.id}
             ORDER BY created_at DESC LIMIT 50
          `;
          return Response.json({orders,settlementEnabled:false},{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/bridge/reverse-orders" && req.method === "POST") {
          const auth = await authenticateAccountRequest(req);
          if (auth.error) return fail(auth.error,auth.status);
          if (!(req.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) return fail("application/json required",415);
          const origin = req.headers.get("origin");
          if (origin && origin !== url.origin) return fail("same-origin request required",403);
          const raw = await req.text();
          if (!raw || raw.length > 4096) return fail("invalid request size",413);
          let payload;
          try { payload = JSON.parse(raw); } catch { return fail("invalid JSON",400); }
          const sourceAsset = String(payload?.sourceAsset || "").toUpperCase();
          const targetAddress = typeof payload?.targetAddress === "string" ? payload.targetAddress.trim() : "";
          const custodyAddress = (Bun.env.BNB_REVERSE_DEPOSIT_CUSTODY_ADDRESS || "").trim();
          if (!["BNB","BTCB","USDT"].includes(sourceAsset)) return fail("sourceAsset must be BNB, BTCB, or USDT",400);
          if (!/^btc[0-9a-f]{64}$/.test(targetAddress)) return fail("valid V31 native BTC destination address required",400);
          if (!/^0x[a-fA-F0-9]{40}$/.test(custodyAddress) || /^0x0{40}$/i.test(custodyAddress)) {
            return fail("BNB reverse-deposit custody address is not configured; no order was created",503);
          }
          try {
            const db = observerRegistryDb();
            const [wallet] = await db`
              SELECT address FROM native_btc_deposit_addresses
               WHERE user_id=${auth.user.id} AND network_id='btc-mainnet-v10'
                 AND address=${targetAddress} AND status='active'
               LIMIT 1
            `;
            if (!wallet) return fail("target address must belong to the authenticated user's active V31 wallet",403);
            const [asset] = await db`
              SELECT symbol,chain_id,token_address,decimals,verification_status
                FROM bnb_mainnet_assets WHERE symbol=${sourceAsset} LIMIT 1
            `;
            if (!asset || Number(asset.chain_id)!==56 || asset.verification_status!=="verified") {
              return fail("source asset is not verified for BNB Mainnet chain 56",409);
            }
            const quote = quoteBnbAssetToNativeBtc({
              amount: payload?.sourceAmount, sourceAsset, sourceDecimals: Number(asset.decimals)
            });
            const [created] = await db`
              INSERT INTO bnb_to_native_btc_orders
                (user_id,source_chain_id,source_asset_symbol,source_token_address,source_decimals,
                 source_amount_base_units,min_source_amount_base_units,source_custody_address,
                 target_network_id,target_address,quote_amount_satoshis,min_amount_satoshis,quote_reference,quote_expires_at)
              VALUES
                (${auth.user.id},56,${sourceAsset},${asset.token_address},${asset.decimals},
                 ${quote.source.amountBaseUnits},${quote.source.amountBaseUnits},${custodyAddress},
                 'btc-mainnet-v10',${targetAddress},${quote.destination.amountSatoshis},${quote.destination.amountSatoshis},
                 ${JSON.stringify({referenceRate:quote.referenceRate,source:quote.source,destination:quote.destination,basis:"project-configured-reference-ratio-not-market-price"})}::jsonb,
                 now()+interval '10 minutes')
              RETURNING id,status,source_asset_symbol AS "sourceAssetSymbol",source_decimals AS "sourceDecimals",
                source_amount_base_units::text AS "sourceAmountBaseUnits",source_token_address AS "sourceTokenAddress",source_custody_address AS "depositAddress",
                target_address AS "targetAddress",quote_amount_satoshis::text AS "quoteAmountSatoshis",
                quote_expires_at AS "quoteExpiresAt",created_at AS "createdAt"
            `;
            return Response.json({order:created,quote,sourceTransferVerified:false,settlementEnabled:false},{status:201,headers:noStore});
          } catch (error) {
            if (error.status) return fail(error.message || "could not create reverse conversion order",error.status);
            console.error("BNB reverse conversion order creation failed:",error?.message || String(error));
            return fail("reverse conversion order service unavailable",503);
          }
        }
        const reverseSubmitMatch = url.pathname.match(/^\/api\/v1\/exchange\/bridge\/reverse-orders\/([0-9a-f-]{36})\/transaction$/i);
        if (reverseSubmitMatch && req.method === "POST") {
          const auth = await authenticateAccountRequest(req);
          if (auth.error) return fail(auth.error,auth.status);
          if (!(req.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) return fail("application/json required",415);
          const origin = req.headers.get("origin");
          if (origin && origin !== url.origin) return fail("same-origin request required",403);
          const raw = await req.text();
          if (!raw || raw.length > 2048) return fail("invalid request size",413);
          let payload;
          try { payload = JSON.parse(raw); } catch { return fail("invalid JSON",400); }
          const txHash = typeof payload?.transactionHash === "string" ? payload.transactionHash.trim().toLowerCase() : "";
          const senderAddress = typeof payload?.senderAddress === "string" ? payload.senderAddress.trim().toLowerCase() : "";
          if (!/^0x[0-9a-f]{64}$/.test(txHash)) return fail("valid BNB Mainnet transaction hash required",400);
          if (!/^0x[0-9a-f]{40}$/.test(senderAddress) || /^0x0{40}$/.test(senderAddress)) return fail("valid BNB sender wallet address required",400);
          try {
            const db = observerRegistryDb();
            const result = await db.begin(async tx => {
              // A submitted sender address is not proof of wallet ownership.
              // Require the same EIP-191-verified BNB wallet link used by the
              // connected-wallet balance observer before accepting its tx hash.
              const [linkedWallet] = await tx`
                SELECT id
                  FROM wallet_links
                 WHERE user_id=${auth.user.id}
                   AND chain_key='bnb-smart-chain'
                   AND lower(address)=${senderAddress}
                   AND verified_at IS NOT NULL
                 LIMIT 1
                 FOR SHARE
              `;
              if (!linkedWallet) {
                throw Object.assign(new Error("sender must be an EIP-191-verified BNB wallet linked to this account"),{status:403});
              }
              const [order] = await tx`
                SELECT id,status,source_tx_hash,quote_expires_at
                  FROM bnb_to_native_btc_orders
                 WHERE id=${reverseSubmitMatch[1]} AND user_id=${auth.user.id}
                 FOR UPDATE
              `;
              if (!order) throw Object.assign(new Error("reverse conversion order not found"),{status:404});
              if (order.source_tx_hash) {
                if (order.source_tx_hash.toLowerCase() === txHash) return {id:order.id,status:order.status,transactionHash:txHash,replayed:true};
                throw Object.assign(new Error("a different BNB transaction hash is already attached to this order"),{status:409});
              }
              if (order.status !== "awaiting_source_deposit") throw Object.assign(new Error("order is not awaiting a BNB source deposit"),{status:409});
              if (new Date(order.quote_expires_at).getTime() <= Date.now()) throw Object.assign(new Error("quote expired before transaction submission"),{status:409});
              await tx`
                UPDATE bnb_to_native_btc_orders
                   SET source_tx_hash=${txHash},source_sender_address=${senderAddress},updated_at=now()
                 WHERE id=${order.id}
              `;
              await tx`
                INSERT INTO bnb_to_native_btc_order_events(order_id,event_type,event_data)
                VALUES(${order.id},'source_tx_submitted',${JSON.stringify({transactionHash:txHash,senderAddress})}::jsonb)
              `;
              return {id:order.id,status:"awaiting_source_deposit",transactionHash:txHash,replayed:false};
            });
            return Response.json({order:result,observerPending:true,settlementEnabled:false},{status:result.replayed?200:202,headers:noStore});
          } catch (error) {
            if (error.status) return fail(error.message || "could not submit BNB transaction hash",error.status);
            console.error("BNB reverse transaction submission failed:",error?.message || String(error));
            return fail("BNB transaction submission service unavailable",503);
          }
        }
        if (url.pathname === "/api/v1/exchange/bnb/pancakeswap-v2-pair/prepare" && req.method === "POST") {
          // Read-only RPC preparation only: this endpoint never signs or broadcasts.
          if (!(req.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) {
            return fail("application/json required",415);
          }
          const raw = await req.text();
          if (!raw || raw.length > 4096) return fail("invalid request size",413);
          let payload;
          try { payload = JSON.parse(raw); } catch { return fail("invalid JSON"); }
          try {
            const prepared = await preparePancakeV2CreatePair({
              tokenA: payload?.tokenA,
              tokenB: payload?.tokenB,
              from: payload?.walletAddress,
              rpcUrl: Bun.env.BNB_MAINNET_RPC_URL || undefined
            });
            return Response.json(prepared,{headers:noStore});
          } catch (error) {
            return fail(error.message || "could not prepare PancakeSwap Pair transaction",error.status || 400);
          }
        }
        if (url.pathname === "/api/v1/exchange/bridge/quote" && req.method === "POST") {
          if (!(req.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) {
            return fail("application/json required",415);
          }
          const raw = await req.text();
          if (!raw || raw.length > 4096) return fail("invalid request size",413);
          let payload;
          try { payload = JSON.parse(raw); } catch { return fail("invalid JSON"); }
          const recipientAddress = typeof payload?.recipientAddress === "string" ? payload.recipientAddress.trim() : "";
          if (!/^0x[a-fA-F0-9]{40}$/.test(recipientAddress) || /^0x0{40}$/i.test(recipientAddress)) {
            return fail("valid nonzero BNB Mainnet recipient address required");
          }
          try {
            const quote = quoteNativeBtcToBnb({
              amount: payload?.sourceAmount,
              receiveAsset: payload?.receiveAsset
            });
            return Response.json({
              ...quote,
              destination: { ...quote.destination, recipientAddress },
              confirmation: {
                required: true,
                network: "bitcoin-mainnet",
                automaticLock: false,
                automaticMintOrTransfer: false,
                settlementEnabled: false
              }
            },{headers:noStore});
          } catch (error) {
            return fail(error.message || "invalid conversion quote");
          }
        }
        if (url.pathname === "/api/v1/exchange/bridge/pancakeswap-v2-quote" && req.method === "POST") {
          if (!(req.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) {
            return fail("application/json required",415);
          }
          const raw = await req.text();
          if (!raw || raw.length > 4096) return fail("invalid request size",413);
          let payload;
          try { payload = JSON.parse(raw); } catch { return fail("invalid JSON"); }
          try {
            const sourceAmount = typeof payload?.sourceAmount === "string" ? payload.sourceAmount.trim() : "";
            const slippageBps = payload?.slippageBps === undefined ? 100 : Number(payload.slippageBps);
            const latestLiquidity = await readPancakeV2LiquidityStatus({rpcUrl:Bun.env.BNB_MAINNET_RPC_URL || undefined});
            const latestPair = (latestLiquidity.pairs || []).find(pair =>
              pair.asset === "BTC" && pair.quoteAsset === "WBNB" &&
              String(pair.pair || "").toLowerCase() === "0xf0245493f058725c44e05515ce85d89467572093"
            );
            if (latestLiquidity.chainId !== 56 || latestLiquidity.factory?.toLowerCase() !== "0xca143ce32fe78f1f7019d7d551a6402fc5350c73" ||
                latestPair?.pairContractVerified !== true || latestPair?.liquidityVerified !== true ||
                latestPair?.reservesPositive !== true || latestPair?.balancesCoverReserves !== true) {
              return fail("the configured BTC/WBNB PancakeSwap V2 Pair has no verified two-sided liquidity",409);
            }
            const converted = nativeBtcAmountToTokenUnits(sourceAmount, latestPair.assetDecimals);
            const marketQuote = await getGrossChainPancakeQuotes({
              amountInBaseUnits: converted.tokenBaseUnits.toString(),
              tokenInSymbol:"BTC", tokenOutSymbol:"WBNB",
              rpcUrl:Bun.env.BNB_MAINNET_RPC_URL || undefined
            });
            if (!marketQuote.bestRoute) return fail("PancakeSwap V2 returned no BTC/WBNB route",409);
            const pinnedLiquidity = await readPancakeV2LiquidityStatus({
              rpcUrl:Bun.env.BNB_MAINNET_RPC_URL || undefined,
              blockNumber:marketQuote.blockNumber
            });
            const quote = buildNativeBtcPancakeV2Quote({
              sourceAmount, tokenDecimals:latestPair.assetDecimals,
              marketQuote, liquiditySnapshot:pinnedLiquidity, slippageBps
            });
            return Response.json({
              ...quote,
              bridgeStatus: {
                deployed:false,
                escrowAddress:null,
                sourceFinalityRequired:6,
                releaseEnabled:false,
                settlementEnabled:false
              }
            },{headers:noStore});
          } catch (error) {
            return fail(error.message || "could not quote native BTC to BNB through PancakeSwap V2",error.status || 409);
          }
        }
        if (url.pathname === "/api/v1/exchange/aggregator/quote" && req.method === "GET") {
          const amountInBaseUnits = url.searchParams.get("amountInBaseUnits") || "";
          const tokenInSymbol = url.searchParams.get("tokenIn") || undefined;
          const tokenOutSymbol = url.searchParams.get("tokenOut") || undefined;
          return Response.json(await getGrossChainPancakeQuotes({
            amountInBaseUnits, tokenInSymbol, tokenOutSymbol,
            rpcUrl:Bun.env.BNB_MAINNET_RPC_URL || undefined
          }),{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/bnb/infinity-status" && req.method === "GET") {
          return Response.json(await getCachedBnbInfinityStatus(),{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/bnb/pancakeswap-v2-link-status" && req.method === "GET") {
          const [external, internalPools] = await Promise.all([
            readPancakeV2LiquidityStatus({rpcUrl:Bun.env.BNB_MAINNET_RPC_URL || undefined}),
            listAmmPools()
          ]);
          const pairs = external.pairs.map(pair => {
            const candidates = internalPools.filter(pool =>
              pool.asset1Id === "btc-native" &&
              String(pool.asset0Symbol).toUpperCase() === String(pair.quoteAsset).toUpperCase()
            );
            return {
              externalPair: pair,
              internalPoolCandidates: candidates.map(pool => ({
                poolId: pool.id, pair: pool.asset0Symbol + "/BTC",
                status: pool.status, reserve0BaseUnits: pool.reserve0BaseUnits,
                reserveNativeBtcBaseUnits: pool.reserve1BaseUnits
              })),
              mappingVerified: false,
              settlementVerified: false,
              crossVenueLiquidityLinked: false,
              reason: candidates.length
                ? "symbol-match-only; canonical asset contract mapping and funded bridge settlement are not verified"
                : "no internal pool candidate found for this external quote asset"
            };
          });
          return Response.json({
            network: "bnb-smart-chain-mainnet",
            chainId: 56,
            blockNumber: external.blockNumber,
            officialBtcToken: external.assets.find(asset => asset.role === "official-btc")?.address || null,
            internalAmmPools: internalPools.filter(pool => pool.asset0Id === "btc-native" || pool.asset1Id === "btc-native"),
            pairs,
            crossVenueLiquidityLinked: false,
            externalTradingEnabled: false,
            mode: "read-only-cross-venue-reconciliation",
            note: "A matching ticker is not proof of the same asset. Internal ledger reserves are not BNB-chain token balances. Cross-venue liquidity remains disabled until canonical asset mapping, independently funded bridge settlement, and on-chain pool custody are verified."
          },{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/bnb/pancakeswap-v2-liquidity" && req.method === "GET") {
          return Response.json(await readPancakeV2LiquidityStatus({blockNumber:url.searchParams.get("blockNumber") || undefined}),{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/bnb/pancakeswap-v2-pair-status" && req.method === "GET") {
          return Response.json(await readConfiguredPancakeV2Pair({rpcUrl:Bun.env.BNB_MAINNET_RPC_URL || undefined}),{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/bnb/bin-index/status" && req.method === "GET") {
          return Response.json(await getBnbBinPoolIndexStatus(),{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/bnb/bin-index/advance") {
          if (req.method !== "POST") return fail("POST required",405);
          const supplied = req.headers.get("x-mining-admin-token") || "";
          if (!MINING_ADMIN_TOKEN || supplied !== MINING_ADMIN_TOKEN) return fail("operator authorization required",401);
          return Response.json(await advanceBnbBinPoolIndex(),{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/bnb/wallet-balance" && req.method === "GET") {
          const address = (url.searchParams.get("address") || "").trim().toLowerCase();
          // This endpoint persists an observation, so it must be scoped to the
          // authenticated account's EIP-191-verified BNB wallet link.
          const auth = await authenticateAccountRequest(req);
          if (auth.error) return Response.json({error:auth.error},{status:auth.status,headers:noStore});
          if (!/^0x[0-9a-f]{40}$/.test(address) || /^0x0{40}$/.test(address)) {
            return Response.json({error:"valid BNB Mainnet wallet address required"},{status:400,headers:noStore});
          }
          try {
            const linkedWallet = await observerRegistryDb()`
              SELECT id
              FROM wallet_links
              WHERE user_id=${auth.user.id}
                AND chain_key='bnb-smart-chain'
                AND lower(address)=${address}
                AND verified_at IS NOT NULL
              LIMIT 1
            `;
            if (!linkedWallet.length) {
              return Response.json({error:"verified BNB wallet link required"},{status:403,headers:noStore});
            }
            const snapshot = await readAndStoreBnbWalletBalances({
              address,
              rpcUrl: Bun.env.BNB_MAINNET_RPC_URL || undefined
            });
            return Response.json(snapshot,{headers:noStore});
          } catch (error) {
            const code = getBnbWalletBalanceDiagnosticCode(error);
            console.error("BNB wallet balance snapshot failed", {
              code,
              status: Number.isInteger(error?.status) ? error.status : 503
            });
            return Response.json(
              {error:"BNB wallet balance snapshot unavailable",code},
              {status:Number.isInteger(error?.status) ? error.status : 503,headers:noStore}
            );
          }
        }
        if (url.pathname === "/api/v1/exchange/bnb/token-status" && req.method === "GET") {
          return Response.json(await readBnbTokenStatus({rpcUrl:Bun.env.BNB_MAINNET_RPC_URL || undefined}),{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/bnb/observer-status" && req.method === "GET") {
          try {
            const client = observerRegistryDb();
            const [state] = await client`
              SELECT last_block::text,last_block_hash,updated_at,
                (lease_until > now()) AS lease_active
              FROM bnb_wallet_observer_state WHERE chain_id=56
            `;
            const counts = await client`
              SELECT COUNT(*)::text AS total,
                COUNT(*) FILTER (WHERE status='confirming')::text AS confirming,
                COUNT(*) FILTER (WHERE status='confirmed')::text AS confirmed,
                COUNT(*) FILTER (WHERE status='reorged')::text AS reorged
              FROM bnb_wallet_observations WHERE chain_id=56
            `;
            return Response.json({
              enabled: Bun.env.BNB_CONNECTED_WALLET_OBSERVER_ENABLED === "true",
              running: state?.lease_active === true,
              lastBlock: state?.last_block || null,
              lastUpdatedAt: state?.updated_at || null,
              observations: counts[0]
            },{headers:noStore});
          } catch {
            return Response.json({enabled:Bun.env.BNB_CONNECTED_WALLET_OBSERVER_ENABLED === "true",running:false,error:"observer status unavailable"},{status:503,headers:noStore});
          }
        }
        if (url.pathname === "/api/v1/exchange/amm/native-mainnet-btc-btcb" && req.method === "GET") {
          try {
            return Response.json(await getNativeMainnetBtcBtcbPool(), {headers:noStore});
          } catch (error) {
            return Response.json({error:error.message || "native Mainnet AMM snapshot unavailable", verified:false},
              {status:error.status || 503,headers:noStore});
          }
        }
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
        if (url.pathname === "/api/v1/exchange/amm/apr" && req.method === "GET") {
          return Response.json({
            quoteAsset: "BTC",
            quoteAssetId: "btc-native",
            methodology: "trailing-24h-fees-annualized",
            pools: await listAmmAprAnalytics({poolId:url.searchParams.get("poolId") || null})
          },{headers:noStore});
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
        if (url.pathname === "/api/v1/exchange/native-withdrawal/readiness" && req.method === "GET") {
          const expected = Bun.env.NATIVE_WITHDRAWAL_READINESS_TOKEN || "";
          const supplied = req.headers.get("x-native-withdrawal-readiness-token") || "";
          if (!constantTimeTextEqual(expected,supplied)) return Response.json({error:"operator authorization required"},{status:401,headers:noStore});
          return Response.json(await getNativeWithdrawalReadiness(),{headers:noStore});
        }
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
        if (url.pathname === "/api/v1/exchange/bnb-wallet-observations" && req.method === "GET") {
          const auth = await authenticateAccountRequest(req);
          if (auth.error) return fail(auth.error,auth.status);
          return Response.json({
            observations: await listUserBnbWalletObservations(auth.user.id,url.searchParams.get("limit")),
            source: "bnb-mainnet-read-only-observer",
            ledger_credit: false
          },{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/withdrawals" && req.method === "GET") {
          const auth=await authenticateAccountRequest(req);
          if(auth.error) return fail(auth.error,auth.status);
          return Response.json({withdrawals:await listUserWithdrawals(auth.user.id,url.searchParams.get("limit"))},{headers:noStore});
        }
        if (url.pathname === "/api/v1/exchange/withdrawals" && req.method === "POST") {
          const auth=await authenticateAccountRequest(req);
          if(auth.error) return fail(auth.error,auth.status);
          const raw=await req.text();
          if(raw.length>16384) return fail("request payload too large",413);
          let body;
          try { body=JSON.parse(raw); } catch { return fail("valid JSON body required",400); }
          const withdrawal=await createUserNativeNetworkWithdrawal({
            userId:auth.user.id,
            destinationAddress:body?.destination_address,
            amountBtc:body?.amount_btc,
            idempotencyKey:req.headers.get("idempotency-key")||""
          });
          return Response.json({withdrawal},{status:withdrawal.replayed?200:201,headers:noStore});
        }
        if (/^\/api\/v1\/admin\/bitcoin-mainnet\/withdrawals\//.test(url.pathname)) {
          return fail("External Bitcoin Core withdrawal administration is disabled; approve native requests with approve_native_network_withdrawal.",410);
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
        if (url.pathname === "/api/v1/exchange/assets" && req.method === "GET") {
          return Response.json({assets:await listExchangeAssets()},{headers:noStore});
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
    if (url.pathname === "/pancakeswap-v2-swap.js") {
      if (req.method !== "GET" && req.method !== "HEAD") return new Response("GET required",{status:405});
      const script = await Bun.file("pancakeswap-v2-swap.js").text();
      return new Response(script,{headers:{"content-type":"text/javascript; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff"}});
    }
    if (url.pathname === "/") {
      if (req.method !== "GET" && req.method !== "HEAD") return new Response("GET required",{status:405});
      const page = applyResponsiveDocument(await Bun.file("index.html").text());
      return new Response(page,{headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff","referrer-policy":"strict-origin-when-cross-origin"}});
    }
    if (["/explorer","/wallet","/swap","/exchange","/evm"].includes(url.pathname)) {
      if (req.method !== "GET" && req.method !== "HEAD") return new Response("GET required",{status:405});
      try {
        const page = applyResponsiveDocument(await Bun.file(url.pathname.slice(1) + ".html").text());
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

// Bitcoin Mainnet observation and reserve sync are owned by the BTC service.
// The isolated Exchange service consumes their APIs/DB state and must not start duplicate workers.
if (Bun.env.EXCHANGE_SERVICE_MODE !== "1") {
  startBitcoinMainnetObservationSync();
  startNativeNetworkReserveSync();
  startBnbBinPoolIndexer();
  // Run the V31 native withdrawal worker inside the existing official web
  // service to avoid requiring a second Railway service allocation. It stays
  // inert unless NATIVE_NETWORK_WITHDRAWAL_WORKER_ENABLED=true, and broadcast
  // still requires its separate NATIVE_NETWORK_WITHDRAWAL_BROADCAST_ENABLED gate.
  startNativeNetworkWithdrawalWorker();

  // Optional read-only BNB Mainnet observer. It runs as a supervised child
  // process inside the existing web service when explicitly enabled; it never
  // signs, broadcasts, or credits the exchange ledger.
  if (Bun.env.BNB_CONNECTED_WALLET_OBSERVER_ENABLED === "true") {
    let retryDelayMs = 5000;
    let observerChild = null;
    const superviseBnbObserver = async () => {
      while (true) {
        observerChild = Bun.spawn(["bun", "run", "bnb-connected-wallet-observer-worker.js"], {
          env: { ...Bun.env },
          stdout: "inherit",
          stderr: "inherit"
        });
        const exitCode = await observerChild.exited;
        console.error("BNB connected-wallet observer exited with code", exitCode,
          "- restarting after", retryDelayMs, "ms");
        await Bun.sleep(retryDelayMs);
        retryDelayMs = Math.min(retryDelayMs * 2, 60000);
      }
    };
    superviseBnbObserver().catch(error => {
      console.error("BNB observer supervisor failed:", error?.message || String(error));
    });
  }
}
