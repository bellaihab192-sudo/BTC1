import { describe, expect, test } from "bun:test";
import { BNB_INFINITY_CONTRACTS, readBnbInfinityDeploymentStatus } from "./bnb-infinity-verification.js";

const POOL_ID = "0x" + "ab".repeat(32);
const BTC = "0x5542ba9116f2888615be7be1f082d712896ef047";
const WBNB = "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c";
const PIN = "0x1234";

function word(value) {
  return BigInt(value).toString(16).padStart(64, "0");
}

function addressWord(value) {
  return value.toLowerCase().replace(/^0x/, "").padStart(64, "0");
}

function rpcFetch({ chainId = "0x38", logsChainId = "0x38", block = PIN, logs = [], rejectLogsAboveBlocks = Number.MAX_SAFE_INTEGER, poolKey = null, nextBin = 0, routerBinPoolManager = BNB_INFINITY_CONTRACTS.binPoolManager, failedRouterGetter = null, vaultBalance = 9000000 } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const request = JSON.parse(init.body);
    calls.push({ ...request, __url: url });
    let result;
    if (request.method === "eth_chainId") result = url === "https://logs.example" ? logsChainId : chainId;
    else if (request.method === "eth_blockNumber") result = block;
    else if (request.method === "eth_getCode") result = "0x60016000";
    else if (request.method === "eth_getLogs") {
      const filter = request.params[0];
      const span = Number(BigInt(filter.toBlock) - BigInt(filter.fromBlock) + 1n);
      if (span > rejectLogsAboveBlocks) {
        return Response.json({ jsonrpc: "2.0", id: request.id, error: { code: -32005, message: "limit exceeded" } });
      }
      result = logs;
    }
    else if (request.method === "eth_call") {
      const data = request.params[0].data.toLowerCase();
      if (data === failedRouterGetter) throw new Error("router getter reverted");
      if (data.startsWith("0x70a08231")) result = "0x" + word(vaultBalance);
      else if (data.startsWith("0x322c3620")) result = "0x" + word(vaultBalance);
      else if (data === "0xfbfa77cf") result = "0x" + addressWord(BNB_INFINITY_CONTRACTS.vault);
      else if (data === "0x40679361") result = "0x" + addressWord(BNB_INFINITY_CONTRACTS.clPoolManager);
      else if (data === "0x1a6ae425") result = "0x" + addressWord(routerBinPoolManager);
      else if (data.startsWith("0x0e2d484a")) result = poolKey || "0x" + "0".repeat(384);
      else if (data.startsWith("0xc815641c")) result = "0x" + word(8388608) + word(0) + word(2500);
      else if (data.startsWith("0x4580c3c5")) result = "0x" + word(1000000) + word(2000000) + word(3000000) + word(4000000);
      else if (data.startsWith("0xbf7b7286")) result = "0x" + word(nextBin);
      else throw new Error("unexpected eth_call selector " + data.slice(0, 10));
    } else throw new Error("unexpected method " + request.method);
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  };
  return { fetchImpl, calls };
}

function initializeLog() {
  return {
    address: BNB_INFINITY_CONTRACTS.binPoolManager,
    blockNumber: PIN,
    topics: ["0xddfde5903015c0eb1671976c6c8f760f1328bec57f15286b6bdab2f955cab9c9", POOL_ID, "0x" + addressWord(BTC), "0x" + addressWord(WBNB)],
    data: "0x" + word(0) + word(2500) + word(1) + word(8388608)
  };
}

function encodedPoolKey() {
  return "0x" + addressWord(BTC) + addressWord(WBNB) + addressWord("0x0000000000000000000000000000000000000000") +
    addressWord(BNB_INFINITY_CONTRACTS.binPoolManager) + word(2500) + word(1);
}

