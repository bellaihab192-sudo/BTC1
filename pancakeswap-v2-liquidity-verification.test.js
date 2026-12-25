import { describe, expect, test } from "bun:test";
import { readPancakeV2LiquidityStatus } from "./pancakeswap-v2-liquidity-verification.js";

function word(value) { return BigInt(value).toString(16).padStart(64, "0"); }

function mockRpc(results) {
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const request = JSON.parse(init.body);
    calls.push(request);
    const data = request.params?.[0]?.data || "";
    const key = request.method + ":" + (data ? data.slice(0, 10) : "");
    const result = typeof results[key] === "function"
      ? results[key](request)
      : results[key];
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

describe("PancakeSwap V2 read-only liquidity verification", () => {
  test("rejects RPC endpoints outside BNB Mainnet", async () => {
    const fetchImpl = mockRpc({ "eth_chainId:": "0x61" });
    await expect(readPancakeV2LiquidityStatus({
      rpcUrl: "https://rpc.example", fetchImpl
    })).rejects.toThrow("BNB Mainnet");
  });

  test("uses the requested quote block for all pair and reserve reads", async () => {
    const pinned = "0x123455";
    const fetchImpl = mockRpc({
      "eth_chainId:": "0x38",
      "eth_blockNumber:": "0x123456",
      "eth_getBlockByNumber:": request => ({ number: request.params[0] }),
      "eth_getCode:": "0x60016000",
      "eth_call:0xe6a43905": "0x" + "0".repeat(64),
      "eth_call:0x313ce567": "0x" + word(18)
    });
    const status = await readPancakeV2LiquidityStatus({
      rpcUrl: "https://rpc.example", blockNumber: 1193045, fetchImpl
    });
    expect(status.blockNumber).toBe(1193045);
    const reads = fetchImpl.calls.filter(call =>
      call.method === "eth_getCode" || call.method === "eth_call"
    );
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every(call => call.params[1] === pinned)).toBe(true);
    expect(fetchImpl.calls.some(call => call.method === "eth_getBlockByNumber" && call.params[0] === pinned)).toBe(true);
  });

  test("reports no external liquidity when no PancakeSwap V2 pairs exist", async () => {
    const fetchImpl = mockRpc({
      "eth_chainId:": "0x38",
      "eth_blockNumber:": "0x123456",
      "eth_getCode:": "0x60016000",
      "eth_call:0xe6a43905": "0x" + "0".repeat(64),
      "eth_call:0x313ce567": "0x" + word(8)
    });
    const status = await readPancakeV2LiquidityStatus({
      rpcUrl: "https://rpc.example", fetchImpl
    });
    expect(status.chainId).toBe(56);
    expect(status.tokenContractCodePresent).toBe(true);
    expect(status.pairs).toHaveLength(5);
    expect(status.pairs.some(pair => pair.tokenSymbol === "BTC" && pair.quoteAsset === "BTCB")).toBe(true);
    expect(status.pairs.every(pair => pair.pairExists === false)).toBe(true);
    expect(status.externalPoolLiquidityVerified).toBe(false);
    expect(status.tradingEnabled).toBe(false);
    const codeChecks = fetchImpl.calls.filter(call => call.method === "eth_getCode");
    expect(codeChecks).toHaveLength(3);
    expect(codeChecks.every(call => call.params[1] === "0x123456")).toBe(true);
  });

  test("fails closed when the token contract is absent", async () => {
    const fetchImpl = async (_url, init) => {
      const request = JSON.parse(init.body);
      let result;
      if (request.method === "eth_chainId") result = "0x38";
      else if (request.method === "eth_blockNumber") result = "0x123456";
      else if (request.method === "eth_getCode") result = request.params[0].toLowerCase() === "0xca143ce32fe78f1f7019d7d551a6402fc5350c73" ? "0x6001" : "0x";
      else throw new Error("unexpected RPC call");
      return Response.json({jsonrpc:"2.0",id:request.id,result});
    };
    const status = await readPancakeV2LiquidityStatus({
      rpcUrl: "https://rpc.example", fetchImpl
    });
    expect(status.tokenContractCodePresent).toBe(false);
    expect(status.externalPoolLiquidityVerified).toBe(false);
    expect(status.tradingEnabled).toBe(false);
  });

  test("reports BTC and BTCB pools separately and never marks missing BTCB as verified", async () => {
    const fetchImpl = async (_url, init) => {
      const request = JSON.parse(init.body);
      let result;
      if (request.method === "eth_chainId") result = "0x38";
      else if (request.method === "eth_blockNumber") result = "0x123456";
      else if (request.method === "eth_getCode") {
        const address = request.params[0].toLowerCase();
        result = address === "0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c" ? "0x" : "0x6001";
      } else if (request.method === "eth_call" && request.params[0].data.startsWith("0xe6a43905")) {
        result = "0x" + "0".repeat(64);
      } else if (request.method === "eth_call" && request.params[0].data === "0x313ce567") {
        result = "0x" + word(8);
      } else throw new Error("unexpected RPC method " + request.method);
      return Response.json({jsonrpc:"2.0",id:request.id,result});
    };
    const status = await readPancakeV2LiquidityStatus({rpcUrl:"https://rpc.example",fetchImpl});
    expect(status.tokens.find(token => token.symbol === "BTC").contractCodePresent).toBe(true);
    expect(status.tokens.find(token => token.symbol === "BTCB").contractCodePresent).toBe(false);
    expect(status.pairs.filter(pair => pair.tokenSymbol === "BTCB").every(pair => !pair.liquidityVerified)).toBe(true);
    expect(status.pairs.find(pair => pair.tokenSymbol === "BTC" && pair.quoteAsset === "BTCB").liquidityVerified).toBe(false);
    expect(status.externalPoolLiquidityVerified).toBe(false);
    expect(status.tradingEnabled).toBe(false);
  });

  test("rejects a missing PancakeSwap factory at the pinned block", async () => {
    const fetchImpl = async (_url, init) => {
      const request = JSON.parse(init.body);
      let result;
      if (request.method === "eth_chainId") result = "0x38";
      else if (request.method === "eth_blockNumber") result = "0x123456";
      else if (request.method === "eth_getCode") result = request.params[0].toLowerCase() === "0xca143ce32fe78f1f7019d7d551a6402fc5350c73" ? "0x" : "0x6001";
      else throw new Error("unexpected RPC method");
      return Response.json({jsonrpc:"2.0",id:request.id,result});
    };
    await expect(readPancakeV2LiquidityStatus({rpcUrl:"https://rpc.example",fetchImpl}))
      .rejects.toThrow("factory has no contract code");
  });
});


