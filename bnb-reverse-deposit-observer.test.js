import { describe, expect, test } from "bun:test";
import { verifyBnbReverseDepositEvidence, bnbReverseDepositTransitionSteps, createBnbMainnetRpc, resolveBnbFallbackRpcUrl } from "./bnb-reverse-deposit-observer.js";

const txHash="0x"+"a".repeat(64);
const blockHash="0x"+"b".repeat(64);
const custody="0x"+"c".repeat(40);
const sender="0x"+"d".repeat(40);
const token="0x"+"e".repeat(40);
const transferTopic="0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const topicAddress=value=>"0x"+value.slice(2).padStart(64,"0");
const base={
  order:{source_chain_id:56,source_asset_symbol:"USDT",source_token_address:token,source_decimals:18,
    source_custody_address:custody,source_sender_address:sender,source_tx_hash:txHash,
    source_event_index:null,source_amount_base_units:"1000000000000000000",min_source_amount_base_units:"990000000000000000",
    source_required_confirmations:15},
  asset:{chain_id:56,symbol:"USDT",token_address:token,decimals:18,verification_status:"verified"},
  receipt:{transactionHash:txHash,status:"0x1",blockNumber:"0x64",blockHash,logs:[{
    address:token,topics:[transferTopic,topicAddress(sender),topicAddress(custody)],data:"0x"+BigInt("1000000000000000000").toString(16).padStart(64,"0"),logIndex:"0x2"
  }]},
  transaction:{hash:txHash,chainId:"0x38",blockNumber:"0x64",blockHash,from:sender,to:token,value:"0x0"},
  canonicalBlock:{number:"0x64",hash:blockHash},
  headBlock:"0x72"
};

describe("BNB reverse deposit evidence verification",()=>{
  test("verifies exact ERC-20 transfer and computes finality",()=>{
    const result=verifyBnbReverseDepositEvidence(base);
    expect(result.eventIndex).toBe(2);
    expect(result.sender).toBe(sender);
    expect(result.amountBaseUnits).toBe("1000000000000000000");
    expect(result.confirmations).toBe(15);
    expect(result.final).toBe(true);
  });
  test("rejects wrong chain identity",()=>{
    expect(()=>verifyBnbReverseDepositEvidence({...base,order:{...base.order,source_chain_id:97}})).toThrow();
  });
  test("rejects a transaction from a different EVM chain",()=>{
    expect(()=>verifyBnbReverseDepositEvidence({...base,transaction:{...base.transaction,chainId:"0x61"}})).toThrow();
  });
  test("rejects transaction block identity that differs from its receipt",()=>{
    expect(()=>verifyBnbReverseDepositEvidence({...base,transaction:{...base.transaction,blockHash:"0x"+"f".repeat(64)}})).toThrow();
  });
  test("rejects noncanonical block hash",()=>{
    expect(()=>verifyBnbReverseDepositEvidence({...base,canonicalBlock:{...base.canonicalBlock,hash:"0x"+"f".repeat(64)}})).toThrow();
  });
  test("rejects an unsuccessful receipt",()=>{
    expect(()=>verifyBnbReverseDepositEvidence({...base,receipt:{...base.receipt,status:"0x0"}})).toThrow();
  });
  test("rejects a malformed ERC-20 amount data word",()=>{
    const receipt={...base.receipt,logs:[{...base.receipt.logs[0],data:"0x01"}]};
    expect(()=>verifyBnbReverseDepositEvidence({...base,receipt})).toThrow();
  });
  test("rejects a malformed non-canonical ERC-20 sender topic",()=>{
    const receipt={...base.receipt,logs:[{...base.receipt.logs[0],topics:[transferTopic,"0x"+"1".repeat(64),topicAddress(custody)]}]};
    expect(()=>verifyBnbReverseDepositEvidence({...base,receipt})).toThrow();
  });
  test("rejects transfer to a different custody address",()=>{
    const receipt={...base.receipt,logs:[{...base.receipt.logs[0],topics:[transferTopic,topicAddress(sender),topicAddress("0x"+"f".repeat(40))]}]};
    expect(()=>verifyBnbReverseDepositEvidence({...base,receipt})).toThrow();
  });
  test("rejects unverified asset registry entries",()=>{
    expect(()=>verifyBnbReverseDepositEvidence({...base,asset:{...base.asset,verification_status:"pending"}})).toThrow();
  });
  test("supports native BNB exact transfer evidence",()=>{
    const native={...base,order:{...base.order,source_asset_symbol:"BNB",source_token_address:"0x0000000000000000000000000000000000000000",source_decimals:18},
      asset:{chain_id:56,symbol:"BNB",token_address:"0x0000000000000000000000000000000000000000",decimals:18,verification_status:"verified"},
      transaction:{hash:txHash,chainId:"0x38",blockNumber:"0x64",blockHash,from:sender,to:custody,value:"0xde0b6b3a7640000"},receipt:{...base.receipt,logs:[]}};
    expect(verifyBnbReverseDepositEvidence(native).amountBaseUnits).toBe("1000000000000000000");
  });
});