describe("BNB Mainnet PancakeSwap Infinity Bin read-only verification", () => {
  test("pins discovery and every Bin state read to one block", async () => {
    const { fetchImpl, calls } = rpcFetch({ logs: [initializeLog()], poolKey: encodedPoolKey(), nextBin: 0 });
    const status = await readBnbInfinityDeploymentStatus({ fetchImpl, discoveryLookbackBlocks: 100 });
    expect(status.chainId).toBe(56);
    expect(status.pinnedBlock).toBe("4660");
    expect(status.pinnedBlockTag).toBe(PIN);
    expect(status.binPoolCount).toBe(1);
    expect(status.routerWiringVerified).toBe(true);
    expect(status.routerWiring.vault.matches).toBe(true);
    expect(status.routerWiring.clPoolManager.matches).toBe(true);
    expect(status.routerWiring.binPoolManager.matches).toBe(true);
    expect(status.binPoolsContainingBtcToken[0].poolId).toBe(POOL_ID);
    expect(status.binPoolsContainingBtcToken[0].state.activeId).toBe(8388608);
    expect(status.binPoolsContainingBtcToken[0].state.reserveXSampled).toBe("1000000");
    expect(status.binPoolsContainingBtcToken[0].state.reserveYSampled).toBe("2000000");
    expect(status.binPoolsContainingBtcToken[0].state.vaultCustody.currency0.balanceRaw).toBe("9000000");
    expect(status.binPoolsContainingBtcToken[0].state.vaultCustody.currency1.balanceRaw).toBe("9000000");
    expect(status.binPoolsContainingBtcToken[0].state.vaultCustody.currency0CoversSampledBinReserve).toBe(true);
    expect(status.binPoolsContainingBtcToken[0].state.vaultCustody.currency1CoversSampledBinReserve).toBe(true);
    expect(status.binPoolsContainingBtcToken[0].state.vaultCustody.binPoolManagerCurrency0.reserveRaw).toBe("9000000");
    expect(status.binPoolsContainingBtcToken[0].state.vaultCustody.binPoolManagerCurrency1.reserveRaw).toBe("9000000");
    expect(status.binPoolsContainingBtcToken[0].state.vaultCustody.managerCurrency0CoversSampledBinReserve).toBe(true);
    expect(status.binPoolsContainingBtcToken[0].state.vaultCustody.managerCurrency1CoversSampledBinReserve).toBe(true);
    expect(status.binPoolsContainingBtcToken[0].state.vaultCustody.note).toContain("aggregate across all its pools");
    expect(status.binPoolsContainingBtcToken[0].state.sampleComplete).toBe(true);
    expect(status.binQuoteVerified).toBe(false);
    expect(status.poolDiscoveryStatus).toBe("incomplete-lookback");
    expect(status.tradingEnabled).toBe(false);
    for (const call of calls.filter(item => item.method === "eth_call")) {
      expect(call.params[1]).toBe(PIN);
    }
    for (const call of calls.filter(item => item.method === "eth_getCode")) {
      expect(call.params[1]).toBe(PIN);
    }
    const logCall = calls.find(item => item.method === "eth_getLogs");
    expect(logCall.params[0].toBlock).toBe(PIN);
    expect(logCall.params[0].topics[0]).toBe("0xddfde5903015c0eb1671976c6c8f760f1328bec57f15286b6bdab2f955cab9c9");
  });

  test("fails router wiring verification when a manager getter points elsewhere", async () => {
    const { fetchImpl } = rpcFetch({ routerBinPoolManager: WBNB });
    const status = await readBnbInfinityDeploymentStatus({ fetchImpl, discoveryLookbackBlocks: 100 });
    expect(status.routerWiringVerified).toBe(false);
    expect(status.routerWiring.binPoolManager.matches).toBe(false);
    expect(status.tradingEnabled).toBe(false);
  });

  test("fails closed but reports the remaining Router getters when one getter reverts", async () => {
    const { fetchImpl } = rpcFetch({ failedRouterGetter: "0xfbfa77cf" });
    const status = await readBnbInfinityDeploymentStatus({ fetchImpl, discoveryLookbackBlocks: 100 });
    expect(status.routerWiringVerified).toBe(false);
    expect(status.routerWiring.vault.actual).toBe(null);
    expect(status.routerWiring.vault.matches).toBe(false);
    expect(status.routerWiring.vault.readError).toBe("getter-call-failed");
    expect(status.routerWiring.clPoolManager.matches).toBe(true);
    expect(status.routerWiring.binPoolManager.matches).toBe(true);
    expect(status.tradingEnabled).toBe(false);
  });

  test("stops at PancakeSwap's zero no-next-bin sentinel", async () => {
    const { fetchImpl } = rpcFetch({ logs: [initializeLog()], poolKey: encodedPoolKey(), nextBin: 0 });
    const status = await readBnbInfinityDeploymentStatus({ fetchImpl, discoveryLookbackBlocks: 100 });
    const state = status.binPoolsContainingBtcToken[0].state;
    expect(state.sampledBinCount).toBe(1);
    expect(state.sampleComplete).toBe(true);
    expect(state.directionStatus.towardY.complete).toBe(true);
    expect(state.directionStatus.towardX.complete).toBe(true);
  });

  test("stops at PancakeSwap's 0xffffff no-next-bin sentinel", async () => {
    const { fetchImpl, calls } = rpcFetch({ logs: [initializeLog()], poolKey: encodedPoolKey(), nextBin: 0xffffff });
    const status = await readBnbInfinityDeploymentStatus({ fetchImpl, discoveryLookbackBlocks: 100 });
    expect(status.binPoolsContainingBtcToken[0].state.sampledBinCount).toBe(1);
    expect(status.binPoolsContainingBtcToken[0].state.sampleComplete).toBe(true);
    expect(status.binPoolsContainingBtcToken[0].state.directionStatus.towardY.complete).toBe(true);
    expect(status.binPoolsContainingBtcToken[0].state.directionStatus.towardX.complete).toBe(true);
    const binReads = calls.filter(item => item.method === "eth_call" && item.params[0].data.startsWith("0x4580c3c5"));
    expect(binReads).toHaveLength(1);
  });

  test("does not claim Vault custody covers sampled reserves when the global balance is too small", async () => {
    const { fetchImpl } = rpcFetch({ logs: [initializeLog()], poolKey: encodedPoolKey(), vaultBalance: 100000 });
    const status = await readBnbInfinityDeploymentStatus({ fetchImpl, discoveryLookbackBlocks: 100 });
    const custody = status.binPoolsContainingBtcToken[0].state.vaultCustody;
    expect(custody.currency0CoversSampledBinReserve).toBe(false);
    expect(custody.currency1CoversSampledBinReserve).toBe(false);
    expect(custody.managerCurrency0CoversSampledBinReserve).toBe(false);
    expect(custody.managerCurrency1CoversSampledBinReserve).toBe(false);
    expect(status.liquidityVerified).toBe(false);
    expect(status.tradingEnabled).toBe(false);
  });

  test("returns no Bin pools without a matching initialized BTC PoolKey", async () => {
    const { fetchImpl } = rpcFetch({ logs: [initializeLog()] });
    const status = await readBnbInfinityDeploymentStatus({ fetchImpl, discoveryLookbackBlocks: 100 });
    expect(status.binPoolCount).toBe(0);
    expect(status.binLiquidityVerified).toBe(false);
    expect(status.quoteVerified).toBe(false);
  });

  test("ignores logs that are not the Bin Initialize event", async () => {
    const badLog = { ...initializeLog(), topics: ["0x" + "00".repeat(32), ...initializeLog().topics.slice(1)] };
    const { fetchImpl } = rpcFetch({ logs: [badLog], poolKey: encodedPoolKey() });
    const status = await readBnbInfinityDeploymentStatus({ fetchImpl, discoveryLookbackBlocks: 100 });
    expect(status.binPoolCount).toBe(0);
    expect(status.binLiquidityVerified).toBe(false);
  });


  test("uses the dedicated BNB historical logs RPC and splits provider-limited ranges", async () => {
    const { fetchImpl, calls } = rpcFetch({
      logs: [initializeLog()], poolKey: encodedPoolKey(), rejectLogsAboveBlocks: 25
    });
    const status = await readBnbInfinityDeploymentStatus({
      rpcUrl: "https://general.example",
      logsRpcUrl: "https://logs.example",
      fetchImpl,
      discoveryLookbackBlocks: 100
    });
    expect(status.binPoolCount).toBe(1);
    const logCalls = calls.filter(item => item.method === "eth_getLogs");
    expect(logCalls.length).toBeGreaterThan(1);
    expect(logCalls.every(item => item.__url === "https://logs.example")).toBe(true);
    expect(logCalls.some(item => Number(BigInt(item.params[0].toBlock) - BigInt(item.params[0].fromBlock) + 1n) > 25)).toBe(true);
    expect(logCalls.filter(item => Number(BigInt(item.params[0].toBlock) - BigInt(item.params[0].fromBlock) + 1n) <= 25).length).toBeGreaterThan(1);
    expect(calls.some(item => item.method === "eth_getBlockByNumber" && item.__url === "https://general.example")).toBe(true);
  });

  test("rejects a dedicated historical logs RPC connected to the wrong chain", async () => {
    const { fetchImpl } = rpcFetch({ logsChainId: "0x61" });
    await expect(readBnbInfinityDeploymentStatus({
      rpcUrl: "https://general.example",
      logsRpcUrl: "https://logs.example",
      fetchImpl
    })).rejects.toThrow("historical logs RPC endpoint is not BNB Smart Chain Mainnet");
  });

  test("rejects a non-BNB chain", async () => {
    const { fetchImpl } = rpcFetch({ chainId: "0x61" });
    await expect(readBnbInfinityDeploymentStatus({ fetchImpl })).rejects.toThrow("chain ID 56");
  });

  test("requires HTTPS RPC", async () => {
    await expect(readBnbInfinityDeploymentStatus({ rpcUrl: "http://example.invalid" })).rejects.toThrow("HTTPS");
  });

  test("rejects an invalid discovery range", async () => {
    await expect(readBnbInfinityDeploymentStatus({ discoveryLookbackBlocks: 0 })).rejects.toThrow("positive safe integer");
  });
});
