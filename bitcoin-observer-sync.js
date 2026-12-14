import postgres from "postgres";
import { reconcileBitcoinMainnetDepositsOnce } from "./bitcoin-deposit-settlement.js";
import { inspectBitcoinMainnetAddress } from "./bitcoin-mainnet-address.js";

const DATABASE_URL = Bun.env.DATABASE_URL || "";
const OBSERVER_URL = (Bun.env.MAINNET_OBSERVER_URL || "").replace(/\/$/, "");
const OBSERVER_TOKEN = Bun.env.MAINNET_OBSERVER_TOKEN || "";
let sql;
let started = false;

function db() {
  if (!DATABASE_URL) throw new Error("DATABASE_URL is not configured");
  if (!sql) sql = postgres(DATABASE_URL, { max: 2, idle_timeout: 20, connect_timeout: 10 });
  return sql;
}

export function validateEvent(ev) {
  if (!ev || typeof ev !== "object") return false;
  if (!/^[0-9a-f]{64}$/.test(ev.txid || "")) return false;
  if (!Number.isSafeInteger(ev.vout) || ev.vout < 0 || ev.vout > 0xffffffff) return false;
  if (!["confirming", "confirmed_observation", "reorged"].includes(ev.state)) return false;
  if (!Number.isSafeInteger(ev.confirmations) || ev.confirmations < 0) return false;
  if (typeof ev.proof_verified !== "boolean") return false;
  if (ev.block_hash && !/^[0-9a-f]{64}$/.test(ev.block_hash)) return false;
  if (ev.block_height !== undefined && (!Number.isSafeInteger(ev.block_height) || ev.block_height < 0)) return false;
  if (ev.amount_satoshis !== undefined && (!Number.isSafeInteger(ev.amount_satoshis) || ev.amount_satoshis <= 0)) return false;
  if (ev.script_pub_key !== undefined && !/^(?:[0-9a-f]{2})+$/.test(ev.script_pub_key)) return false;
  if (!ev.observed_at || !Number.isFinite(Date.parse(ev.observed_at))) return false;
  if (ev.state === "confirmed_observation" &&
      (ev.confirmations < 1 || !ev.proof_verified || !ev.block_hash || ev.block_height === undefined ||
       ev.amount_satoshis === undefined || !ev.script_pub_key)) return false;
  return true;
}

export async function mirrorEvent(client, ev) {
  const observedAt = new Date(ev.observed_at);
  await client`
    INSERT INTO bitcoin_mainnet_observations
      (txid, output_index, state, block_hash, block_height, confirmations,
       amount_satoshis, script_pub_key, proof_verified, source_observed_at, raw_event, mirrored_at)
    VALUES
      (${ev.txid}, ${ev.vout}, ${ev.state}, ${ev.block_hash || null},
       ${ev.block_height ?? null}, ${ev.confirmations}, ${ev.amount_satoshis ?? null},
       ${ev.script_pub_key || null}, ${ev.proof_verified}, ${observedAt},
       ${client.json(ev)}, now())
    ON CONFLICT (txid, output_index) DO UPDATE SET
      state = EXCLUDED.state,
      block_hash = EXCLUDED.block_hash,
      block_height = EXCLUDED.block_height,
      confirmations = EXCLUDED.confirmations,
      amount_satoshis = EXCLUDED.amount_satoshis,
      script_pub_key = EXCLUDED.script_pub_key,
      proof_verified = EXCLUDED.proof_verified,
      source_observed_at = EXCLUDED.source_observed_at,
      raw_event = EXCLUDED.raw_event,
      mirrored_at = now()
    WHERE EXCLUDED.source_observed_at >= bitcoin_mainnet_observations.source_observed_at
  `;
}