describe("BNB reverse deposit adversarial evidence cases",()=>{
  test("rejects a receipt or transaction hash that differs from the submitted order hash",()=>{
    expect(()=>verifyBnbReverseDepositEvidence({...base,transaction:{...base.transaction,hash:"0x"+"f".repeat(64)}})).toThrow();
    expect(()=>verifyBnbReverseDepositEvidence({...base,receipt:{...base.receipt,transactionHash:"0x"+"f".repeat(64)}})).toThrow();
  });
  test("records the ERC-20 Transfer sender rather than a relayer transaction.from",()=>{
    const relayer="0x"+"9".repeat(40);
    const result=verifyBnbReverseDepositEvidence({...base,transaction:{...base.transaction,from:relayer}});
    expect(result.sender).toBe(sender);
  });
  test("rejects a transaction sent to a token contract other than the registered asset",()=>{
    expect(()=>verifyBnbReverseDepositEvidence({...base,transaction:{...base.transaction,to:"0x"+"1".repeat(40)}})).toThrow();
  });
  test("rejects an ERC-20 transfer from a different wallet than the verified sender",()=>{
    const receipt={...base.receipt,logs:[{...base.receipt.logs[0],topics:[transferTopic,topicAddress("0x"+"9".repeat(40)),topicAddress(custody)]}]};
    expect(()=>verifyBnbReverseDepositEvidence({...base,receipt})).toThrow();
  });
  test("rejects duplicate matching ERC-20 transfer logs instead of choosing one",()=>{
    const receipt={...base.receipt,logs:[...base.receipt.logs,{...base.receipt.logs[0],logIndex:"0x3"}]};
    expect(()=>verifyBnbReverseDepositEvidence({...base,receipt})).toThrow();
  });
  test("rejects an observed transfer larger than the quote-bound source amount",()=>{
    const receipt={...base.receipt,logs:[{...base.receipt.logs[0],data:"0x"+(BigInt(base.order.source_amount_base_units)+1n).toString(16).padStart(64,"0")}]};
    expect(()=>verifyBnbReverseDepositEvidence({...base,receipt})).toThrow();
  });
  test("does not mark evidence final below the required confirmation depth",()=>{
    const result=verifyBnbReverseDepositEvidence({...base,headBlock:"0x6d"});
    expect(result.confirmations).toBe(10);
    expect(result.final).toBe(false);
  });
});

describe("BNB reverse deposit reorg transition planning",()=>{
  test("records reorg before a confirmed order falls back to detected",()=>{
    expect(bnbReverseDepositTransitionSteps("source_confirmed","source_detected")).toEqual(["reorged","source_detected"]);
  });
  test("records reorg before accepting a replacement canonical block",()=>{
    expect(bnbReverseDepositTransitionSteps("source_detected","source_confirmed",true)).toEqual(["reorged","source_confirmed"]);
  });
  test("does not add duplicate reorg state when already reorged",()=>{
    expect(bnbReverseDepositTransitionSteps("reorged","source_detected",true)).toEqual(["source_detected"]);
  });
  test("preserves final status when confirmations remain final",()=>{
    expect(bnbReverseDepositTransitionSteps("source_confirmed","source_confirmed")).toEqual(["source_confirmed"]);
  });
  test("ignores terminal and invalid states",()=>{
    expect(bnbReverseDepositTransitionSteps("approved","source_detected")).toEqual([]);
  });
});


describe("BNB Mainnet RPC failover", () => {
  test("uses the fallback after the primary returns HTTP 403 and verifies chain 56", async () => {
    const calls = [];
    const rpc = createBnbMainnetRpc({
      rpcUrl: "https://primary.example/rpc",
      fallbackRpcUrl: "https://fallback.example/rpc",
      fetchImpl: async (url, init) => {
        calls.push(url);
        if (url.includes("primary")) return new Response("forbidden", { status: 403 });
        const body = JSON.parse(init.body);
        const result = body.method === "eth_chainId" ? "0x38" : "0x123";
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200 });
      }
    });
    expect(await rpc("eth_blockNumber", [])).toBe("0x123");
    expect(calls).toEqual(["https://primary.example/rpc", "https://fallback.example/rpc", "https://fallback.example/rpc"]);
  });

  test("rejects a fallback endpoint on the wrong chain", async () => {
    const rpc = createBnbMainnetRpc({
      rpcUrl: "https://primary.example/rpc",
      fallbackRpcUrl: "https://wrong-chain.example/rpc",
      fetchImpl: async (url, init) => {
        const body = JSON.parse(init.body);
        if (url.includes("primary")) return new Response("unavailable", { status: 503 });
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: "0x61" }), { status: 200 });
      }
    });
    await expect(rpc("eth_blockNumber", [])).rejects.toThrow("all configured BNB Mainnet RPC endpoints failed");
  });

  test("fails closed when both endpoints are unavailable", async () => {
    const rpc = createBnbMainnetRpc({
      rpcUrl: "https://primary.example/rpc",
      fallbackRpcUrl: "https://fallback.example/rpc",
      fetchImpl: async () => new Response("unavailable", { status: 503 })
    });
    await expect(rpc("eth_blockNumber", [])).rejects.toThrow("all configured BNB Mainnet RPC endpoints failed");
  });

  test("rejects non-HTTPS fallback URLs", () => {
    expect(() => createBnbMainnetRpc({
      rpcUrl: "https://primary.example/rpc",
      fallbackRpcUrl: "http://fallback.example/rpc",
      fetchImpl: fetch
    })).toThrow("must use HTTPS");
  });
});


describe("BNB fallback RPC variable compatibility", () => {
  test("prefers the explicit fallback variable", () => {
    expect(resolveBnbFallbackRpcUrl({ BNB_MAINNET_RPC_FALLBACK_URL: "https://fallback.example/rpc", BNB_MAINNET_LOGS_RPC_URL: "https://logs.example/rpc" })).toBe("https://fallback.example/rpc");
  });
  test("supports the deployed logs RPC variable as a fallback alias", () => {
    expect(resolveBnbFallbackRpcUrl({ BNB_MAINNET_LOGS_RPC_URL: "https://logs.example/rpc" })).toBe("https://logs.example/rpc");
  });
  test("returns empty when no fallback is configured", () => {
    expect(resolveBnbFallbackRpcUrl({})).toBe("");
  });
});
