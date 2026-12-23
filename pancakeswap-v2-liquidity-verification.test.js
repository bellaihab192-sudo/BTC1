import { describe, expect, test } from "bun:test";
import { readPancakeV2LiquidityStatus } from "./pancakeswap-v2-liquidity-verification.js";

function mockRpc(results) {
  return async (_url, init) => {
    const request = JSON.parse(init.body);
    const data = request.params?.[0]?.data || "";
    const key = request.method + ":" + (data ? data.slice(0, 10) : "");
    const result = typeof results[key] === "function"
      ? results[key](request)
      : results[key];
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  };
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
      "eth_call:0xe6a43905": "0x" + "0".repeat(64)
    });
    const status = await readPancakeV2LiquidityStatus({
      rpcUrl: "https://rpc.example", fetchImpl
    });
    expect(status.chainId).toBe(56);
    expect(status.tokenContractVerified).toBe(true);
    expect(status.pairs).toHaveLength(2);
    expect(status.pairs.every(pair => pair.pairExists === false)).toBe(true);
    expect(status.externalPoolLiquidityVerified).toBe(false);
    expect(status.tradingEnabled).toBe(false);
  });

  test("fails closed when the token contract is absent", async () => {
    const fetchImpl = mockRpc({
      "eth_chainId:": "0x38",
      "eth_blockNumber:": "0x123456",
      "eth_getCode:": "0x"
    });
    const status = await readPancakeV2LiquidityStatus({
      rpcUrl: "https://rpc.example", fetchImpl
    });
    expect(status.tokenContractVerified).toBe(false);
    expect(status.externalPoolLiquidityVerified).toBe(false);
    expect(status.tradingEnabled).toBe(false);
  });
});