const RPC_URL=Bun.env.BITCOIN_RPC_URL||"";
const RPC_TOKEN=Bun.env.BITCOIN_RPC_TOKEN||"";
const RESERVE_ADDRESS=Bun.env.BITCOIN_MAINNET_RESERVE_ADDRESS||"";
const MAINNET_GENESIS="000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f";
async function bitcoinRpc(method,params=[]){
 if(!RPC_URL) throw new Error("BITCOIN_RPC_URL is not configured");
 const headers={"content-type":"application/json"}; if(RPC_TOKEN) headers["x-token"]=RPC_TOKEN;
 const res=await fetch(RPC_URL,{method:"POST",headers,body:JSON.stringify({jsonrpc:"1.0",id:"reserve-sync",method,params}),signal:AbortSignal.timeout(45000)});
 if(!res.ok) { const detail=(await res.text()).slice(0,500); throw new Error("Bitcoin RPC HTTP "+res.status+": "+detail); }
 const data=await res.json(); if(data.error) throw new Error("Bitcoin RPC "+data.error.code+": "+data.error.message); return data.result;
}
export function btcToSats(value) {
  if (typeof value !== "string" && typeof value !== "number") throw new TypeError("invalid BTC amount");
  if (typeof value === "number" && (!Number.isFinite(value) || value < 0 || value > 21000000)) {
    throw new TypeError("invalid BTC amount");
  }
  const decimal = typeof value === "number" ? value.toFixed(8) : value;
  if (!/^\d+(?:\.\d{1,8})?$/.test(decimal)) throw new TypeError("invalid BTC amount");
  const [whole, fraction = ""] = decimal.split(".");
  return (BigInt(whole) * 100000000n + BigInt(fraction.padEnd(8, "0"))).toString();
}
async function discoverAddressUtxos(address){
 const encoded=encodeURIComponent(address);
 const providers=[
  "https://mempool.space/api/address/"+encoded+"/utxo",
  "https://blockstream.info/api/address/"+encoded+"/utxo"
 ];
 const results=[];
 for(const url of providers){
  const res=await fetch(url,{headers:{accept:"application/json"},signal:AbortSignal.timeout(20000)});
  if(!res.ok)throw new Error("Independent UTXO index unavailable (HTTP "+res.status+")");
  const rows=await res.json();
  if(!Array.isArray(rows)||rows.length>10000)throw new Error("Independent UTXO index response invalid or oversized");
  results.push(rows.map(x=>({
   key:String(x.txid||"").toLowerCase()+":"+String(x.vout)+":"+String(x.value)+":"+
    String(x.status?.block_height)+":"+String(x.status?.block_hash||"").toLowerCase(),
   txid:String(x.txid||"").toLowerCase(),vout:Number(x.vout),value:String(x.value),
   status:x.status
  })).sort((a,b)=>a.key.localeCompare(b.key)));
 }
 const left=results[0].map(x=>x.key),right=results[1].map(x=>x.key);
 if(left.length!==right.length||left.some((x,i)=>x!==right[i])){
  throw new Error("Independent Bitcoin Mainnet UTXO indexes disagree; reserve total withheld");
 }
 return results[0];
}
async function syncReserveUtxosOnce(){
 if(!RESERVE_ADDRESS)throw new Error("BITCOIN_MAINNET_RESERVE_ADDRESS is not configured");
 const address=inspectBitcoinMainnetAddress(RESERVE_ADDRESS),client=db();
 const [info,genesis]=await Promise.all([bitcoinRpc("getblockchaininfo"),bitcoinRpc("getblockhash",[0])]);
 if(info.chain!=="main"||genesis!==MAINNET_GENESIS||info.initialblockdownload)throw new Error("Bitcoin Mainnet identity/IBD gate failed");
 const [run]=await client`INSERT INTO bitcoin_mainnet_reserve_sync_runs(status,node_chain,node_height,reserve_address_count) VALUES('running',${info.chain},${info.blocks},1) RETURNING id`;
 try{
  await client`INSERT INTO bitcoin_mainnet_reserve_addresses(address,address_type,script_pub_key,status) VALUES(${address.address},${address.addressType},${address.scriptPubKey},'active') ON CONFLICT(address) DO UPDATE SET address_type=EXCLUDED.address_type,script_pub_key=EXCLUDED.script_pub_key,status='active',updated_at=now()`;
  const discovered=await discoverAddressUtxos(address.address);
  if(discovered.length>250)throw new Error("Reserve address has more than 250 UTXOs; refusing partial accounting until batched verification is enabled");
  const found=[];
  for(const u of discovered){
   if(!/^[0-9a-f]{64}$/i.test(u.txid||"")||!Number.isInteger(u.vout)||u.vout<0||
      u.status?.confirmed!==true||!Number.isInteger(u.status?.block_height)||u.status.block_height<0||
      !/^[0-9a-f]{64}$/i.test(u.status?.block_hash||""))continue;
   const out=await bitcoinRpc("gettxout",[u.txid,u.vout,true]);
   if(!out||!out.scriptPubKey?.hex||out.scriptPubKey.hex.toLowerCase()!==address.scriptPubKey.toLowerCase())continue;
   const blockHash=await bitcoinRpc("getblockhash",[u.status.block_height]);
   if(blockHash.toLowerCase()!==u.status.block_hash.toLowerCase())continue;
   const proof=await bitcoinRpc("gettxoutproof",[[u.txid],blockHash]);
   const ids=await bitcoinRpc("verifytxoutproof",[proof]);
   if(!Array.isArray(ids)||!ids.some(x=>x.toLowerCase()===u.txid.toLowerCase()))continue;
   const conf=Number(out.confirmations||0);if(conf<1)continue;
   const amount=btcToSats(out.value);
   if(BigInt(amount)!==BigInt(u.value))continue;
   found.push({txid:u.txid.toLowerCase(),vout:u.vout,amount,script:out.scriptPubKey.hex.toLowerCase(),blockHash:blockHash.toLowerCase(),height:u.status.block_height,conf});
  }
  await client.begin(async tx=>{
   for(const u of found)await tx`INSERT INTO bitcoin_mainnet_reserve_utxos(txid,output_index,reserve_address_id,amount_satoshis,script_pub_key,block_hash,block_height,confirmations,status,proof_verified,spent_by_txid,last_verified_at)
    SELECT ${u.txid},${u.vout},id,${u.amount},${u.script},${u.blockHash},${u.height},${u.conf},CASE WHEN ${u.conf}>=6 THEN 'confirmed_unspent' ELSE 'confirming' END,true,NULL,now()
    FROM bitcoin_mainnet_reserve_addresses WHERE address=${address.address}
    ON CONFLICT(txid,output_index) DO UPDATE SET reserve_address_id=EXCLUDED.reserve_address_id,amount_satoshis=EXCLUDED.amount_satoshis,script_pub_key=EXCLUDED.script_pub_key,block_hash=EXCLUDED.block_hash,block_height=EXCLUDED.block_height,confirmations=EXCLUDED.confirmations,status=EXCLUDED.status,proof_verified=true,spent_by_txid=NULL,last_verified_at=now()`;
   await tx`UPDATE bitcoin_mainnet_reserve_utxos SET status='quarantined',proof_verified=false,last_verified_at=now() WHERE reserve_address_id=(SELECT id FROM bitcoin_mainnet_reserve_addresses WHERE address=${address.address}) AND status IN('confirmed_unspent','confirming') AND NOT (txid,output_index) IN(SELECT * FROM unnest(${found.map(x=>x.txid)}::text[],${found.map(x=>x.vout)}::bigint[]))`;
  });
  const total=found.reduce((n,u)=>n+BigInt(u.amount),0n).toString();
  await client`UPDATE bitcoin_mainnet_reserve_sync_runs SET finished_at=now(),status='succeeded',utxo_count=${found.length},verified_satoshis=${total} WHERE id=${run.id}`;
  return {height:info.blocks,utxoCount:found.length,verifiedSatoshis:total};
 }catch(e){await client`UPDATE bitcoin_mainnet_reserve_sync_runs SET finished_at=now(),status='failed',error_code='RESERVE_SCAN_FAILED',error_message=${String(e?.message||e).slice(0,1000)} WHERE id=${run.id}`;throw e;}
}


