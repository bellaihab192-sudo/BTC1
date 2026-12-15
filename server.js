import { handleAccountRequest, authenticateAccountRequest } from "./account-api.js";
import { inspectBitcoinMainnetAddress } from "./bitcoin-mainnet-address.js";
import postgres from "postgres";
import { createHash } from "node:crypto";
import { startBitcoinMainnetObservationSync, validateEvent, mirrorEvent } from "./bitcoin-observer-sync.js";
import { startNativeNetworkReserveSync, getNativeNetworkReserveStatus } from "./native-network-reserve-sync.js";
import { listExchangeMarkets, listExchangeMarketCatalog, getExchangeOrderBook, placeLimitOrder, cancelLimitOrder, listUserExchangeOrders, listUserExchangeTrades, listExchangeTrades, listUserExchangeBalances, checkExchangeDatabase, getExchangeHealth, listUserDeposits, listUserDepositAddresses, createUserBitcoinMainnetDepositAddress, listUserWithdrawals, listStakingPrograms, listUserStakingPositions } from "./exchange-service.js";
import { listAmmPools, getAmmQuote, executeAmmSwap } from "./amm-service.js";
import { getEvmNetworkStatus } from "./evm-network.js";
import { verifyEvmContractDeployment } from "./evm-contract-verification.js";
import { buildErc20Deployment, parseTokenSupply } from "./evm-token-deployment.js";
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

  if (!isRead && !isSignedTxSubmission && !isMiningStart && !isMiningStop && !isBitcoinMainnetBroadcast) {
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
    if (url.pathname === "/assets/bitcoin-mainnet-logo.svg") {
      if (req.method !== "GET" && req.method !== "HEAD") return new Response("GET required",{status:405});
      return new Response(await Bun.file("assets/bitcoin-mainnet-logo.svg").text(),{
        headers:{"content-type":"image/svg+xml; charset=utf-8","cache-control":"public, max-age=3600","x-content-type-options":"nosniff"}
      });
    }
    if (url.pathname === "/api/v1/evm/network/status" && req.method === "GET") {
      try {
        const status = await getEvmNetworkStatus();
        return Response.json(status,{headers:noStore});
      } catch (error) {
        console.error("EVM network preflight failed:",error?.message || String(error));
        return Response.json({configured:true,status:"rpc_error",error:"EVM RPC preflight failed; check server logs."},{status:502,headers:noStore});
      }
    }
    if (url.pathname === "/api/v1/network/evm/approve" && req.method === "POST") {
      const supplied=(req.headers.get("authorization") || "").replace(/^Bearer\s+/i,"");
      const adminToken=Bun.env.EVM_REGISTRY_ADMIN_TOKEN || "";
      if (!adminToken || supplied !== adminToken) return Response.json({error:"unauthorized"},{status:401,headers:noStore});
      const expectedChainId=String(Bun.env.EVM_EXPECTED_CHAIN_ID || "").trim();
      if (!expectedChainId) return Response.json({error:"an explicitly approved EVM_EXPECTED_CHAIN_ID is required"},{status:409,headers:noStore});
      try {
        const status=await getEvmNetworkStatus();
        if (status.status !== "chain_id_match" || !status.detectedChainId || status.detectedChainId !== status.expectedChainId) {
          return Response.json({error:"live EVM RPC does not match the configured approved Chain ID",networkStatus:status.status},{status:409,headers:noStore});
        }
        const rows=await observerRegistryDb().unsafe(
          'UPDATE network_profiles SET evm_chain_id=$1::numeric,updated_at=now() WHERE network_key=\'bitcoin-mainnet\' RETURNING network_key AS "networkKey",display_name AS "displayName",evm_chain_id::text AS "evmChainId"',
          [status.detectedChainId]
        );
        if (!rows[0]) return Response.json({error:"Bitcoin Mainnet network profile not found"},{status:404,headers:noStore});
        return Response.json({profile:rows[0],verification:{status:"chain_id_match",source:"live eth_chainId RPC"}},{headers:noStore});
      } catch (error) {
        console.error("EVM Chain ID approval failed:",error?.message || String(error));
        return Response.json({error:"EVM Chain ID approval failed"},{status:503,headers:noStore});
      }
    }
    if (url.pathname === "/api/v1/network/logo/verify" && req.method === "GET") {
      try {
        const asset=await Bun.file("assets/bitcoin-mainnet-logo.svg").arrayBuffer();
        const actualHash=createHash("sha256").update(Buffer.from(asset)).digest("hex");
        const sql=observerRegistryDb();
        const rows=await sql.unsafe("SELECT logo_uri,logo_sha256 FROM network_profiles WHERE network_key=$1 LIMIT 1",["bitcoin-mainnet"]);
        const profile=rows[0];
        if (!profile) return Response.json({verified:false,status:"profile_missing"},{status:404,headers:noStore});
        const hashMatches=Boolean(profile.logo_sha256) && profile.logo_sha256===actualHash;
        const pathMatches=profile.logo_uri==="/assets/bitcoin-mainnet-logo.svg";
        return Response.json({verified:hashMatches && pathMatches,status:hashMatches && pathMatches?"verified":"logo_hash_mismatch",logoUri:profile.logo_uri,sha256:actualHash,registeredSha256:profile.logo_sha256},{headers:noStore});
      } catch (error) {
        console.error("Network logo verification failed:",error?.message || String(error));
        return Response.json({verified:false,status:"verification_error"},{status:503,headers:noStore});
      }
    }
    if (url.pathname === "/api/v1/network/profile" && req.method === "GET") {
      try {
        const rows = await observerRegistryDb()`SELECT network_key AS "networkKey",
          display_name AS "displayName",network_type AS "networkType",
          lifecycle_status AS "lifecycleStatus",native_symbol AS "nativeSymbol",
          native_asset_name AS "nativeAssetName",logo_uri AS "logoUri",
          logo_sha256 AS "logoSha256",
          explorer_url AS "explorerUrl",chain_id::text AS "chainId",
          evm_chain_id::text AS "evmChainId",
          metadata,updated_at AS "updatedAt"
          FROM network_profiles WHERE network_key='bitcoin-mainnet'`;
        if (!rows[0]) return Response.json({error:"network profile unavailable"},{status:404,headers:noStore});
        return Response.json({profile:rows[0]},{headers:noStore});
      } catch (error) {
        console.error("Network profile lookup failed:",error?.message || String(error));
        return Response.json({error:"network profile unavailable"},{status:503,headers:noStore});
      }
    }
    if (url.pathname === "/api/v1/evm/tokens/logo-upload" && req.method === "POST") {
      const supplied=(req.headers.get("authorization") || "").replace(/^Bearer\s+/i,"");
      const registryToken=Bun.env.EVM_REGISTRY_ADMIN_TOKEN || "";
      if (!registryToken || supplied !== registryToken) return Response.json({error:"unauthorized"},{status:401,headers:noStore});
      const declared=Number(req.headers.get("content-length") || 0);
      if (declared > 700000) return Response.json({error:"logo upload exceeds 512 KiB limit"},{status:413,headers:noStore});
      try {
        const uploadBody=await req.arrayBuffer();
        if (uploadBody.byteLength > 700000) return Response.json({error:"logo upload exceeds 512 KiB limit"},{status:413,headers:noStore});
        const form=await new Response(uploadBody,{headers:{"content-type":req.headers.get("content-type") || ""}}).formData();
        const tokenId=String(form.get("tokenId") || "").trim();
        const file=form.get("logo");
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(tokenId) || !(file instanceof File))
          return Response.json({error:"valid tokenId and logo file are required"},{status:400,headers:noStore});
        if (file.size < 1 || file.size > 512*1024) return Response.json({error:"logo must be between 1 byte and 512 KiB"},{status:413,headers:noStore});
        const mime=file.type.toLowerCase();
        if (!["image/png","image/jpeg","image/webp"].includes(mime)) return Response.json({error:"logo format must be PNG, JPEG, or WebP"},{status:415,headers:noStore});
        const bytes=Buffer.from(await file.arrayBuffer());
        const valid=(mime==="image/png" && bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))
          || (mime==="image/jpeg" && bytes[0]===0xff && bytes[1]===0xd8 && bytes[bytes.length-2]===0xff && bytes[bytes.length-1]===0xd9)
          || (mime==="image/webp" && bytes.toString("ascii",0,4)==="RIFF" && bytes.toString("ascii",8,12)==="WEBP");
        if (!valid) return Response.json({error:"file content does not match its image format"},{status:415,headers:noStore});
        const hash=createHash("sha256").update(bytes).digest("hex");
        const logoUri="/api/v1/evm/tokens/"+tokenId+"/logo?v="+hash.slice(0,16);
        const sql=observerRegistryDb();
        const rows=await sql.unsafe("UPDATE evm_token_registry SET logo_data=$1,logo_mime=$2,logo_sha256=$3,logo_uri=$4,updated_at=now() WHERE id=$5::uuid AND network_key='bitcoin-mainnet' AND verification_status='draft' RETURNING id,logo_uri AS \"logoUri\",logo_sha256 AS \"logoSha256\"",[bytes,mime,hash,logoUri,tokenId]);
        if (!rows[0]) return Response.json({error:"eligible token draft not found"},{status:404,headers:noStore});
        return Response.json({token:rows[0],logo:{mimeType:mime,bytes:bytes.length,sha256:hash,persisted:true}},{status:200,headers:noStore});
      } catch (error) {
        console.error("EVM token logo upload failed:",error?.message || String(error));
        return Response.json({error:"logo upload could not be persisted"},{status:503,headers:noStore});
      }
    }
    const tokenLogoMatch=url.pathname.match(/^\/api\/v1\/evm\/tokens\/([0-9a-f-]{36})\/logo$/i);
    if (tokenLogoMatch && req.method === "GET") {
      try {
        const rows=await observerRegistryDb().unsafe("SELECT logo_data,logo_mime,logo_sha256 FROM evm_token_registry WHERE id=$1::uuid AND network_key='bitcoin-mainnet' LIMIT 1",[tokenLogoMatch[1]]);
        const logo=rows[0];
        if (!logo?.logo_data || !logo.logo_mime || !logo.logo_sha256) return Response.json({error:"token logo not found"},{status:404,headers:noStore});
        const bytes=Buffer.from(logo.logo_data);
        const actual=createHash("sha256").update(bytes).digest("hex");
        if (actual!==logo.logo_sha256) return Response.json({error:"stored logo integrity check failed"},{status:500,headers:noStore});
        return new Response(bytes,{headers:{"content-type":logo.logo_mime,"content-length":String(bytes.length),"cache-control":"public, max-age=3600","x-content-type-options":"nosniff","etag":'"'+actual+'"'}});
      } catch (error) {
        console.error("EVM token logo read failed:",error?.message || String(error));
        return Response.json({error:"token logo unavailable"},{status:503,headers:noStore});
      }
    }
    if (url.pathname === "/api/v1/evm/tokens/prepare-deployment" && req.method === "POST") {
      const supplied=(req.headers.get("authorization") || "").replace(/^Bearer\s+/i,"");
      const registryToken=Bun.env.EVM_REGISTRY_ADMIN_TOKEN || "";
      if (!registryToken || supplied !== registryToken) return Response.json({error:"unauthorized"},{status:401,headers:noStore});
      const raw=await req.text(); if(raw.length>8192) return Response.json({error:"request too large"},{status:413,headers:noStore});
      let body; try{body=JSON.parse(raw);}catch{return Response.json({error:"invalid JSON"},{status:400,headers:noStore});}
      const tokenId=String(body.tokenId||"").trim(),ownerAddress=String(body.ownerAddress||"").trim(),amount=String(body.initialSupply||"").trim();
      if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(tokenId)) return Response.json({error:"invalid token ID"},{status:400,headers:noStore});
      const rpcUrl=Bun.env.EVM_RPC_URL||"",expectedChainId=Bun.env.EVM_EXPECTED_CHAIN_ID||"";
      if(!rpcUrl||!expectedChainId) return Response.json({error:"EVM RPC and approved Chain ID are required before preparing a deployment"},{status:409,headers:noStore});
      try{
        const network=await getEvmNetworkStatus({rpcUrl,expectedChainId});
        if(network.status!=="chain_id_match") return Response.json({error:"configured EVM RPC does not match the approved Chain ID",networkStatus:network.status},{status:409,headers:noStore});
        const rows=await observerRegistryDb().unsafe("SELECT id,token_name,token_symbol,decimals,verification_status,logo_data,logo_mime,logo_sha256 FROM evm_token_registry WHERE id=$1::uuid AND network_key='bitcoin-mainnet' LIMIT 1",[tokenId]);
        const token=rows[0];
        if(!token||token.verification_status!=="draft") return Response.json({error:"only an existing draft token can be deployed"},{status:409,headers:noStore});
        if(token.decimals===null) return Response.json({error:"set token decimals before deployment"},{status:409,headers:noStore});
        if(!token.logo_data || !token.logo_mime || !token.logo_sha256) return Response.json({error:"upload the token logo before deployment"},{status:409,headers:noStore});
        const actualLogoHash=createHash("sha256").update(Buffer.from(token.logo_data)).digest("hex");
        if(actualLogoHash!==token.logo_sha256) return Response.json({error:"token logo SHA-256 verification failed; upload the logo again"},{status:409,headers:noStore});
        const initialSupply=parseTokenSupply(amount,Number(token.decimals));
        const deployment=await buildErc20Deployment({tokenName:token.token_name,tokenSymbol:token.token_symbol,decimals:Number(token.decimals),initialSupply,ownerAddress});
        return Response.json({chainId:network.detectedChainId,initCode:deployment.initCode,initialSupply:deployment.initialSupply,ownerAddress:deployment.ownerAddress,compilerVersion:deployment.compilerVersion,sourceSha256:deployment.sourceSha256,contractName:deployment.contractName},{headers:noStore});
      }catch(error){return Response.json({error:error?.message||"deployment preparation failed"},{status:422,headers:noStore});}
    }
    if (url.pathname === "/api/v1/evm/tokens/deployment-submitted" && req.method === "POST") {
      const supplied=(req.headers.get("authorization") || "").replace(/^Bearer\s+/i,"");
      const registryToken=Bun.env.EVM_REGISTRY_ADMIN_TOKEN || "";
      if (!registryToken || supplied !== registryToken) return Response.json({error:"unauthorized"},{status:401,headers:noStore});
      const raw=await req.text(); if(raw.length>8192) return Response.json({error:"request too large"},{status:413,headers:noStore});
      let body; try{body=JSON.parse(raw);}catch{return Response.json({error:"invalid JSON"},{status:400,headers:noStore});}
      const tokenId=String(body.tokenId||"").trim(),contractAddress=String(body.contractAddress||"").trim(),deploymentTxHash=String(body.deploymentTxHash||"").trim(),ownerAddress=String(body.ownerAddress||"").trim(),initialSupply=String(body.initialSupply||"").trim();
      if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(tokenId)||!/^0x[0-9a-fA-F]{40}$/.test(contractAddress)||!/^0x[0-9a-fA-F]{64}$/.test(deploymentTxHash)||!/^0x[0-9a-fA-F]{40}$/.test(ownerAddress)||!/^[1-9][0-9]*$/.test(initialSupply)) return Response.json({error:"invalid submitted deployment details"},{status:400,headers:noStore});
      try{
        const rpcUrl=Bun.env.EVM_RPC_URL||"",expectedChainId=Bun.env.EVM_EXPECTED_CHAIN_ID||"";
        const evidence=await verifyEvmContractDeployment({rpcUrl,expectedChainId,contractAddress,deploymentTxHash});
        const rows=await observerRegistryDb().unsafe("UPDATE evm_token_registry SET contract_address=$1,deployment_tx_hash=$2,owner_address=$3,initial_supply=$4::numeric,evm_chain_id=$5::numeric,verification_status='deployed_unverified',metadata=metadata || $6::jsonb,updated_at=now() WHERE id=$7::uuid AND network_key='bitcoin-mainnet' AND verification_status='draft' RETURNING id,contract_address AS \"contractAddress\",deployment_tx_hash AS \"deploymentTxHash\",verification_status AS \"verificationStatus\",evm_chain_id::text AS \"chainId\"",[contractAddress,deploymentTxHash,ownerAddress,initialSupply,evidence.chainId,JSON.stringify({deploymentContract:"BitcoinMainnetToken",deploymentSource:"website-wallet-signature"}),tokenId]);
        if(!rows[0]) return Response.json({error:"draft token not found or already submitted"},{status:409,headers:noStore});
        return Response.json({token:rows[0]},{headers:noStore});
      }catch(error){console.error("EVM deployment submission record failed:",error?.message||String(error));return Response.json({error:"deployment submission could not be recorded"},{status:503,headers:noStore});}
    }
    if (url.pathname === "/api/v1/evm/tokens/verify" && req.method === "POST") {
      const supplied=(req.headers.get("authorization") || "").replace(/^Bearer\s+/i,"");
      const registryToken=Bun.env.EVM_REGISTRY_ADMIN_TOKEN || "";
      if (!registryToken || supplied !== registryToken) return Response.json({error:"unauthorized"},{status:401,headers:noStore});
      const raw=await req.text();
      if (raw.length > 8192) return Response.json({error:"request too large"},{status:413,headers:noStore});
      let body; try { body=JSON.parse(raw); } catch { return Response.json({error:"invalid JSON"},{status:400,headers:noStore}); }
      const tokenId=String(body.tokenId || "").trim();
      const contractAddress=String(body.contractAddress || "").trim();
      const deploymentTxHash=String(body.deploymentTxHash || "").trim();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(tokenId) || !/^0x[0-9a-fA-F]{40}$/.test(contractAddress) || !/^0x[0-9a-fA-F]{64}$/.test(deploymentTxHash)) return Response.json({error:"invalid verification input"},{status:400,headers:noStore});
      const rpcUrl=Bun.env.EVM_RPC_URL || "";
      const expectedChainId=Bun.env.EVM_EXPECTED_CHAIN_ID || "";
      if (!rpcUrl || !expectedChainId) return Response.json({error:"EVM RPC and explicitly approved expected Chain ID are required"},{status:409,headers:noStore});
      try {
        const sql=observerRegistryDb();
        const rows=await sql.unsafe("SELECT id,network_key,verification_status,token_name,token_symbol,decimals,initial_supply::text AS initial_supply,owner_address,contract_address,deployment_tx_hash,logo_data,logo_mime,logo_sha256 FROM evm_token_registry WHERE id=$1::uuid LIMIT 1",[tokenId]);
        const token=rows[0];
        if (!token) return Response.json({error:"token draft not found"},{status:404,headers:noStore});
        if (token.network_key !== "bitcoin-mainnet" || token.verification_status !== "deployed_unverified" || !token.initial_supply || !token.owner_address || token.decimals===null || token.contract_address?.toLowerCase()!==contractAddress.toLowerCase() || token.deployment_tx_hash?.toLowerCase()!==deploymentTxHash.toLowerCase()) return Response.json({error:"submitted deployment and constructor metadata must match the registered token draft"},{status:409,headers:noStore});
        if(!token.logo_data || !token.logo_mime || !token.logo_sha256 || createHash("sha256").update(Buffer.from(token.logo_data)).digest("hex")!==token.logo_sha256) return Response.json({error:"a valid SHA-256 verified token logo is required before contract verification"},{status:409,headers:noStore});
        const artifact=await buildErc20Deployment({tokenName:token.token_name,tokenSymbol:token.token_symbol,decimals:Number(token.decimals),initialSupply:token.initial_supply,ownerAddress:token.owner_address});
        const evidence=await verifyEvmContractDeployment({rpcUrl,expectedChainId,contractAddress,deploymentTxHash,expectedToken:{name:token.token_name,symbol:token.token_symbol,decimals:Number(token.decimals),initialSupply:token.initial_supply,ownerAddress:token.owner_address,runtimeBytecode:artifact.runtimeBytecode}});
        const meta=JSON.stringify({verification:"eth_chainId + successful deployment receipt + non-empty eth_getCode"});
        const updated=await sql.unsafe("UPDATE evm_token_registry SET evm_chain_id=$1::numeric,contract_address=$2,deployment_tx_hash=$3,verification_status=$4,verification_source=$5,verified_at=now(),metadata=metadata || $6::jsonb,updated_at=now() WHERE id=$7::uuid RETURNING id,token_name,token_symbol,evm_chain_id,contract_address,deployment_tx_hash,verification_status,verification_source,verified_at",[evidence.chainId,evidence.contractAddress,evidence.deploymentTxHash,"verified",evidence.verificationSource,meta,tokenId]);
        return Response.json({token:updated[0],evidence},{headers:noStore});
      } catch (error) {
        console.error("EVM contract verification failed:",error?.message || String(error));
        return Response.json({error:error?.message || "on-chain verification failed"},{status:422,headers:noStore});
      }
    }
    if (url.pathname === "/api/v1/evm/tokens" && req.method === "POST") {
      const supplied=(req.headers.get("authorization") || "").replace(/^Bearer\s+/i,"");
      const registryToken=Bun.env.EVM_REGISTRY_ADMIN_TOKEN || "";
      if (!registryToken || supplied !== registryToken) return Response.json({error:"unauthorized"},{status:401,headers:noStore});
      const raw=await req.text();
      if (raw.length > 8192) return Response.json({error:"request too large"},{status:413,headers:noStore});
      let body;
      try { body=JSON.parse(raw); } catch { return Response.json({error:"invalid JSON"},{status:400,headers:noStore}); }
      const tokenName=String(body.tokenName || "").trim();
      const tokenSymbol=String(body.tokenSymbol || "").trim().toUpperCase();
      const decimals=body.decimals === "" || body.decimals == null ? null : Number(body.decimals);
      const logoUri=body.logoUri == null || body.logoUri === "" ? null : String(body.logoUri).trim();
      if (!tokenName || tokenName.length > 80 || !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,19}$/.test(tokenSymbol))
        return Response.json({error:"invalid token name or symbol"},{status:400,headers:noStore});
      if (decimals !== null && (!Number.isInteger(decimals) || decimals < 0 || decimals > 36))
        return Response.json({error:"decimals must be an integer from 0 to 36"},{status:400,headers:noStore});
      if (logoUri && !(logoUri.startsWith("/") && !logoUri.startsWith("//")) && !/^https:\/\//i.test(logoUri))
        return Response.json({error:"logoUri must be a same-site path or HTTPS URL"},{status:400,headers:noStore});
      try {
        const rows=await observerRegistryDb()`INSERT INTO evm_token_registry
          (network_key,token_name,token_symbol,decimals,logo_uri,token_standard,verification_status,metadata)
          VALUES ('bitcoin-mainnet',${tokenName},${tokenSymbol},${decimals},${logoUri},'ERC-20','draft',
            jsonb_build_object('registration_source','admin-api','deployment_state','not_deployed'))
          RETURNING id,network_key AS "networkKey",token_name AS "tokenName",
            token_symbol AS "tokenSymbol",decimals,logo_uri AS "logoUri",
            evm_chain_id::text AS "chainId",contract_address AS "contractAddress",
            deployment_tx_hash AS "deploymentTxHash",token_standard AS "tokenStandard",
            verification_status AS "verificationStatus",created_at AS "createdAt"`;
        return Response.json({token:rows[0]}, {status:201,headers:noStore});
      } catch (error) {
        console.error("EVM token draft registration failed:",error?.message || String(error));
        return Response.json({error:"token registration unavailable"},{status:503,headers:noStore});
      }
    }
    if (url.pathname === "/api/v1/evm/tokens" && req.method === "GET") {
      try {
        const networkKey = url.searchParams.get("networkKey") || "bitcoin-mainnet";
        const supplied=(req.headers.get("authorization") || "").replace(/^Bearer\s+/i,"");
        const registryToken=Bun.env.EVM_REGISTRY_ADMIN_TOKEN || "";
        const isAdmin=Boolean(registryToken) && supplied===registryToken;
        const requestedStatus=url.searchParams.get("status") || "verified";
        const allowedStatuses=new Set(["all","draft","pending_deployment","deployed_unverified","verified","disabled"]);
        if (isAdmin && !allowedStatuses.has(requestedStatus))
          return Response.json({error:"invalid registry status filter"},{status:400,headers:noStore});
        const status=isAdmin ? requestedStatus : "verified";
        const rows = await observerRegistryDb()`SELECT id,network_key AS "networkKey",
          token_name AS "tokenName",token_symbol AS "tokenSymbol",decimals,
          logo_uri AS "logoUri",logo_sha256 AS "logoSha256",
          evm_chain_id::text AS "chainId",evm_chain_name AS "chainName",
          contract_address AS "contractAddress",deployment_tx_hash AS "deploymentTxHash",
          token_standard AS "tokenStandard",verification_status AS "verificationStatus",
          verification_source AS "verificationSource",verified_at AS "verifiedAt",
          metadata,created_at AS "createdAt",updated_at AS "updatedAt"
          FROM evm_token_registry
          WHERE network_key=${networkKey}
            AND (${status === "all"} OR (verification_status=${status} AND logo_data IS NOT NULL AND logo_mime IS NOT NULL AND logo_sha256 IS NOT NULL))
          ORDER BY created_at DESC LIMIT 500`;
        return Response.json({networkKey,tokens:rows},{headers:noStore});
      } catch (error) {
        console.error("EVM token registry lookup failed:",error?.message || String(error));
        return Response.json({error:"EVM token registry unavailable"},{status:503,headers:noStore});
      }
    }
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
    if (["/explorer","/wallet","/swap","/exchange","/tokens"].includes(url.pathname)) {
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
