import { describe, expect, test } from "bun:test";
import { buildBtcBinInitializeFilters, decodeBinInitializeLog, isLogsRpcRateLimitedError, isPermanentLogsRpcError, shouldFallbackToGeneralLogsRpc } from "./bnb-bin-pool-indexer.js";

const MANAGER = "0xc697d2898e0d09264376196696c51d7abbbaa4a9";
const BTC = "0x5542ba9116f2888615be7be1f082d712896ef047";
const WBNB = "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c";
const TOPIC = "0xddfde5903015c0eb1671976c6c8f760f1328bec57f15286b6bdab2f955cab9c9";

function word(value) {
  return BigInt(value).toString(16).padStart(64, "0");
}
function addressTopic(value) {
  return "0x" + value.slice(2).toLowerCase().padStart(64, "0");
}
function sampleLog(overrides = {}) {
  return {
    address: MANAGER,
    topics: [TOPIC, "0x" + "ab".repeat(32), addressTopic(BTC), addressTopic(WBNB)],
    data: "0x" + word(0) + word(2500) + word(1) + word(8388608),
    blockNumber: "0x2d00000",
    blockHash: "0x" + "11".repeat(32),
    transactionHash: "0x" + "22".repeat(32),
    logIndex: "0x0",
    ...overrides
  };
}

describe("BNB logs RPC failure handling", () => {
  test("pauses on permanent archive/log endpoint denial and rate limiting", () => {
    expect(isPermanentLogsRpcError(new Error("BNB RPC returned HTTP 401"))).toBe(true);
    expect(isPermanentLogsRpcError(new Error("BNB RPC returned HTTP 403"))).toBe(true);
    expect(isPermanentLogsRpcError(new Error("BNB RPC returned HTTP 429"))).toBe(false);
    expect(isLogsRpcRateLimitedError(new Error("BNB RPC returned HTTP 429"))).toBe(true);
    expect(isLogsRpcRateLimitedError(new Error("BNB RPC returned HTTP 401"))).toBe(false);
    expect(isPermanentLogsRpcError(new Error("minimum eth_getLogs range rejected by BNB RPC: HTTP 413"))).toBe(true);
    expect(isPermanentLogsRpcError(new Error("HTTP 413 on a wide eth_getLogs range"))).toBe(false);
    expect(isPermanentLogsRpcError(new Error('eth_getLogs RPC error {"code":-32005,"message":"limit exceeded"}'))).toBe(false);
    expect(isPermanentLogsRpcError(new Error("limit exceeded"))).toBe(false);
    expect(isPermanentLogsRpcError(new Error("Archive requests require a personal token"))).toBe(true);
    expect(isPermanentLogsRpcError(new Error("BNB RPC returned HTTP 502"))).toBe(false);
  });
});

describe("BTC-filtered BNB Bin history scans", () => {
  test("queries both indexed currency positions for only the official BTC token", () => {
    const [currency0, currency1] = buildBtcBinInitializeFilters(47214308n, 47216307n);
    expect(currency0).toMatchObject({
      address: MANAGER,
      topics: [TOPIC, null, addressTopic(BTC)],
      fromBlock: "0x2d06ee4",
      toBlock: "0x2d076b3"
    });
    expect(currency1).toMatchObject({
      address: MANAGER,
      topics: [TOPIC, null, null, addressTopic(BTC)],
      fromBlock: "0x2d06ee4",
      toBlock: "0x2d076b3"
    });
  });
});

describe("resumable BNB Bin Initialize event decoding", () => {
  test("decodes and retains only the designated BTC token pools", () => {
    const decoded = decodeBinInitializeLog(sampleLog());
    expect(decoded).toMatchObject({
      poolId: "0x" + "ab".repeat(32),
      currency0: BTC,
      currency1: WBNB,
      hooks: "0x" + "00".repeat(20),
      fee: "2500",
      activeId: 8388608,
      blockNumber: String(0x2d00000),
      logIndex: 0
    });
    expect(decoded.parameters).toBe("0x" + word(1));
  });

  test("ignores other contracts, topics, and pools without the BTC token", () => {
    expect(decodeBinInitializeLog(sampleLog({ address: WBNB }))).toBeNull();
    expect(decodeBinInitializeLog(sampleLog({ topics: ["0x" + "00".repeat(32), ...sampleLog().topics.slice(1)] }))).toBeNull();
    expect(decodeBinInitializeLog(sampleLog({
      topics: [TOPIC, sampleLog().topics[1], addressTopic(WBNB), addressTopic("0x0000000000000000000000000000000000000001")]
    }))).toBeNull();
  });

  test("rejects malformed block identity instead of persisting an unverifiable log", () => {
    expect(() => decodeBinInitializeLog(sampleLog({ blockHash: "0x1234" }))).toThrow("identity or fields are invalid");
  });
});


describe("BNB historical logs RPC fallback", () => {
  test("falls back to the general Mainnet RPC only when a distinct logs RPC is rate limited", () => {
    const limited = new Error("BNB RPC eth_getLogs returned HTTP 429");
    expect(shouldFallbackToGeneralLogsRpc(limited, "https://logs.example", "https://general.example")).toBe(true);
    expect(shouldFallbackToGeneralLogsRpc(new Error('BNB RPC eth_getLogs error {"code":-32005,"message":"limit exceeded"}'), "https://logs.example", "https://general.example")).toBe(true);
    expect(shouldFallbackToGeneralLogsRpc(limited, "https://same.example", "https://same.example")).toBe(false);
    expect(shouldFallbackToGeneralLogsRpc(new Error("BNB RPC eth_getLogs returned HTTP 403"), "https://logs.example", "https://general.example")).toBe(false);
  });
});
