import { describe, expect, test } from "bun:test";
import { getGrossChainPancakeQuotes } from "./gross-chain-aggregator.js";

const ROUTER = "0x10ED43C718714eb63d5aA57B78B54704E256024E";
const TOKEN = "0x5542ba9116f2888615be7be1f082d712896ef047";
function word(value) { return BigInt(value).toString(16).padStart(64, "0"); }
function quoteResult(values) {
  return "0x" + word(32) + word(values.length) + values.map(word).join("");
}
function mockRpc({ chainId = "0x38", routerCode = "0x6000", tokenCode = "0x6000", failRouteIndex = 0 } = {}) {
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const req = JSON.parse(init.body); calls.push(req);
    let result;
    if (req.method === "eth_chainId") result = chainId;
    else if (req.method === "eth_blockNumber") result = "0x123";
    else if (req.method === "eth_getCode") result = req.params[0].toLowerCase() === TOKEN.toLowerCase() ? tokenCode : routerCode;
    else if (req.method === "eth_call") {
      const routeIndex = calls.filter(call => call.method === "eth_call").length;
      const pathLength = Number(BigInt("0x" + req.params[0].data.slice(10 + 128, 10 + 192)));
      result = routeIndex === failRouteIndex ? "0x" : quoteResult(pathLength === 3 ? [1000n, 900n, 800n] : [1000n, BigInt(routeIndex * 100)]);
    }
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
    expect(result.routes).toHaveLength(4);
    expect(result.routes.map(route => route.path.join("/")).sort()).toEqual(["BTC/BTCB", "BTC/USDT", "BTC/WBNB", "BTC/WBNB/USDT"]);
    expect(result.routes.every(route => route.provider === "PancakeSwap V2" && route.blockNumber === "291")).toBe(true);
    expect(result.bestRoute).not.toBeNull();
    expect(result.crossChainRoutesEnabled).toBe(false);
    expect(result.executionEnabled).toBe(false);
    expect(result.tradingEnabled).toBe(false);
    const codeChecks = calls.filter(call => call.method === "eth_getCode");
    expect(codeChecks).toHaveLength(2);
    expect(codeChecks.some(call => call.params[0] === ROUTER && call.params[1] === "0x123")).toBe(true);
    expect(codeChecks.some(call => call.params[0] === TOKEN && call.params[1] === "0x123")).toBe(true);
    expect(calls.filter(call => call.method === "eth_call")).toHaveLength(4);
    const ethCalls = calls.filter(call => call.method === "eth_call");
    expect(ethCalls.every(call => call.params[1] === "0x123")).toBe(true);
    for (const call of ethCalls) {
      const calldata = call.params[0].data;
      // ABI head: amountIn (32 bytes), then path offset (0x40), then address[] length.
      expect(calldata.slice(10 + 64, 10 + 128)).toBe(word(64));
      expect(["2", "3"]).toContain(BigInt("0x" + calldata.slice(10 + 128, 10 + 192)).toString());
    }
  });
  test("keeps valid routes when one pool cannot return a quote", async () => {
    const { fetchImpl } = mockRpc({ failRouteIndex: 1 });
    const result = await getGrossChainPancakeQuotes({ amountInBaseUnits: "1000", rpcUrl: "https://rpc.example", fetchImpl });
    expect(result.routes).toHaveLength(3);
    expect(result.failedRoutes).toHaveLength(1);
    expect(result.bestRoute).not.toBeNull();
    expect(result.tradingEnabled).toBe(false);
  });
  test("quotes the reverse WBNB-to-BTC direction on BNB Mainnet", async () => {
    const { fetchImpl, calls } = mockRpc();
    const result = await getGrossChainPancakeQuotes({
      amountInBaseUnits: "1000", tokenInSymbol: "WBNB", tokenOutSymbol: "BTC",
      rpcUrl: "https://rpc.example", fetchImpl
    });
    expect(result.routes).toHaveLength(1);
    expect(result.routes[0].path).toEqual(["WBNB", "BTC"]);
    expect(result.routes[0].tokenPath[0].toLowerCase()).toBe("0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c");
    expect(result.routes[0].tokenPath[1]).toBe(TOKEN);
    expect(result.tradingEnabled).toBe(false);
    expect(calls.filter(call => call.method === "eth_call")).toHaveLength(1);
  });
  test("quotes the reverse USDT-to-BTC route through WBNB", async () => {
    const { fetchImpl } = mockRpc();
    const result = await getGrossChainPancakeQuotes({
      amountInBaseUnits: "1000", tokenInSymbol: "USDT", tokenOutSymbol: "BTC",
      rpcUrl: "https://rpc.example", fetchImpl
    });
    expect(result.routes).toHaveLength(2);
    expect(result.routes.every(route => route.path[0] === "USDT" && route.path.at(-1) === "BTC")).toBe(true);
    expect(result.routes.some(route => route.path.join("/") === "USDT/WBNB/BTC")).toBe(true);
  });
  test("quotes BTC/BTCB in both directions on BNB Mainnet", async () => {
    const { fetchImpl } = mockRpc();
    const forward = await getGrossChainPancakeQuotes({
      amountInBaseUnits: "1000", tokenInSymbol: "BTC", tokenOutSymbol: "BTCB",
      rpcUrl: "https://rpc.example", fetchImpl
    });
    expect(forward.routes).toHaveLength(1);
    expect(forward.routes[0].path).toEqual(["BTC", "BTCB"]);
    expect(forward.routes[0].tokenPath[1].toLowerCase()).toBe("0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c");
    const reverse = await getGrossChainPancakeQuotes({
      amountInBaseUnits: "1000", tokenInSymbol: "BTCB", tokenOutSymbol: "BTC",
      rpcUrl: "https://rpc.example", fetchImpl
    });
    expect(reverse.routes).toHaveLength(1);
    expect(reverse.routes[0].path).toEqual(["BTCB", "BTC"]);
    expect(reverse.tradingEnabled).toBe(false);
  });
  test("rejects unsupported or identical spot assets", async () => {
    const { fetchImpl } = mockRpc();
    await expect(getGrossChainPancakeQuotes({
      amountInBaseUnits: "1000", tokenInSymbol: "USDT", tokenOutSymbol: "WBNB",
      rpcUrl: "https://rpc.example", fetchImpl
    })).rejects.toThrow("only BTC/WBNB, BTC/USDT and BTC/BTCB");
    await expect(getGrossChainPancakeQuotes({
      amountInBaseUnits: "1000", tokenInSymbol: "BTC", tokenOutSymbol: "BTC",
      rpcUrl: "https://rpc.example", fetchImpl
    })).rejects.toThrow("only BTC/WBNB, BTC/USDT and BTC/BTCB");
  });
  test("fails closed when the configured BTC token has no Mainnet contract code", async () => {
    const { fetchImpl } = mockRpc({ tokenCode: "0x" });
    await expect(getGrossChainPancakeQuotes({ amountInBaseUnits: "1000", rpcUrl: "https://rpc.example", fetchImpl }))
      .rejects.toThrow("BTC BEP-20 token has no contract code");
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
