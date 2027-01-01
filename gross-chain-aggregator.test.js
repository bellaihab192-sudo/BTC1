import { describe, expect, test } from "bun:test";
import { getGrossChainPancakeQuotes } from "./gross-chain-aggregator.js";

const ROUTER = "0x10ED43C718714eb63d5aA57B78B54704E256024E";
const FACTORY = "0xca143ce32fe78f1f7019d7d551a6402fc5350c73";
const CONFIGURED_PAIR = "0xf0245493f058725c44e05515ce85d89467572093";
const TOKEN = "0x5542ba9116f2888615be7be1f082d712896ef047";
const BTCB = "0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c";
function word(value) { return BigInt(value).toString(16).padStart(64, "0"); }
function quoteResult(values) {
  return "0x" + word(32) + word(values.length) + values.map(word).join("");
}
function mockRpc({ chainId = "0x38", routerCode = "0x6000", tokenCode = "0x6000", failRouteIndex = 0, pairAddress = CONFIGURED_PAIR, pairFactoryAddress = FACTORY, pairCode = routerCode, reserve0 = 5000, reserve1 = 6000, balance0 = 5000, balance1 = 6000, noPair = false, reorgOnFinalBlock = false } = {}) {
  const calls = [];
  let blockReadCount = 0;
  let lastPairTokens = [TOKEN.toLowerCase(), "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c"].sort();
  const factoryWord = "0x" + pairFactoryAddress.slice(2).toLowerCase().padStart(64, "0");
  const pairWord = noPair ? "0x" + word(0) : "0x" + pairAddress.slice(2).toLowerCase().padStart(64, "0");
  const fetchImpl = async (_url, init) => {
    const req = JSON.parse(init.body); calls.push(req);
    let result;
    if (req.method === "eth_chainId") result = chainId;
    else if (req.method === "eth_blockNumber") result = "0x123";
    else if (req.method === "eth_getBlockByNumber") {
      blockReadCount++;
      result = { number: req.params[0], hash: "0x" + (reorgOnFinalBlock && blockReadCount > 1 ? "e" : "d").repeat(64) };
    }
    else if (req.method === "eth_getCode") {
      const address = req.params[0].toLowerCase();
      result = address === TOKEN.toLowerCase() || address === BTCB.toLowerCase() ? tokenCode :
        address === ROUTER.toLowerCase() || address === FACTORY.toLowerCase() ? routerCode :
        address === pairAddress.toLowerCase() ? pairCode : "0x6000";
    }
    else if (req.method === "eth_call" && req.params[0].to.toLowerCase() === FACTORY) {
      const data = req.params[0].data.toLowerCase();
      if (data.startsWith("0xe6a43905")) {
        const a = "0x" + data.slice(10, 74).slice(-40);
        const b = "0x" + data.slice(74, 138).slice(-40);
        lastPairTokens = [a, b].sort();
        result = pairWord;
      } else result = "0x";
    }
    else if (req.method === "eth_call" && req.params[0].to.toLowerCase() === pairAddress.toLowerCase()) {
      const selector = req.params[0].data.slice(0, 10).toLowerCase();
      if (selector === "0xc45a0155") result = factoryWord;
      else if (selector === "0x0dfe1681") result = "0x" + lastPairTokens[0].slice(2).padStart(64, "0");
      else if (selector === "0xd21220a7") result = "0x" + lastPairTokens[1].slice(2).padStart(64, "0");
      else if (selector === "0x0902f1ac") result = "0x" + word(reserve0) + word(reserve1) + word(1);
      else result = "0x";
    }
    else if (req.method === "eth_call" && req.params[0].data?.startsWith("0x70a08231")) {
      const owner = "0x" + req.params[0].data.slice(34, 74);
      const value = owner.toLowerCase() === pairAddress.toLowerCase() ?
        (req.params[0].to.toLowerCase() === lastPairTokens[0] ? balance0 : balance1) : 0;
      result = "0x" + word(value);
    }
    else if (req.method === "eth_call" && req.params[0].to.toLowerCase() === ROUTER.toLowerCase()) {
      const routeIndex = calls.filter(call => call.method === "eth_call" && call.params[0].to.toLowerCase() === ROUTER.toLowerCase()).length;
      const pathLength = Number(BigInt("0x" + req.params[0].data.slice(10 + 128, 10 + 192)));
      result = routeIndex === failRouteIndex ? "0x" : quoteResult(pathLength === 3 ? [1000n, 900n, 800n] : [1000n, BigInt(routeIndex * 100)]);
    }
    else throw new Error("unexpected RPC method " + req.method + " " + req.params[0]?.data);
    return Response.json({ jsonrpc: "2.0", id: req.id, result });
  };
  return { fetchImpl, calls };
}
describe("Gross Chain PancakeSwap quote aggregator", () => {
  test("collects Mainnet V2 route quotes at one pinned block and never enables execution", async () => {
    const { fetchImpl, calls } = mockRpc();
    const result = await getGrossChainPancakeQuotes({ amountInBaseUnits: "1000", rpcUrl: "https://rpc.example", fetchImpl });
    expect(result.chainId).toBe(56);
    expect(result.blockHash).toBe("0x" + "d".repeat(64));
    expect(result.routes).toHaveLength(6);
    expect(result.routes.every(route => route.provider === "PancakeSwap V2" && route.blockNumber === "291" && route.blockHash === result.blockHash)).toBe(true);
    expect(result.bestRoute).not.toBeNull();
    expect(result.crossChainRoutesEnabled).toBe(false);
    expect(result.executionEnabled).toBe(false);
    expect(result.tradingEnabled).toBe(false);
    const codeChecks = calls.filter(call => call.method === "eth_getCode");
    expect(codeChecks.length).toBeGreaterThanOrEqual(4);
    expect(codeChecks.some(call => call.params[0] === ROUTER && call.params[1] === "0x123")).toBe(true);
    expect(codeChecks.some(call => call.params[0] === TOKEN && call.params[1] === "0x123")).toBe(true);
    expect(codeChecks.some(call => call.params[0] === BTCB && call.params[1] === "0x123")).toBe(true);
    expect(codeChecks.some(call => call.params[0] === FACTORY && call.params[1] === "0x123")).toBe(true);
    const ethCalls = calls.filter(call => call.method === "eth_call");
    expect(ethCalls.length).toBeGreaterThan(7);
    expect(ethCalls.some(call => call.params[0].to.toLowerCase() === FACTORY)).toBe(true);
    expect(ethCalls.every(call => call.params[1] === "0x123")).toBe(true);
    for (const call of ethCalls.filter(call => call.params[0].to.toLowerCase() === ROUTER.toLowerCase())) {
      const calldata = call.params[0].data;
      // ABI head: amountIn (32 bytes), then path offset (0x40), then address[] length.
      expect(calldata.slice(10 + 64, 10 + 128)).toBe(word(64));
      expect(["2", "3"]).toContain(BigInt("0x" + calldata.slice(10 + 128, 10 + 192)).toString());
    }
  });
  test("rejects quote results if the canonical block hash changes during discovery", async () => {
    const { fetchImpl } = mockRpc({ reorgOnFinalBlock: true });
    await expect(getGrossChainPancakeQuotes({
      amountInBaseUnits: "1000", rpcUrl: "https://rpc.example", fetchImpl
    })).rejects.toThrow("Canonical BNB quote block changed");
  });
  test("keeps valid routes when one pool cannot return a quote", async () => {
    const { fetchImpl } = mockRpc({ failRouteIndex: 1 });
    const result = await getGrossChainPancakeQuotes({ amountInBaseUnits: "1000", rpcUrl: "https://rpc.example", fetchImpl });
    expect(result.routes).toHaveLength(5);
    expect(result.failedRoutes).toHaveLength(1);
    expect(result.bestRoute).not.toBeNull();
    expect(result.tradingEnabled).toBe(false);
  });
  test("includes BTCB routes in default quote discovery", async () => {
    const { fetchImpl } = mockRpc();
    const result = await getGrossChainPancakeQuotes({
      amountInBaseUnits: "1000", rpcUrl: "https://rpc.example", fetchImpl
    });
    expect(result.routes.some(route => route.path.join("/") === "BTCB/WBNB")).toBe(true);
    expect(result.routes.some(route => route.path.join("/") === "BTCB/USDT")).toBe(true);
    expect(result.routes.some(route => route.path.join("/") === "BTCB/WBNB/USDT")).toBe(true);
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
    expect(calls.filter(call => call.method === "eth_call").length).toBeGreaterThan(2);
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
  test("binds BTC/WBNB quotes to the configured existing Factory Pair", async () => {
    const { fetchImpl, calls } = mockRpc();
    const result = await getGrossChainPancakeQuotes({
      amountInBaseUnits: "100000000", tokenInSymbol: "BTC", tokenOutSymbol: "WBNB",
      rpcUrl: "https://rpc.example", fetchImpl
    });
    expect(result.routes).toHaveLength(1);
    expect(result.routes[0].path).toEqual(["BTC", "WBNB"]);
    expect(result.routes[0].pairAddress).toBe(CONFIGURED_PAIR);
    expect(result.tradingEnabled).toBe(false);
    expect(calls.filter(call => call.method === "eth_call").length).toBeGreaterThan(2);
  });

  test("quotes the official BTC-to-BTCB route directly on BNB Mainnet", async () => {
    const { fetchImpl, calls } = mockRpc();
    const result = await getGrossChainPancakeQuotes({
      amountInBaseUnits: "100000000", tokenInSymbol: "BTC", tokenOutSymbol: "BTCB",
      rpcUrl: "https://rpc.example", fetchImpl
    });
    expect(result.routes).toHaveLength(1);
    expect(result.routes[0].path).toEqual(["BTC", "BTCB"]);
    expect(result.routes[0].tokenPath).toEqual([TOKEN, BTCB]);
    expect(result.routes[0].pairAddress).toBeNull();
    expect(result.executionEnabled).toBe(false);
    expect(calls.filter(call => call.method === "eth_call").length).toBeGreaterThan(1);
  });

  test("excludes BTC/WBNB quote when Factory Pair differs from configured Pair", async () => {
    const otherPair = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";
    const { fetchImpl } = mockRpc({ pairAddress: otherPair });
    const result = await getGrossChainPancakeQuotes({
      amountInBaseUnits: "100000000", tokenInSymbol: "BTC", tokenOutSymbol: "WBNB",
      rpcUrl: "https://rpc.example", fetchImpl
    });
    expect(result.routes).toHaveLength(0);
    expect(result.failedRoutes).toHaveLength(1);
    expect(result.failedRoutes[0].reason).toContain("does not match the configured Pair");
    expect(result.tradingEnabled).toBe(false);
  });

  test("quotes BTCB-to-USDT directly and through WBNB when pools exist", async () => {
    const { fetchImpl } = mockRpc();
    const result = await getGrossChainPancakeQuotes({
      amountInBaseUnits: "1000000000000000000", tokenInSymbol: "BTCB", tokenOutSymbol: "USDT",
      rpcUrl: "https://rpc.example", fetchImpl
    });
    expect(result.routes).toHaveLength(2);
    expect(result.routes.every(route => route.path[0] === "BTCB" && route.path.at(-1) === "USDT")).toBe(true);
    expect(result.routes.some(route => route.path.join("/") === "BTCB/WBNB/USDT")).toBe(true);
    expect(result.tradingEnabled).toBe(false);
  });


  test("rejects a missing Factory pair instead of returning an executable route", async () => {
    const { fetchImpl } = mockRpc({ noPair: true });
    const result = await getGrossChainPancakeQuotes({
      amountInBaseUnits: "1000", tokenInSymbol: "BTCB", tokenOutSymbol: "WBNB",
      rpcUrl: "https://rpc.example", fetchImpl
    });
    expect(result.routes).toHaveLength(0);
    expect(result.failedRoutes[0].reason).toContain("No PancakeSwap V2 pair exists");
  });
  test("rejects a pair whose factory identity is not PancakeSwap V2", async () => {
    const { fetchImpl } = mockRpc({ pairFactoryAddress: "0x1111111111111111111111111111111111111111" });
    const result = await getGrossChainPancakeQuotes({
      amountInBaseUnits: "1000", tokenInSymbol: "BTCB", tokenOutSymbol: "WBNB",
      rpcUrl: "https://rpc.example", fetchImpl
    });
    expect(result.routes).toHaveLength(0);
    expect(result.failedRoutes[0].reason).toContain("failed verification");
  });
  test("rejects zero reserves and token balances below recorded reserves", async () => {
    for (const options of [{ reserve0: 0 }, { balance0: 4999 }]) {
      const { fetchImpl } = mockRpc(options);
      const result = await getGrossChainPancakeQuotes({
        amountInBaseUnits: "1000", tokenInSymbol: "BTCB", tokenOutSymbol: "WBNB",
        rpcUrl: "https://rpc.example", fetchImpl
      });
      expect(result.routes).toHaveLength(0);
      expect(result.failedRoutes[0].reason).toContain("empty or inconsistent on-chain liquidity");
    }
  });
  test("rejects a Factory pair address without deployed pair bytecode", async () => {
    const { fetchImpl } = mockRpc({ pairCode: "0x" });
    const result = await getGrossChainPancakeQuotes({
      amountInBaseUnits: "1000", tokenInSymbol: "BTCB", tokenOutSymbol: "WBNB",
      rpcUrl: "https://rpc.example", fetchImpl
    });
    expect(result.routes).toHaveLength(0);
    expect(result.failedRoutes[0].reason).toContain("failed verification");
  });

  test("rejects unsupported or identical spot assets", async () => {
    const { fetchImpl } = mockRpc();
    await expect(getGrossChainPancakeQuotes({
      amountInBaseUnits: "1000", tokenInSymbol: "USDT", tokenOutSymbol: "WBNB",
      rpcUrl: "https://rpc.example", fetchImpl
    })).rejects.toThrow("supported routes are BTC/BTCB");
    await expect(getGrossChainPancakeQuotes({
      amountInBaseUnits: "1000", tokenInSymbol: "BTC", tokenOutSymbol: "BTC",
      rpcUrl: "https://rpc.example", fetchImpl
    })).rejects.toThrow("supported routes are BTC/BTCB");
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
