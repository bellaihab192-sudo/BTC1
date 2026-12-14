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

function validateEvent(ev) {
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
      (!ev.proof_verified || !ev.block_hash || ev.block_height === undefined ||
       ev.amount_satoshis === undefined || !ev.script_pub_key)) return false;
  return true;
}

async function mirrorEvent(client, ev) {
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
 if(!res.ok) throw new Error("Bitcoin RPC HTTP "+res.status);
 const data=await res.json(); if(data.error) throw new Error("Bitcoin RPC "+data.error.code+": "+data.error.message); return data.result;
}
function btcToSats(v){const s=String(v);if(!/^\\d+(?:\\.\\d{1,8})?$/.test(s))throw new Error("invalid BTC amount");const [a,b=""]=s.split(".");return (BigInt(a)*100000000n+BigInt((b+"00000000").slice(0,8))).toString();}
async function syncReserveUtxosOnce(){
 if(!RESERVE_ADDRESS)throw new Error("BITCOIN_MAINNET_RESERVE_ADDRESS is not configured");
 const address=inspectBitcoinMainnetAddress(RESERVE_ADDRESS),client=db();
 const [info,genesis]=await Promise.all([bitcoinRpc("getblockchaininfo"),bitcoinRpc("getblockhash",[0])]);
 if(info.chain!=="main"||genesis!==MAINNET_GENESIS||info.initialblockdownload)throw new Error("Bitcoin Mainnet identity/IBD gate failed");
 const [run]=await client`INSERT INTO bitcoin_mainnet_reserve_sync_runs(status,node_chain,node_height,reserve_address_count) VALUES('running',${info.chain},${info.blocks},1) RETURNING id`;
 try{
  await client`INSERT INTO bitcoin_mainnet_reserve_addresses(address,address_type,script_pub_key,status) VALUES(${address.address},${address.addressType},${address.scriptPubKey},'active') ON CONFLICT(address) DO UPDATE SET address_type=EXCLUDED.address_type,script_pub_key=EXCLUDED.script_pub_key,status='active',updated_at=now()`;
  const scan=await bitcoinRpc("scantxoutset",["start",["addr("+address.address+")"]]);
  if(!scan?.success||!Array.isArray(scan.unspents))throw new Error("UTXO scan incomplete");
  const found=[];
  for(const u of scan.unspents){
   if(!/^[0-9a-f]{64}$/i.test(u.txid||"")||!Number.isInteger(u.vout)||u.vout<0||!Number.isInteger(u.height)||u.height<0||! /^(?:[0-9a-f]{2})+$/i.test(u.scriptPubKey||""))continue;
   const out=await bitcoinRpc("gettxout",[u.txid,u.vout,true]);if(!out||out.scriptPubKey?.hex?.toLowerCase()!==u.scriptPubKey.toLowerCase())continue;
   const blockHash=await bitcoinRpc("getblockhash",[u.height]);const proof=await bitcoinRpc("gettxoutproof",[[u.txid],blockHash]);const ids=await bitcoinRpc("verifytxoutproof",[proof]);
   if(!Array.isArray(ids)||!ids.some(x=>x.toLowerCase()===u.txid.toLowerCase()))continue;
   const conf=Number(out.confirmations||0);if(conf<1)continue;
   found.push({txid:u.txid.toLowerCase(),vout:u.vout,amount:btcToSats(out.value),script:u.scriptPubKey.toLowerCase(),blockHash:blockHash.toLowerCase(),height:u.height,conf});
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

export async function syncBitcoinMainnetObservationsOnce(){
 const reserve=await syncReserveUtxosOnce();
 let settlement=null,observerWarning=null;
 try{settlement=await reconcileBitcoinMainnetDepositsOnce();}catch(e){observerWarning=String(e?.message||e);}
 return {reserve,settlement,observerWarning};
}
export function startBitcoinMainnetObservationSync() {
  if (started) return;
  started = true;
  if (!OBSERVER_URL || !OBSERVER_TOKEN) {
    console.warn("Bitcoin Mainnet observation mirror disabled: observer URL/token are not configured");
    return;
  }
  (async () => {
    let delay = 15000;
    for (;;) {
      try {
        const result = await syncBitcoinMainnetObservationsOnce();
        if (result.received > 0) {
          console.log("Bitcoin Mainnet observer events mirrored to PostgreSQL:", result);
        }
        delay = 60000;
      } catch (error) {
        console.warn("Bitcoin Mainnet observer sync deferred:", error?.message || String(error));
        delay = Math.min(Math.max(delay * 2, 30000), 300000);
      }
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  })();
}
