import { describe, expect, test } from "bun:test";
import { preparePancakeV2CreatePair } from "./pancakeswap-v2-pair-creation.js";

const TOKEN_A = "0x5542ba9116f2888615be7be1f082d712896ef047";
const TOKEN_B = "0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c";
const WALLET = "0x1234567890123456789012345678901234567890";
const FACTORY = "0xca143ce32fe78f1f7019d7d551a6402fc5350c73";
const ZERO_WORD = "0x" + "0".repeat(64);
const word = value => BigInt(value).toString(16).padStart(64, "0");

function mockRpc({ chainId = "0x38", pair = ZERO_WORD, gas = "0x186a0" } = {}) {
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const req = JSON.parse(init.body);
    calls.push(req);
    let result;
    if (req.method === "eth_chainId") result = chainId;
    else if (req.method === "eth_blockNumber") result = "0x123456";
    else if (req.method === "eth_getCode") result = "0x60016000";
    else if (req.method === "eth_call" && req.params[0].data.startsWith("0xe6a43905")) result = pair;
    else if (req.method === "eth_estimateGas") result = gas;
    else throw new Error("unexpected RPC method " + req.method);
    return Response.json({ jsonrpc: "2.0", id: req.id, result });
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

describe("PancakeSwap V2 unsigned Pair creation", () => {
  test("prepares an unsigned createPair transaction and never broadcasts", async () => {
    const fetchImpl = mockRpc();
    const result = await preparePancakeV2CreatePair({
      tokenA: TOKEN_A, tokenB: TOKEN_B, from: WALLET,
      rpcUrl: "https://rpc.example", fetchImpl
    });
    expect(result.chainId).toBe(56);
    expect(result.factory).toBe(FACTORY);
    expect(result.transaction.to).toBe(FACTORY);
    expect(result.transaction.from).toBe(WALLET);
    expect(result.transaction.data).toBe(
      "0xc9c65396" + TOKEN_A.slice(2).toLowerCase().padStart(64, "0") +
      TOKEN_B.slice(2).toLowerCase().padStart(64, "0")
    );
    expect(result.transaction.value).toBe("0x0");
    expect(result.transaction.gas).toBe("0x1d4c0");
    expect(result.signed).toBe(false);
    expect(result.broadcast).toBe(false);
    expect(result.tradingEnabled).toBe(false);
    expect(fetchImpl.calls.some(call => call.method === "eth_sendRawTransaction")).toBe(false);
  });

  test("rejects networks other than BNB Mainnet", async () => {
    await expect(preparePancakeV2CreatePair({
      tokenA: TOKEN_A, tokenB: TOKEN_B, from: WALLET,
      rpcUrl: "https://rpc.example", fetchImpl: mockRpc({ chainId: "0x61" })
    })).rejects.toThrow("BNB Mainnet");
  });

  test("rejects an existing Pair rather than preparing a duplicate", async () => {
    const existing = "0x" + "0".repeat(24) + "abcdefabcdefabcdefabcdefabcdefabcdefabcd";
    const result = await preparePancakeV2CreatePair({
      tokenA: TOKEN_A, tokenB: TOKEN_B, from: WALLET,
      rpcUrl: "https://rpc.example", fetchImpl: mockRpc({ pair: existing })
    });
    expect(result.existingPair).toBe("0x" + existing.slice(-40));
    expect(result.alreadyExists).toBe(true);
    expect(result.transaction).toBeNull();
    expect(result.signed).toBe(false);
    expect(result.broadcast).toBe(false);
    expect(result.tradingEnabled).toBe(false);
  });

  test("rejects identical, zero, and malformed token addresses before RPC", async () => {
    const fetchImpl = mockRpc();
    await expect(preparePancakeV2CreatePair({
      tokenA: TOKEN_A, tokenB: TOKEN_A, from: WALLET,
      rpcUrl: "https://rpc.example", fetchImpl
    })).rejects.toThrow("different addresses");
    await expect(preparePancakeV2CreatePair({
      tokenA: "0x" + "0".repeat(40), tokenB: TOKEN_B, from: WALLET,
      rpcUrl: "https://rpc.example", fetchImpl
    })).rejects.toThrow("zero address");
    await expect(preparePancakeV2CreatePair({
      tokenA: "not-an-address", tokenB: TOKEN_B, from: WALLET,
      rpcUrl: "https://rpc.example", fetchImpl
    })).rejects.toThrow("20-byte EVM address");
    expect(fetchImpl.calls).toHaveLength(0);
  });

  test("requires deployed token contracts and valid factory code", async () => {
    const missingToken = async (_url, init) => {
      const req = JSON.parse(init.body);
      let result = req.method === "eth_chainId" ? "0x38"
        : req.method === "eth_blockNumber" ? "0x123456"
        : req.method === "eth_getCode" && req.params[0].toLowerCase() === TOKEN_B.toLowerCase() ? "0x"
        : req.method === "eth_getCode" ? "0x6001"
        : ZERO_WORD;
      return Response.json({ jsonrpc: "2.0", id: req.id, result });
    };
    await expect(preparePancakeV2CreatePair({
      tokenA: TOKEN_A, tokenB: TOKEN_B, from: WALLET,
      rpcUrl: "https://rpc.example", fetchImpl: missingToken
    })).rejects.toThrow("tokenB has no contract code");
  });
});
