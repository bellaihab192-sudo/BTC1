import postgres from "postgres";

const CHAIN_ID_HEX = "0x38";
const ALLOWED_ASSETS = ["BNB", "BTC", "BTCB", "USDT", "WBNB"];
let databaseClient;

export function getBnbWalletBalanceDiagnosticCode(error) {
  const code = error?.diagnosticCode;
  if (["rpc_timeout","rpc_http_error","rpc_unavailable","rpc_chain_mismatch","rpc_invalid_response","database_unavailable","balance_snapshot_failed"].includes(code)) return code;
  if (error?.name === "TimeoutError" || error?.name === "AbortError") return "rpc_timeout";
  if (/DATABASE_URL|database|postgres/i.test(String(error?.message || ""))) return "database_unavailable";
  return "balance_snapshot_failed";
}

export function isValidBnbWalletAddress(address) {
  return typeof address === "string" && /^0x[0-9a-f]{40}$/i.test(address) && !/^0x0{40}$/i.test(address);
}

export function encodeBnbBalanceOf(address) {
  if (!isValidBnbWalletAddress(address)) throw Object.assign(new Error("valid nonzero BNB wallet address required"), {status:400});
  return "70a08231" + address.slice(2).toLowerCase().padStart(64, "0");
}

export function isBnbTokenTransferVerified({verificationStatus,onChainSymbol,expectedSymbol}) {
  return verificationStatus === "verified" && typeof onChainSymbol === "string" && onChainSymbol.toUpperCase() === expectedSymbol;
}

export function shouldVerifyBnbAssetIdentity({symbol,onChainSymbol}) {
  if (symbol === "BNB") return true;
  return typeof onChainSymbol === "string" && onChainSymbol.toUpperCase() === symbol;
}

export function decodeBnbUint(value, field = "uint") {
  if (typeof value !== "string" || !/^0x[0-9a-f]{64,}$/i.test(value)) {
    throw new Error("invalid " + field + " response from BNB Mainnet RPC");
  }
  return BigInt(value);
}

function decodeAbiString(value) {
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) return "";
  const data = value.slice(2);
  let bytes;
  if (data.length === 64) {
    bytes = data.match(/.{2}/g) || [];
  } else {
    if (data.length < 128) return "";
    const offset = Number(BigInt("0x" + data.slice(0,64))) * 2;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset + 64 > data.length) return "";
    const length = Number(BigInt("0x" + data.slice(offset,offset+64)));
    if (!Number.isSafeInteger(length) || length < 0 || length > 128) return "";
    const raw = data.slice(offset+64,offset+64+length*2);
    if (raw.length !== length*2) return "";
    bytes = raw.match(/.{2}/g) || [];
  }
  return new TextDecoder().decode(new Uint8Array(bytes.map(x=>parseInt(x,16)))).replace(/\0+$/g,"").trim();
}

function getDb() {
  const url = Bun.env.DATABASE_URL || "";
  if (!url) throw Object.assign(new Error("DATABASE_URL is not configured"), {status:503});
  if (!databaseClient) databaseClient = postgres(url,{max:2,idle_timeout:10,connect_timeout:10});
  return databaseClient;
}

