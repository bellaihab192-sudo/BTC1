import { describe, expect, test } from "bun:test";
import { readConfiguredPancakeV2Pair, CONFIGURED_PANCAKESWAP_V2_PAIR } from "./pancakeswap-v2-configured-pair.js";

const TOKEN0 = "0x5542ba9116f2888615be7be1f082d712896ef047";
const TOKEN1 = "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c";
const FACTORY = "0xca143ce32fe78f1f7019d7d551a6402fc5350c73";
const addressWord = value => value.slice(2).toLowerCase().padStart(64, "0");
const uintWord = value => BigInt(value).toString(16).padStart(64, "0");
function mockRpc({ reserve0 = 100n, reserve1 = 200n, balance0 = reserve0, balance1 = reserve1, chainId = "0x38" } = {}) {
  return async (_url, init) => {
    const req = JSON.parse(init.body);
    const data = req.params?.[0]?.data || "";
    let result = "0x60016000";
    if (req.method === "eth_chainId") result = chainId;
    else if (req.method === "eth_blockNumber") result = "0x1234";
    else if (req.method === "eth_call" && data === "0xc45a0155") result = "0x" + addressWord(FACTORY);
    else if (req.method === "eth_call" && data === "0x0dfe1681") result = "0x" + addressWord(TOKEN0);
    else if (req.method === "eth_call" && data === "0xd21220a7") result = "0x" + addressWord(TOKEN1);
    else if (req.method === "eth_call" && data === "0x0902f1ac") result = "0x" + uintWord(reserve0) + uintWord(reserve1) + uintWord(0);
    else if (req.method === "eth_call" && data.startsWith("0xe6a43905")) result = "0x" + addressWord(CONFIGURED_PANCAKESWAP_V2_PAIR);
    else if (req.method === "eth_call" && data === "0x313ce567") result = "0x" + uintWord(18);
    else if (req.method === "eth_call" && data.startsWith("0x70a08231")) {
      const is0 = String(req.params[0].to).toLowerCase() === TOKEN0;
      result = "0x" + uintWord(is0 ? balance0 : balance1);
    }
    return Response.json({ jsonrpc: "2.0", id: req.id, result });
  };
}
describe("configured PancakeSwap V2 Pair verification", () => {
  test("verifies factory, BTC/WBNB token identities, reserves and actual balances at one block", async () => {
    const status = await readConfiguredPancakeV2Pair({ rpcUrl: "https://rpc.example", fetchImpl: mockRpc() });
    expect(status.pair).toBe(CONFIGURED_PANCAKESWAP_V2_PAIR);
    expect(status.pairContractVerified).toBe(true);
    expect(status.liquidityVerified).toBe(true);
    expect(status.blockNumber).toBe("4660");
    expect(status.tradingEnabled).toBe(false);
  });
  test("does not mark a pair liquid when reserves are zero", async () => {
    const status = await readConfiguredPancakeV2Pair({ rpcUrl: "https://rpc.example", fetchImpl: mockRpc({ reserve0: 0n, reserve1: 0n, balance0: 0n, balance1: 0n }) });
    expect(status.pairContractVerified).toBe(true);
    expect(status.liquidityVerified).toBe(false);
  });
  test("keeps liquidity verified when actual token balances exceed recorded reserves", async () => {
    const status = await readConfiguredPancakeV2Pair({
      rpcUrl: "https://rpc.example",
      fetchImpl: mockRpc({ reserve0: 100n, reserve1: 200n, balance0: 101n, balance1: 205n })
    });
    expect(status.pairContractVerified).toBe(true);
    expect(status.balancesCoverReserves).toBe(true);
    expect(status.liquidityVerified).toBe(true);
    expect(status.tradingEnabled).toBe(false);
  });
  test("does not verify liquidity when either token balance is below its recorded reserve", async () => {
    const status = await readConfiguredPancakeV2Pair({
      rpcUrl: "https://rpc.example",
      fetchImpl: mockRpc({ reserve0: 100n, reserve1: 200n, balance0: 99n, balance1: 205n })
    });
    expect(status.pairContractVerified).toBe(true);
    expect(status.balancesCoverReserves).toBe(false);
    expect(status.liquidityVerified).toBe(false);
    expect(status.tradingEnabled).toBe(false);
  });
  test("fails closed outside BNB Mainnet", async () => {
    await expect(readConfiguredPancakeV2Pair({ rpcUrl: "https://rpc.example", fetchImpl: mockRpc({ chainId: "0x61" }) })).rejects.toThrow("BNB Mainnet");
  });
});