const BTC_TOKEN = "0x5542ba9116f2888615be7be1f082d712896ef047";
const BTCB_TOKEN = "0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c";
const DIRECT_PAIR = "0x1111111111111111111111111111111111111111";
const ZERO_ADDRESS = "0x" + "0".repeat(40);
function addressWordTest(address) { return "0x" + address.slice(2).toLowerCase().padStart(64, "0"); }
function directPairRpc({ shortfall = false, oneSided = false } = {}) {
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const request = JSON.parse(init.body);
    calls.push(request);
    const data = request.params?.[0]?.data || "";
    let result;
    if (request.method === "eth_chainId") result = "0x38";
    else if (request.method === "eth_blockNumber") result = "0x123456";
    else if (request.method === "eth_getCode") result = "0x60016000";
    else if (request.method === "eth_call" && data.startsWith("0xe6a43905")) {
      const args = data.slice(10);
      const first = "0x" + args.slice(0, 64).slice(-40);
      const second = "0x" + args.slice(64, 128).slice(-40);
      result = [first.toLowerCase(), second.toLowerCase()].sort().join(":") ===
        [BTC_TOKEN.toLowerCase(), BTCB_TOKEN.toLowerCase()].sort().join(":")
        ? addressWordTest(DIRECT_PAIR) : "0x" + "0".repeat(64);
    } else if (request.method === "eth_call" && data === "0x313ce567") result = "0x" + word(18);
    else if (request.method === "eth_call" && data === "0x0dfe1681") result = addressWordTest(BTC_TOKEN);
    else if (request.method === "eth_call" && data === "0xd21220a7") result = addressWordTest(BTCB_TOKEN);
    else if (request.method === "eth_call" && data === "0x0902f1ac") result = "0x" + word(1000) + word(oneSided ? 0 : 2000) + word(123456);
    else if (request.method === "eth_call" && data.startsWith("0x70a08231")) {
      const account = "0x" + data.slice(-40);
      result = "0x" + word(account.toLowerCase() === DIRECT_PAIR.toLowerCase()
        ? (oneSided && request.params[0].to.toLowerCase() === BTCB_TOKEN.toLowerCase() ? 0 : shortfall && request.params[0].to.toLowerCase() === BTCB_TOKEN.toLowerCase() ? 1999 : 2000)
        : 1000);
    } else throw new Error("unexpected RPC call " + request.method + " " + data);
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

describe("PancakeSwap direct BTC/BTCB pair proof", () => {
  test("verifies the direct pair only when token order, reserves and balances agree at one pinned block", async () => {
    const fetchImpl = directPairRpc();
    const status = await readPancakeV2LiquidityStatus({ rpcUrl: "https://rpc.example", fetchImpl });
    const pair = status.pairs.find(item => item.tokenSymbol === "BTC" && item.quoteAsset === "BTCB");
    expect(pair.pair).toBe(DIRECT_PAIR);
    expect(pair.pairContractVerified).toBe(true);
    expect(pair.reservesPositive).toBe(true);
    expect(pair.balancesCoverReserves).toBe(true);
    expect(pair.liquidityVerified).toBe(true);
    expect(status.externalPoolLiquidityVerified).toBe(true);
    expect(fetchImpl.calls.filter(call => call.method === "eth_call" || call.method === "eth_getCode")
      .every(call => call.params[1] === "0x123456")).toBe(true);
  });

  test("does not verify the direct pair when an actual token balance is below its recorded reserve", async () => {
    const fetchImpl = directPairRpc({ shortfall: true });
    const status = await readPancakeV2LiquidityStatus({ rpcUrl: "https://rpc.example", fetchImpl });
    const pair = status.pairs.find(item => item.tokenSymbol === "BTC" && item.quoteAsset === "BTCB");
    expect(pair.reservesPositive).toBe(true);
    expect(pair.balancesCoverReserves).toBe(false);
    expect(pair.liquidityVerified).toBe(false);
    expect(status.externalPoolLiquidityVerified).toBe(false);
  });

  test("keeps a one-sided pair catalogued while marking it as waiting for the counter-asset", async () => {
    const fetchImpl = directPairRpc({ oneSided: true });
    const status = await readPancakeV2LiquidityStatus({ rpcUrl: "https://rpc.example", fetchImpl });
    const pair = status.pairs.find(item => item.tokenSymbol === "BTC" && item.quoteAsset === "BTCB");
    expect(pair.pairExists).toBe(true);
    expect(pair.pairContractVerified).toBe(true);
    expect(pair.tokenSideFunded).toBe(true);
    expect(pair.quoteSideFunded).toBe(false);
    expect(pair.pairFundingStatus).toBe("waiting_counter_asset");
    expect(pair.liquidityVerified).toBe(false);
    expect(pair.tradingEligible).toBe(false);
    expect(status.tradingEnabled).toBe(false);
  });

  test("retains both token balances and reports reserve mismatch without promoting it to liquidity", async () => {
    const fetchImpl = directPairRpc({ shortfall: true });
    const status = await readPancakeV2LiquidityStatus({ rpcUrl: "https://rpc.example", fetchImpl });
    const pair = status.pairs.find(item => item.tokenSymbol === "BTC" && item.quoteAsset === "BTCB");
    expect(pair.tokenSideFunded).toBe(true);
    expect(pair.quoteSideFunded).toBe(true);
    expect(pair.pairFundingStatus).toBe("balance_reserve_mismatch");
    expect(pair.liquidityVerified).toBe(false);
    expect(pair.tradingEligible).toBe(false);
  });

});
