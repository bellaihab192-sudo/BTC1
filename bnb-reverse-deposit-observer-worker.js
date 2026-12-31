import postgres from "postgres";

const RPC_URL = Bun.env.BNB_MAINNET_RPC_URL || "";
const DATABASE_URL = Bun.env.DATABASE_URL || "";
const CUSTODY = (Bun.env.BNB_REVERSE_DEPOSIT_CUSTODY_ADDRESS || "").toLowerCase();
const CONFIRMATIONS = Number(Bun.env.BNB_REVERSE_DEPOSIT_CONFIRMATIONS || "15");
const POLL_MS = Number(Bun.env.BNB_REVERSE_DEPOSIT_POLL_MS || "5000");
const START_BLOCK = Bun.env.BNB_REVERSE_DEPOSIT_START_BLOCK;
const ZERO = "0x0000000000000000000000000000000000000000";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

function validAddress(v) { return /^0x[0-9a-f]{40}$/.test(v) && v !== ZERO; }
function hexBig(v, name) { if(typeof v!=="string" || !/^0x[0-9a-f]+$/i.test(v)) throw new Error("Invalid RPC "+name); return BigInt(v); }
function topicAddress(address) { return "0x"+address.slice(2).padStart(64,"0"); }
async function main() {
  if (!DATABASE_URL || !RPC_URL || !validAddress(CUSTODY)) throw new Error("DATABASE_URL, BNB_MAINNET_RPC_URL and valid BNB_REVERSE_DEPOSIT_CUSTODY_ADDRESS are required");
  if (!RPC_URL.startsWith("https://")) throw new Error("BNB Mainnet RPC must use HTTPS");
  if (!Number.isInteger(CONFIRMATIONS) || CONFIRMATIONS < 1 || CONFIRMATIONS > 1000) throw new Error("Invalid confirmation threshold");
  const sql=postgres(DATABASE_URL,{max:3,idle_timeout:10,connect_timeout:15});
  let id=0;
  async function rpc(method,params) {
    const response=await fetch(RPC_URL,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:++id,method,params}),signal:AbortSignal.timeout(15000)});
    if(!response.ok) throw new Error("BNB RPC HTTP "+response.status);
    const data=await response.json();
    if(data.id!==id || data.error || !Object.hasOwn(data,"result")) throw new Error("BNB RPC "+method+" failed");
    return data.result;
  }
  async function blockAt(n) {
    const b=await rpc("eth_getBlockByNumber",["0x"+BigInt(n).toString(16),true]);
    if(!b?.hash || !b?.parentHash || BigInt(b.number)!==BigInt(n) ||
       !/^0x[0-9a-f]{64}$/i.test(b.hash) || !/^0x[0-9a-f]{64}$/i.test(b.parentHash))
      throw new Error("Invalid canonical BNB block "+n);
    return b;
  }
  try {
    if((await rpc("eth_chainId",[])).toLowerCase()!=="0x38") throw new Error("RPC chain ID mismatch; expected BNB Mainnet 56");
    const head=hexBig(await rpc("eth_blockNumber",[]),"head");
    const [stateRows]=await Promise.all([sql`SELECT next_block::text FROM bnb_reverse_observer_state WHERE chain_id=56`]);
    let next;
    if(!stateRows.length) {
      next=START_BLOCK!==undefined ? BigInt(START_BLOCK) : head;
      if(next<0n || next>head) throw new Error("BNB_REVERSE_DEPOSIT_START_BLOCK must be <= current head");
      await sql`INSERT INTO bnb_reverse_observer_state(chain_id,next_block) VALUES(56,${next.toString()}) ON CONFLICT(chain_id) DO NOTHING`;
    } else next=BigInt(stateRows[0].next_block);

    // Reconcile a bounded recent canonical window. If no common ancestor is found,
    // fail closed instead of silently trusting a stale cursor.
    if(next>0n) {
      const last=next-1n;
      const saved=await sql`SELECT block_number::text,block_hash FROM bnb_reverse_observer_blocks WHERE chain_id=56 AND block_number BETWEEN ${(last>256n?last-256n:0n).toString()} AND ${last.toString()} ORDER BY block_number DESC`;
      if(saved.length) {
        let ancestor=null;
        for(const row of saved) {
          const canonical=await blockAt(BigInt(row.block_number));
          if(canonical.hash.toLowerCase()===row.block_hash) { ancestor=BigInt(row.block_number); break; }
        }
        if(ancestor===null) throw new Error("No common ancestor in 256-block reconciliation window; manual recovery required");
        if(ancestor!==last) {
          const rewind=ancestor+1n;
          await sql.begin(async tx=>{
            await tx`UPDATE bnb_reverse_deposit_observations SET status='reorged',confirmations=0,updated_at=now() WHERE chain_id=56 AND block_number>=${rewind.toString()}`;
            await tx`DELETE FROM bnb_reverse_observer_blocks WHERE chain_id=56 AND block_number>=${rewind.toString()}`;
            await tx`UPDATE bnb_reverse_observer_state SET next_block=${rewind.toString()},updated_at=now() WHERE chain_id=56`;
          });
          next=rewind;
          console.warn("BNB reorg detected; observer rewound",rewind.toString());
        }
      } else {
        throw new Error("Observer cursor has no block-hash history; refusing unsafe continuation");
      }
    }

    const assets=await sql`SELECT symbol,lower(token_address) AS token_address,decimals FROM bnb_mainnet_assets WHERE chain_id=56 AND symbol IN ('BTC','BTCB','USDT','WBNB') AND verification_status='verified' AND token_address ~ '^0x[0-9a-fA-F]{40}    const custodyTopic=topicAddress(CUSTODY);
    // Process a bounded number of blocks per pass to keep RPC load predictable.
    let processed=0;
    while(next<=head && processed<20) {
      const b=await blockAt(next);
      if(next>0n) {
        const parent=await sql`SELECT block_hash FROM bnb_reverse_observer_blocks WHERE chain_id=56 AND block_number=${(next-1n).toString()}`;
        if(!parent.length || b.parentHash.toLowerCase()!==parent[0].block_hash)
          throw new Error("BNB parent hash mismatch at block "+next.toString()+"; refusing to advance cursor");
      }
      const blockHex="0x"+next.toString(16);
      // Native BNB transfers are observed from full block transactions.
      for(const tx of b.transactions||[]) {
        if(tx && typeof tx==="object" && typeof tx.to==="string" && tx.to.toLowerCase()===CUSTODY) {
          const receipt=await rpc("eth_getTransactionReceipt",[tx.hash]);
          if(!receipt || String(receipt.status).toLowerCase()!=="0x1" ||
             String(receipt.blockHash).toLowerCase()!==b.hash.toLowerCase() ||
             hexBig(receipt.blockNumber,"receipt block number")!==next ||
             String(receipt.transactionHash).toLowerCase()!==String(tx.hash).toLowerCase()) continue;
          const value=hexBig(tx.value||"0x0","transaction value");
          if(value>0n && /^0x[0-9a-f]{64}$/i.test(tx.hash||"") && validAddress(String(tx.from||"").toLowerCase())) await sql`
            INSERT INTO bnb_reverse_deposit_observations
            (chain_id,tx_hash,log_index,block_number,block_hash,from_address,custody_address,asset_symbol,token_address,amount_base_units)
            VALUES(56,${tx.hash.toLowerCase()},-1,${next.toString()},${b.hash.toLowerCase()},${tx.from.toLowerCase()},${CUSTODY},'BNB',NULL,${value.toString()})
            ON CONFLICT(chain_id,tx_hash,log_index) DO UPDATE SET block_hash=EXCLUDED.block_hash,block_number=EXCLUDED.block_number,status='observed_unassigned',updated_at=now()
          `;
        }
      }
      // ERC-20 Transfer logs to custody, restricted to the registered token allowlist.
      for(const asset of assets) {
        const logs=await rpc("eth_getLogs",[{fromBlock:blockHex,toBlock:blockHex,address:asset.token_address,topics:[TRANSFER_TOPIC,null,custodyTopic]}]);
        for(const log of logs||[]) {
          if(!/^0x[0-9a-f]{64}$/i.test(log.data||"") || !Array.isArray(log.topics) ||
             String(log.topics[0]).toLowerCase()!==TRANSFER_TOPIC ||
             String(log.address).toLowerCase()!==asset.token_address ||
             String(log.topics[2]).toLowerCase()!==custodyTopic ||
             !/^0x[0-9a-f]{64}$/i.test(log.transactionHash||"") ||
             String(log.blockHash).toLowerCase()!==b.hash.toLowerCase() ||
             hexBig(log.blockNumber,"log block number")!==next ||
             !/^0x[0-9a-f]{64}$/i.test(log.topics[1])) continue;
          const logIndexBig=hexBig(log.logIndex,"log index");
          if(logIndexBig>BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Unsafe ERC-20 log index");
          const receipt=await rpc("eth_getTransactionReceipt",[log.transactionHash]);
          if(!receipt || String(receipt.status).toLowerCase()!=="0x1" ||
             String(receipt.blockHash).toLowerCase()!==b.hash.toLowerCase() ||
             hexBig(receipt.blockNumber,"receipt block number")!==next ||
             String(receipt.transactionHash).toLowerCase()!==String(log.transactionHash).toLowerCase()) continue;
          const amount=BigInt(log.data);
          if(amount<=0n) continue;
          const from=("0x"+log.topics[1].slice(-40)).toLowerCase();
          await sql`
            INSERT INTO bnb_reverse_deposit_observations
            (chain_id,tx_hash,log_index,block_number,block_hash,from_address,custody_address,asset_symbol,token_address,amount_base_units)
            VALUES(56,${log.transactionHash.toLowerCase()},${Number(logIndexBig)},${next.toString()},${b.hash.toLowerCase()},${from},${CUSTODY},${asset.symbol},${asset.token_address},${amount.toString()})
            ON CONFLICT(chain_id,tx_hash,log_index) DO UPDATE SET block_hash=EXCLUDED.block_hash,block_number=EXCLUDED.block_number,status='observed_unassigned',updated_at=now()
          `;
        }
      }
      await sql.begin(async tx=>{
        await tx`INSERT INTO bnb_reverse_observer_blocks(chain_id,block_number,block_hash,parent_hash) VALUES(56,${next.toString()},${b.hash.toLowerCase()},${b.parentHash.toLowerCase()}) ON CONFLICT(chain_id,block_number) DO UPDATE SET block_hash=EXCLUDED.block_hash,parent_hash=EXCLUDED.parent_hash`;
        await tx`UPDATE bnb_reverse_observer_state SET next_block=${(next+1n).toString()},updated_at=now() WHERE chain_id=56`;
      });
      next++; processed++;
    }
    const confirmedBefore=head-BigInt(CONFIRMATIONS)+1n;
    if(confirmedBefore>=0n) await sql`
      UPDATE bnb_reverse_deposit_observations
      SET confirmations=GREATEST(0,(${head.toString()}::numeric-block_number+1)::integer),
          status=CASE WHEN block_number<=${confirmedBefore.toString()} THEN 'confirmed_unassigned' ELSE 'observed_unassigned' END,
          updated_at=now()
      WHERE chain_id=56 AND status<>'reorged' AND block_number<=${head.toString()}
    `;
    console.log(JSON.stringify({network:"bnb-smart-chain-mainnet",chainId:56,custody:CUSTODY,head:head.toString(),processed,nextBlock:next.toString(),confirmationsRequired:CONFIRMATIONS,mode:"observe-only; deposits remain unassigned; no ledger credit or payout"}));
  } finally { await sql.end({timeout:5}); }
}
async function loop(){for(;;){try{await main();}catch(e){console.error("BNB reverse deposit observer error:",e?.message||String(e));}await Bun.sleep(POLL_MS);}}
if(Bun.env.BNB_REVERSE_DEPOSIT_OBSERVER_ENABLED!=="true") throw new Error("BNB_REVERSE_DEPOSIT_OBSERVER_ENABLED=true required");
loop();
 ORDER BY symbol`;
    const byToken=new Map(assets.map(a=>[a.token_address,a]));
    const custodyTopic=topicAddress(CUSTODY);
    // Process a bounded number of blocks per pass to keep RPC load predictable.
    let processed=0;
    while(next<=head && processed<20) {
      const b=await blockAt(next);
      const blockHex="0x"+next.toString(16);
      // Native BNB transfers are observed from full block transactions.
      for(const tx of b.transactions||[]) {
        if(tx && typeof tx==="object" && typeof tx.to==="string" && tx.to.toLowerCase()===CUSTODY) {
          const receipt=await rpc("eth_getTransactionReceipt",[tx.hash]);
          if(!receipt || String(receipt.status).toLowerCase()!=="0x1") continue;
          const value=hexBig(tx.value||"0x0","transaction value");
          if(value>0n) await sql`
            INSERT INTO bnb_reverse_deposit_observations
            (chain_id,tx_hash,log_index,block_number,block_hash,from_address,custody_address,asset_symbol,token_address,amount_base_units)
            VALUES(56,${tx.hash.toLowerCase()},-1,${next.toString()},${b.hash.toLowerCase()},${tx.from.toLowerCase()},${CUSTODY},'BNB',NULL,${value.toString()})
            ON CONFLICT(chain_id,tx_hash,log_index) DO UPDATE SET block_hash=EXCLUDED.block_hash,block_number=EXCLUDED.block_number,status='observed_unassigned',updated_at=now()
          `;
        }
      }
      // ERC-20 Transfer logs to custody, restricted to the registered token allowlist.
      for(const asset of assets) {
        const logs=await rpc("eth_getLogs",[{fromBlock:blockHex,toBlock:blockHex,address:asset.token_address,topics:[TRANSFER_TOPIC,null,custodyTopic]}]);
        for(const log of logs||[]) {
          if(!/^0x[0-9a-f]{64}$/i.test(log.data||"") || !log.topics?.[1] || !log.transactionHash) continue;
          const amount=BigInt(log.data);
          if(amount<=0n) continue;
          const from=("0x"+log.topics[1].slice(-40)).toLowerCase();
          await sql`
            INSERT INTO bnb_reverse_deposit_observations
            (chain_id,tx_hash,log_index,block_number,block_hash,from_address,custody_address,asset_symbol,token_address,amount_base_units)
            VALUES(56,${log.transactionHash.toLowerCase()},${Number(hexBig(log.logIndex,"log index"))},${next.toString()},${b.hash.toLowerCase()},${from},${CUSTODY},${asset.symbol},${asset.token_address},${amount.toString()})
            ON CONFLICT(chain_id,tx_hash,log_index) DO UPDATE SET block_hash=EXCLUDED.block_hash,block_number=EXCLUDED.block_number,status='observed_unassigned',updated_at=now()
          `;
        }
      }
      await sql.begin(async tx=>{
        await tx`INSERT INTO bnb_reverse_observer_blocks(chain_id,block_number,block_hash,parent_hash) VALUES(56,${next.toString()},${b.hash.toLowerCase()},${b.parentHash.toLowerCase()}) ON CONFLICT(chain_id,block_number) DO UPDATE SET block_hash=EXCLUDED.block_hash,parent_hash=EXCLUDED.parent_hash`;
        await tx`UPDATE bnb_reverse_observer_state SET next_block=${(next+1n).toString()},updated_at=now() WHERE chain_id=56`;
      });
      next++; processed++;
    }
    const confirmedBefore=head-BigInt(CONFIRMATIONS)+1n;
    if(confirmedBefore>=0n) await sql`
      UPDATE bnb_reverse_deposit_observations
      SET confirmations=GREATEST(0,(${head.toString()}::numeric-block_number+1)::integer),
          status=CASE WHEN block_number<=${confirmedBefore.toString()} THEN 'confirmed_unassigned' ELSE 'observed_unassigned' END,
          updated_at=now()
      WHERE chain_id=56 AND status<>'reorged' AND block_number<=${head.toString()}
    `;
    console.log(JSON.stringify({network:"bnb-smart-chain-mainnet",chainId:56,custody:CUSTODY,head:head.toString(),processed,nextBlock:next.toString(),confirmationsRequired:CONFIRMATIONS,mode:"observe-only; deposits remain unassigned; no ledger credit or payout"}));
  } finally { await sql.end({timeout:5}); }
}
async function loop(){for(;;){try{await main();}catch(e){console.error("BNB reverse deposit observer error:",e?.message||String(e));}await Bun.sleep(POLL_MS);}}
if(Bun.env.BNB_REVERSE_DEPOSIT_OBSERVER_ENABLED!=="true") throw new Error("BNB_REVERSE_DEPOSIT_OBSERVER_ENABLED=true required");
loop();
