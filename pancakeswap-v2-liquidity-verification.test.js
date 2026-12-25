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