async function scanCustomerDepositAddressesOnce(){
 if(!OBSERVER_URL||!OBSERVER_TOKEN)throw new Error("MAINNET_OBSERVER_URL or MAINNET_OBSERVER_TOKEN is not configured");
 const client=db();
 const addresses=await client`
  SELECT address,script_pub_key FROM user_deposit_addresses
   WHERE network_id='bitcoin-mainnet' AND asset_id='bitcoin-mainnet' AND status='active'
     AND script_pub_key IS NOT NULL
  UNION
  SELECT address,script_pub_key FROM platform_deposit_addresses
   WHERE network_id='bitcoin-mainnet' AND asset_id='bitcoin-mainnet' AND status='active'
  ORDER BY address LIMIT 100
 `;
 const events=[];
 for(const item of addresses){
  const inspected=inspectBitcoinMainnetAddress(item.address);
  if(inspected.scriptPubKey.toLowerCase()!==item.script_pub_key.toLowerCase())continue;
  const outputs=await discoverAddressUtxos(item.address);
  for(const u of outputs){
   if(!/^[0-9a-f]{64}$/.test(u.txid)||!Number.isInteger(u.vout)||u.vout<0)continue;
   const out=await bitcoinRpc("gettxout",[u.txid,u.vout,true]);
   if(!out||!out.scriptPubKey?.hex||out.scriptPubKey.hex.toLowerCase()!==inspected.scriptPubKey.toLowerCase())continue;
   const amount=btcToSats(out.value);
   if(BigInt(amount)!==BigInt(u.value))continue;
   const confirmations=Number(out.confirmations||0);
   let event={
    txid:u.txid,vout:u.vout,state:"confirming",confirmations,
    proof_verified:false,amount_satoshis:Number(amount),
    script_pub_key:out.scriptPubKey.hex.toLowerCase(),
    observed_at:new Date().toISOString()
   };
   if(confirmations>0){
    const height=u.status?.block_height;
    const indexHash=u.status?.block_hash;
    if(!Number.isInteger(height)||!/^[0-9a-f]{64}$/i.test(indexHash||""))continue;
    const blockHash=await bitcoinRpc("getblockhash",[height]);
    if(blockHash.toLowerCase()!==indexHash.toLowerCase())continue;
    const proof=await bitcoinRpc("gettxoutproof",[[u.txid],blockHash]);
    const ids=await bitcoinRpc("verifytxoutproof",[proof]);
    if(!Array.isArray(ids)||!ids.some(x=>x.toLowerCase()===u.txid))continue;
    event={...event,state:"confirmed_observation",proof_verified:true,
      block_hash:blockHash.toLowerCase(),block_height:height};
   }
   events.push(event);
   if(events.length>=500)break;
  }
  if(events.length>=500)break;
 }
 if(events.length===0)return {addresses:addresses.length,events:0,mirrored:0};
 const response=await fetch(OBSERVER_URL+"/internal/observer/bitcoin/events",{
  method:"POST",
  headers:{authorization:"Bearer "+OBSERVER_TOKEN,"content-type":"application/json",accept:"application/json"},
  body:JSON.stringify({network:"bitcoin-mainnet",events}),
  signal:AbortSignal.timeout(30000)
 });
 if(!response.ok)throw new Error("Bitcoin Mainnet observation receiver HTTP "+response.status+": "+(await response.text()).slice(0,300));
 const result=await response.json();
 if(result.network!=="bitcoin-mainnet"||result.mirrored!==events.length)throw new Error("Bitcoin Mainnet observation receiver acknowledgement mismatch");
 return {addresses:addresses.length,events:events.length,mirrored:result.mirrored};
}

export async function syncBitcoinMainnetObservationsOnce(){
 const reserve=await syncReserveUtxosOnce();
 let observations=null,settlement=null,observerWarning=null;
 try{observations=await scanCustomerDepositAddressesOnce();}catch(e){observerWarning=String(e?.message||e);}
 try{settlement=await reconcileBitcoinMainnetDepositsOnce();}catch(e){observerWarning=[observerWarning,String(e?.message||e)].filter(Boolean).join("; ");}
 return {reserve,observations,settlement,observerWarning};
}
export function startBitcoinMainnetObservationSync() {
  if (started) return;
  started = true;
  if (!RPC_URL || !RESERVE_ADDRESS) {
    console.warn("Bitcoin Mainnet reserve scanner disabled: RPC URL or reserve address is not configured");
    return;
  }
  (async () => {
    let delay = 15000;
    for (;;) {
      try {
        const result = await syncBitcoinMainnetObservationsOnce();
        console.log("Bitcoin Mainnet reserve UTXO scan:", result);
        delay = 60000;
      } catch (error) {
        console.warn("Bitcoin Mainnet observer sync deferred:", error?.message || String(error));
        delay = Math.min(Math.max(delay * 2, 30000), 300000);
      }
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  })();
}