export async function readAndStoreBnbWalletBalances({
  address,
  rpcUrl = Bun.env.BNB_MAINNET_RPC_URL || "https://bsc-dataseed.binance.org/",
  fetchImpl = fetch,
  db = getDb()
} = {}) {
  if (!isValidBnbWalletAddress(address)) throw Object.assign(new Error("valid nonzero BNB wallet address required"), {status:400});
  if (typeof rpcUrl !== "string" || !/^https:\/\//i.test(rpcUrl)) throw Object.assign(new Error("BNB Mainnet RPC must use HTTPS"), {status:503});
  const wallet = address.toLowerCase();
  let requestId = 0;
  async function rpc(method, params) {
    const id = ++requestId;
    let response;
    try {
      response = await fetchImpl(rpcUrl,{
        method:"POST",
        headers:{"content-type":"application/json",accept:"application/json"},
        body:JSON.stringify({jsonrpc:"2.0",id,method,params}),
        signal:AbortSignal.timeout(12000)
      });
    } catch (error) {
      throw Object.assign(new Error("BNB Mainnet RPC unavailable"),{status:503,diagnosticCode:/timeout|abort/i.test(String(error?.name||"")+" "+String(error?.message||""))?"rpc_timeout":"rpc_unavailable"});
    }
    if (!response?.ok) throw Object.assign(new Error("BNB Mainnet RPC returned an unsuccessful HTTP status"),{status:503,diagnosticCode:"rpc_http_error"});
    let payload;\n    try { payload=await response.json(); } catch { throw Object.assign(new Error("invalid BNB Mainnet RPC JSON response"),{status:503,diagnosticCode:"rpc_invalid_response"}); }
    if (payload?.id!==id || payload?.error || !Object.hasOwn(payload || {},"result")) {
      throw Object.assign(new Error("invalid BNB Mainnet RPC response"),{status:503,diagnosticCode:"rpc_invalid_response"});
    }
    return payload.result;
  }

  const [chainId,blockHex] = await Promise.all([rpc("eth_chainId",[]),rpc("eth_blockNumber",[])]);
  if (String(chainId).toLowerCase()!==CHAIN_ID_HEX) throw Object.assign(new Error("configured RPC is not BNB Smart Chain Mainnet (56)"),{status:503,diagnosticCode:"rpc_chain_mismatch"});
  if (typeof blockHex!=="string" || !/^0x[0-9a-f]+$/i.test(blockHex)) {
    throw Object.assign(new Error("BNB RPC returned an invalid block number"),{status:503});
  }
  const block=await rpc("eth_getBlockByNumber",[blockHex,false]);
  if (!block?.hash || !/^0x[0-9a-f]{64}$/i.test(block.hash)) {
    throw Object.assign(new Error("BNB RPC returned an invalid block identity"),{status:503});
  }
  const blockNumber=BigInt(blockHex).toString();
  const assets=await db`
    SELECT symbol,lower(token_address) AS token_address,decimals,verification_status
    FROM bnb_mainnet_assets
    WHERE chain_id=56 AND symbol = ANY(${ALLOWED_ASSETS})
    ORDER BY CASE symbol WHEN 'BNB' THEN 0 WHEN 'BTC' THEN 1 WHEN 'BTCB' THEN 2 WHEN 'USDT' THEN 3 WHEN 'WBNB' THEN 4 ELSE 5 END
  `;
  const present=new Set(assets.map(x=>x.symbol));
  for (const symbol of ALLOWED_ASSETS) if (!present.has(symbol)) throw Object.assign(new Error("BNB asset registry is missing "+symbol),{status:503});

  const balances=await Promise.all(assets.map(async asset=>{
    const decimals=Number(asset.decimals);
    if (!Number.isInteger(decimals)||decimals<0||decimals>18) throw new Error("invalid configured decimals for "+asset.symbol);
    if (asset.symbol==="BNB") {
      const raw=decodeBnbUint(await rpc("eth_getBalance",[wallet,blockHex]),"BNB balance");
      return {symbol:asset.symbol,tokenAddress:null,decimals,raw:raw.toString(),identityVerified:true,verificationStatus:"verified",registryVerificationStatus:"verified"};
    }
    const token=asset.token_address;
    if (!isValidBnbWalletAddress(token)) throw new Error("invalid registered contract address for "+asset.symbol);
    const code=await rpc("eth_getCode",[token,blockHex]);
    if (typeof code!=="string"||code==="0x"||!/^0x(?:[0-9a-f]{2})+$/i.test(code)) {
      throw Object.assign(new Error(asset.symbol+" contract has no deployed bytecode at the observed block"),{status:503});
    }
    const [decimalsRaw,symbolRaw,balanceRaw]=await Promise.all([
      rpc("eth_call",[{to:token,data:"0x313ce567"},blockHex]),
      rpc("eth_call",[{to:token,data:"0x95d89b41"},blockHex]),
      rpc("eth_call",[{to:token,data:"0x"+encodeBnbBalanceOf(wallet)},blockHex])
    ]);
    const onChainDecimals=decodeBnbUint(decimalsRaw,asset.symbol+" decimals");
    const onChainSymbol=decodeAbiString(symbolRaw);
    if (onChainDecimals!==BigInt(decimals)) throw Object.assign(new Error(asset.symbol+" token decimals do not match the BNB asset registry"),{status:409});
    return {
      symbol:asset.symbol,tokenAddress:token,decimals,
      raw:decodeBnbUint(balanceRaw,asset.symbol+" balance").toString(),
      onChainSymbol,
      identityVerified:shouldVerifyBnbAssetIdentity({symbol:asset.symbol,onChainSymbol}),
      onChainIdentityMatched:onChainSymbol.toUpperCase()===asset.symbol,
      verificationStatus:asset.verification_status,
      registryVerificationStatus:shouldVerifyBnbAssetIdentity({symbol:asset.symbol,onChainSymbol}) ? "verified" : asset.verification_status
    };
  }));

  const previous=await db`
    SELECT asset_symbol,balance_raw::text AS balance_raw,block_number::text AS block_number,block_hash
    FROM bnb_wallet_balance_snapshots
    WHERE chain_id=56 AND wallet_address=${wallet}
  `;
  const previousBySymbol=new Map(previous.map(x=>[x.asset_symbol,x]));
  await db.begin(async tx=>{
    for (const item of balances) {
      // Record token identity verification separately from inventory and trading approval.
      // Only the fixed, owner-configured contract address with matching live metadata is verified.
      const identityMatches = shouldVerifyBnbAssetIdentity({
        symbol:item.symbol,
        onChainSymbol:item.onChainSymbol
      });
      if (identityMatches) {
        if (item.symbol === "BNB") {
          const verified = await tx`
            UPDATE bnb_mainnet_assets
               SET verification_status='verified', verified_at=now(),
                   verification_block=${blockNumber}, updated_at=now()
             WHERE chain_id=56 AND symbol='BNB' AND payout_mode='native'
               AND lower(token_address)='0x0000000000000000000000000000000000000000'
               AND decimals=${item.decimals}
            RETURNING symbol
          `;
          if (verified.length !== 1) throw Object.assign(new Error("native BNB registry entry did not match the verified Mainnet identity"), {status:409});
        } else {
          const verified = await tx`
            UPDATE bnb_mainnet_assets
               SET verification_status='verified', verified_at=now(),
                   verification_block=${blockNumber}, updated_at=now()
             WHERE chain_id=56 AND symbol=${item.symbol} AND payout_mode='erc20'
               AND lower(token_address)=lower(${item.tokenAddress})
               AND decimals=${item.decimals}
            RETURNING symbol
          `;
          if (verified.length !== 1) throw Object.assign(new Error(item.symbol + " registry entry did not match the verified Mainnet contract"), {status:409});
        }
      }
      await tx`
        INSERT INTO bnb_wallet_balance_snapshots
          (chain_id,wallet_address,asset_symbol,token_address,decimals,balance_raw,block_number,block_hash,observed_at)
        VALUES
          (56,${wallet},${item.symbol},${item.tokenAddress},${item.decimals},${item.raw},${blockNumber},${block.hash.toLowerCase()},now())
        ON CONFLICT (chain_id,wallet_address,asset_symbol) DO UPDATE SET
          token_address=EXCLUDED.token_address,
          decimals=EXCLUDED.decimals,
          balance_raw=EXCLUDED.balance_raw,
          block_number=EXCLUDED.block_number,
          block_hash=EXCLUDED.block_hash,
          observed_at=now()
      `;
    }
  });

  const result={};
  for (const item of balances) {
    const old=previousBySymbol.get(item.symbol);
    result[item.symbol]={
      onChainRaw:item.raw,
      databaseRaw:item.raw,
      previousDatabaseRaw:old?.balance_raw ?? null,
      previousBlockNumber:old?.block_number ?? null,
      decimals:item.decimals,
      tokenAddress:item.tokenAddress,
      onChainSymbol:item.onChainSymbol ?? item.symbol,
      identityVerified:item.identityVerified,
      registryVerificationStatus:item.registryVerificationStatus ?? item.verificationStatus ?? "native-chain-asset",
      matched:true
    };
  }
  return {
    network:"bnb-smart-chain-mainnet",
    chainId:56,
    address:wallet,
    blockNumber,
    blockHash:block.hash.toLowerCase(),
    observedAt:new Date().toISOString(),
    balances:result,
    source:"bnb-mainnet-rpc-and-postgresql-snapshot",
    note:"Database balances are the latest observed on-chain snapshots. They are not mintable ledger credits or a substitute for token contract balances."
  };
}
