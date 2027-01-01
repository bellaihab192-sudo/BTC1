import { describe, expect, test } from "bun:test";
import { readPancakeV2LiquidityStatus } from "./pancakeswap-v2-liquidity-verification.js";

function mockRpc(results = {}) {
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const request = JSON.parse(init.body);
    calls.push(request);
    const data = request.params?.[0]?.data || "";
    const key = request.method + ":" + (data ? data.slice(0, 10) : "");
    const result = typeof results[key] === "function" ? results[key](request) :
      Object.hasOwn(results, key) ? results[key] :
      request.method === "eth_getBlockByNumber" ? { number: request.params[0], hash: "0x" + "a".repeat(64) } :
      request.method === "eth_getCode" ? "0x60016000" :
      request.method === "eth_call" && data === "0x313ce567" ? "0x" + "12".padStart(64, "0") : undefined;
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

describe("PancakeSwap V2 BTC/BTCB read-only liquidity verification", () => {
  test("rejects RPC endpoints outside BNB Mainnet", async () => {
    const fetchImpl = mockRpc({ "eth_chainId:": "0x61", "eth_blockNumber:": "0x123456" });
    await expect(readPancakeV2LiquidityStatus({ rpcUrl: "https://rpc.example", fetchImpl }))
      .rejects.toThrow("BNB Mainnet");
  });

  test("checks BTC/WBNB, BTC/USDT, BTC/BTCB, BTCB/WBNB, BTCB/USDT and BTCB/BTC independently", async () => {
    const fetchImpl = mockRpc({
      "eth_chainId:": "0x38",
      "eth_blockNumber:": "0x123456",
      "eth_call:0xe6a43905": "0x" + "0".repeat(64)
    });
    const status = await readPancakeV2LiquidityStatus({ rpcUrl: "https://rpc.example", fetchImpl });
    expect(status.chainId).toBe(56);
    expect(status.blockNumber).toBe(0x123456);
    expect(status.blockHash).toBe("0x" + "a".repeat(64));
    expect(status.assets.map(asset => asset.symbol)).toEqual(["BTC", "BTCB", "WBNB"]);
    expect(status.assets[0].address).toBe("0x5542ba9116f2888615be7be1f082d712896ef047");
    expect(status.assets[1].address.toLowerCase()).toBe("0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c");
    expect(status.pairs.map(pair => pair.asset + "/" + pair.quoteAsset)).toEqual([
      "BTC/WBNB", "BTC/USDT", "BTC/BTCB", "BTCB/WBNB", "BTCB/USDT", "WBNB/USDT"
    ]);
    expect(status.pairs.every(pair => pair.pairExists === false && pair.liquidityVerified === false)).toBe(true);
    expect(status.officialBtcPoolsVerified).toBe(false);
    expect(status.btcbPoolsVerified).toBe(false);
    expect(status.externalPoolLiquidityVerified).toBe(false);
    expect(status.tradingEnabled).toBe(false);
    const pairLookups = fetchImpl.calls.filter(call => call.method === "eth_call" &&
      call.params[0].data.startsWith("0xe6a43905"));
    expect(pairLookups).toHaveLength(6);
    const codeChecks = fetchImpl.calls.filter(call => call.method === "eth_getCode");
    expect(codeChecks).toHaveLength(4);
    expect(codeChecks.every(call => call.params[1] === "0x123456")).toBe(true);
    expect(fetchImpl.calls.filter(call => call.method === "eth_call").every(call => call.params[1] === "0x123456")).toBe(true);
  });

  test("fails closed if the official BTC contract is absent while BTCB remains separately inspectable", async () => {
    const fetchImpl = async (_url, init) => {
      const request = JSON.parse(init.body);
      let result;
      if (request.method === "eth_chainId") result = "0x38";
      else if (request.method === "eth_blockNumber") result = "0x123456";
      else if (request.method === "eth_getBlockByNumber") result = { number: request.params[0], hash: "0x" + "b".repeat(64) };
      else if (request.method === "eth_getCode") {
        result = request.params[0].toLowerCase() === "0x5542ba9116f2888615be7be1f082d712896ef047"
          ? "0x" : "0x6001";
      } else if (request.method === "eth_call" && request.params[0].data.startsWith("0xe6a43905")) {
        result = "0x" + "0".repeat(64);
      } else if (request.method === "eth_call" && request.params[0].data === "0x313ce567") {
        result = "0x" + "12".padStart(64, "0");
      } else throw new Error("unexpected RPC method " + request.method);
      return Response.json({ jsonrpc: "2.0", id: request.id, result });
    };
    const status = await readPancakeV2LiquidityStatus({ rpcUrl: "https://rpc.example", fetchImpl });
    expect(status.assets[0].contractCodePresent).toBe(false);
    expect(status.assets[1].contractCodePresent).toBe(true);
    expect(status.pairs.filter(pair => pair.asset === "BTC").every(pair => !pair.liquidityVerified)).toBe(true);
    expect(status.pairs.filter(pair => pair.asset === "BTCB")).toHaveLength(2);
    expect(status.pairs.filter(pair => pair.asset === "WBNB")).toHaveLength(1);
    expect(status.officialBtcPoolsVerified).toBe(false);
    expect(status.tradingEnabled).toBe(false);
  });

  test("reads every reserve at the caller-requested quote block", async () => {
    const fetchImpl = mockRpc({
      "eth_chainId:": "0x38",
      "eth_blockNumber:": "0x123456",
      "eth_call:0xe6a43905": "0x" + "0".repeat(64)
    });
    const status = await readPancakeV2LiquidityStatus({ rpcUrl: "https://rpc.example", blockNumber: "1193045", fetchImpl });
    expect(status.blockNumber).toBe(0x123455);
    expect(status.blockHash).toBe("0x" + "a".repeat(64));
    expect(fetchImpl.calls.filter(call => call.method === "eth_getCode").every(call => call.params[1] === "0x123455")).toBe(true);
    expect(fetchImpl.calls.filter(call => call.method === "eth_call").every(call => call.params[1] === "0x123455")).toBe(true);
  });

  test("rejects liquidity snapshots if the canonical block hash changes during reserve reads", async () => {
    let blockReads = 0;
    const fetchImpl = mockRpc({
      "eth_chainId:": "0x38",
      "eth_blockNumber:": "0x123456",
      "eth_getBlockByNumber:": request => ({
        number: request.params[0],
        hash: "0x" + (++blockReads > 1 ? "b" : "a").repeat(64)
      }),
      "eth_call:0xe6a43905": "0x" + "0".repeat(64)
    });
    await expect(readPancakeV2LiquidityStatus({ rpcUrl: "https://rpc.example", fetchImpl }))
      .rejects.toThrow("Canonical BNB liquidity block changed");
  });


  test("rejects a pair whose factory() does not match the canonical PancakeSwap V2 factory", async () => {
    const pairAddress = "0x" + "1".repeat(40);
    const fetchImpl = async (_url, init) => {
      const request = JSON.parse(init.body);
      const data = request.params?.[0]?.data || "";
      let result;
      if (request.method === "eth_chainId") result = "0x38";
      else if (request.method === "eth_blockNumber") result = "0x123456";
      else if (request.method === "eth_getBlockByNumber") result = { number: request.params[0], hash: "0x" + "d".repeat(64) };
      else if (request.method === "eth_getCode") result = "0x6001";
      else if (request.method === "eth_call" && data.startsWith("0xe6a43905")) {
        result = "0x" + pairAddress.slice(2).padStart(64, "0");
      } else if (request.method === "eth_call" && data === "0xc45a0155") {
        result = "0x" + "2".repeat(40).padStart(64, "0");
      } else if (request.method === "eth_call" && data === "0x313ce567") {
        result = "0x" + "12".padStart(64, "0");
      } else if (request.method === "eth_call" && data === "0x0dfe1681") {
        result = "0x" + "5542ba9116f2888615be7be1f082d712896ef047".padStart(64, "0");
      } else if (request.method === "eth_call" && data === "0xd21220a7") {
        result = "0x" + "bb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c".padStart(64, "0");
      } else if (request.method === "eth_call" && data === "0x0902f1ac") {
        result = "0x" + "1".repeat(64) + "2".repeat(64) + "0".repeat(64);
      } else if (request.method === "eth_call" && data.startsWith("0x70a08231")) {
        result = "0x" + "3".repeat(64);
      } else throw new Error("unexpected RPC request " + request.method + " " + data);
      return Response.json({ jsonrpc: "2.0", id: request.id, result });
    };
    const status = await readPancakeV2LiquidityStatus({ rpcUrl: "https://rpc.example", fetchImpl });
    expect(status.pairs.find(pair => pair.asset === "BTC" && pair.quoteAsset === "WBNB").pairContractVerified).toBe(false);
    expect(status.pairs.find(pair => pair.asset === "BTC" && pair.quoteAsset === "WBNB").error).toContain("factory identity");
    expect(status.tradingEnabled).toBe(false);
  });

  test("rejects a missing PancakeSwap factory at the pinned block", async () => {
    const fetchImpl = async (_url, init) => {
      const request = JSON.parse(init.body);
      let result;
      if (request.method === "eth_chainId") result = "0x38";
      else if (request.method === "eth_blockNumber") result = "0x123456";
      else if (request.method === "eth_getBlockByNumber") result = { number: request.params[0], hash: "0x" + "c".repeat(64) };
      else if (request.method === "eth_getCode") result =
        request.params[0].toLowerCase() === "0xca143ce32fe78f1f7019d7d551a6402fc5350c73" ? "0x" : "0x6001";
      else throw new Error("unexpected RPC method");
      return Response.json({ jsonrpc: "2.0", id: request.id, result });
    };
    await expect(readPancakeV2LiquidityStatus({ rpcUrl: "https://rpc.example", fetchImpl }))
      .rejects.toThrow("factory has no contract code");
  });
});
