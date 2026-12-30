import { describe, expect, it } from "bun:test";
import {
  createBitcoinMainnetBroadcastQueueProcessor,
  resolveBitcoinMainnetBroadcastRpcConfig
} from "./bitcoin-mainnet-withdrawal-broadcast-runner.js";

const job={job_id:"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",withdrawal_id:"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",attempts:1};
const txid="ab".repeat(32);

function harness({broadcastResult={txid,broadcast:true},broadcastError=false,hasJob=true}={}) {
  const calls=[];
  const sql=async (parts,...values)=>{
    const query=parts.join(" ");
    calls.push({query,values});
    if(query.includes("claim_bitcoin_mainnet_withdrawal_broadcast_job")) return hasJob?[job]:[];
    if(query.includes("UPDATE bitcoin_mainnet_withdrawal_broadcast_jobs")) return [{id:job.job_id}];
    return [];
  };
  sql.begin=async fn=>fn(sql);
  const broadcast=async id=>{
    calls.push({broadcastId:id});
    if(broadcastError) throw new Error("private RPC details must not leak");
    return broadcastResult;
  };
  return {process:createBitcoinMainnetBroadcastQueueProcessor({sql,broadcast,workerId:"btc-broadcast-test"}),calls};
}

describe("Bitcoin Mainnet broadcast queue processor",()=>{
  it("broadcasts only claimed signed jobs and marks the queue succeeded",async()=>{
    const h=harness();
    expect(await h.process()).toBe(true);
    expect(h.calls.some(x=>x.query?.includes("status='succeeded'"))).toBe(true);
    expect(h.calls.find(x=>x.broadcastId)?.broadcastId).toBe(job.withdrawal_id);
  });
  it("retries failures without exposing RPC error details",async()=>{
    const h=harness({broadcastError:true});
    expect(await h.process()).toBe(true);
    const update=h.calls.find(x=>x.query?.includes("UPDATE bitcoin_mainnet_withdrawal_broadcast_jobs"));
    expect(update.query).toContain("status=");
    expect(update.query).toContain("'bitcoin_mainnet_broadcast_or_recovery_failed'");
    expect(update.query).not.toContain("private RPC details");
  });
  it("does not invoke broadcast when no signed job is available",async()=>{
    const h=harness({hasJob:false});
    expect(await h.process()).toBe(false);
    expect(h.calls.some(x=>x.broadcastId)).toBe(false);
  });
  it("rejects an unacknowledged or malformed TXID result",async()=>{
    const h=harness({broadcastResult:{txid:"bad",broadcast:false}});
    expect(await h.process()).toBe(true);
    const update=h.calls.find(x=>x.query?.includes("UPDATE bitcoin_mainnet_withdrawal_broadcast_jobs"));
    expect(update.query).toContain("'bitcoin_mainnet_broadcast_or_recovery_failed'");
  });
});


describe("Bitcoin Mainnet broadcaster RPC configuration",()=>{
  it("reuses the official external RPC URL when no dedicated URL is configured",()=>{
    expect(resolveBitcoinMainnetBroadcastRpcConfig({
      BITCOIN_RPC_URL:"https://bitcoin-mainnet.core.chainstack.com/example-key",
      BITCOIN_RPC_TOKEN:"do-not-assume-auth-mode"
    })).toEqual({
      url:"https://bitcoin-mainnet.core.chainstack.com/example-key",
      username:"",
      password:""
    });
  });
  it("prefers dedicated withdrawal RPC configuration and keeps credentials explicit",()=>{
    expect(resolveBitcoinMainnetBroadcastRpcConfig({
      BITCOIN_MAINNET_RPC_URL:"https://rpc.example.com",
      BITCOIN_RPC_URL:"https://fallback.example.com",
      BITCOIN_MAINNET_RPC_USERNAME:"rpc-user",
      BITCOIN_MAINNET_RPC_PASSWORD:"rpc-pass"
    })).toEqual({
      url:"https://rpc.example.com",
      username:"rpc-user",
      password:"rpc-pass"
    });
  });
});
