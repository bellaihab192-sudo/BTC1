import { describe, expect, test } from "bun:test";
import { getGrossChainPancakeQuotes } from "./gross-chain-aggregator.js";

const ROUTER = "0x10ED43C718714eb63d5aA57B78B54704E256024E";
function word(value) { return BigInt(value).toString(16).padStart(64, "0"); }
function quoteResult(values) {
  return "0x" + word(32) + word(values.length) + values.map(word).join("");
}
function mockRpc({ chainId = "0x38", routerCode = "0x6000" } = {}) {
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const req = JSON.parse(init.body); calls.push(req);
    let result;
    if (req.method === "eth_chainId") result = chainId;
    else if (req.method === "eth_blockNumber") result = "0x123";
    else if (req.method === "eth_getCode") result = routerCode;
    else if (req.method === "eth_call") { const routeIndex = calls.filter(call => call.method === "eth_call").length; result = quoteResult(routeIndex === 3 ? [1000n, 900n, 800n] : [1000n, BigInt(routeIndex * 100)]); }
    else throw new Error("unexpected RPC method");
    return Response.json({ jsonrpc: "2.0", id: req.id, result });
  };
  return { fetchImpl, calls };
}
describe("Gross Chain PancakeSwap quote aggregator", () => {
  test("collects Mainnet V2 route quotes at one pinned block and never enables execution", async () => {
    const { fetchImpl, calls } = mockRpc();
    const result = await getGrossChainPancakeQuotes({ amountInBaseUnits: "1000", rpcUrl: "https://rpc.example", fetchImpl });
    expect(result.chainId).toBe(56);
    expect(result.routes).toHaveLength(3);
    expect(result.routes.every(route => route.provider === "PancakeSwap V2" && route.blockNumber === "291")).toBe(true);
    expect(result.bestRoute).not.toBeNull();
    expect(result.crossChainRoutesEnabled).toBe(false);
    expect(result.executionEnabled).toBe(false);
    expect(result.tradingEnabled).toBe(false);
    const codeCheck = calls.find(call => call.method === "eth_getCode");
    expect(codeCheck.params).toEqual([ROUTER, "0x123"]);
    expect(calls.filter(call => call.method === "eth_call")).toHaveLength(3);
    const ethCalls = calls.filter(call => call.method === "eth_call");
    expect(ethCalls.every(call => call.params[1] === "0x123")).toBe(true);
    for (const call of ethCalls) {
      const calldata = call.params[0].data;
      // ABI head: amountIn (32 bytes), then path offset (0x40), then address[] length.
      expect(calldata.slice(10 + 64, 10 + 128)).toBe(word(64));
      expect(["2", "3"]).toContain(BigInt("0x" + calldata.slice(10 + 128, 10 + 192)).toString());
    }
  });
  test("rejects any chain other than BNB Mainnet", async () => {
    const { fetchImpl } = mockRpc({ chainId: "0x61" });
    await expect(getGrossChainPancakeQuotes({ amountInBaseUnits: "1000", rpcUrl: "https://rpc.example", fetchImpl })).rejects.toThrow("chain ID 56");
  });
  test("rejects missing router bytecode", async () => {
    const { fetchImpl } = mockRpc({ routerCode: "0x" });
    await expect(getGrossChainPancakeQuotes({ amountInBaseUnits: "1000", rpcUrl: "https://rpc.example", fetchImpl })).rejects.toThrow("not deployed");
  });
  test("rejects invalid amounts and non-HTTPS RPC", async () => {
    await expect(getGrossChainPancakeQuotes({ amountInBaseUnits: "0", rpcUrl: "https://rpc.example" })).rejects.toThrow("positive integer");
    await expect(getGrossChainPancakeQuotes({ amountInBaseUnits: "1", rpcUrl: "http://rpc.example" })).rejects.toThrow("HTTPS");
  });
});
