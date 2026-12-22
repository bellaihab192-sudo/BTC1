import { describe, expect, test } from "bun:test";
import { BNB_INFINITY_CONTRACTS, readBnbInfinityDeploymentStatus } from "./bnb-infinity-verification.js";

function rpcFetch({ chainId = "0x38", block = "0x1234", missing = [] } = {}) {
  return async (_url, init) => {
    const request = JSON.parse(init.body);
    let result;
    if (request.method === "eth_chainId") result = chainId;
    else if (request.method === "eth_blockNumber") result = block;
    else if (request.method === "eth_getLogs") result = [];\n    else if (request.method === "eth_getCode") {
      const address = request.params[0].toLowerCase();
      const absent = missing.some(item => item.toLowerCase() === address);
      result = absent ? "0x" : "0x60016000";
    } else throw new Error("unexpected method");
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  };
}

describe("BNB Mainnet PancakeSwap Infinity deployment verifier", () => {
  test("checks token, router, vault and both PoolManagers on chain 56", async () => {
    const status = await readBnbInfinityDeploymentStatus({ fetchImpl: rpcFetch() });
    expect(status.chainId).toBe(56);
    expect(status.allContractsDeployed).toBe(true);
    expect(Object.keys(status.contracts)).toEqual([
      "btcToken", "universalRouter", "vault", "clPoolManager", "binPoolManager"
    ]);
    expect(status.contracts.clPoolManager.address).toBe(BNB_INFINITY_CONTRACTS.clPoolManager);
    expect(status.clPoolCount).toBe(0);\n    expect(status.clDiscoveryWindow.complete).toBe(false);\n    expect(status.tradingEnabled).toBe(false);
    expect(status.liquidityVerified).toBe(false);
  });

  test("rejects a non-BNB chain", async () => {
    await expect(readBnbInfinityDeploymentStatus({
      fetchImpl: rpcFetch({ chainId: "0x61" })
    })).rejects.toThrow("chain ID 56");
  });

  test("reports missing bytecode without claiming deployment", async () => {
    const status = await readBnbInfinityDeploymentStatus({
      fetchImpl: rpcFetch({ missing: [BNB_INFINITY_CONTRACTS.binPoolManager] })
    });
    expect(status.allContractsDeployed).toBe(false);
    expect(status.missingContracts).toContain("binPoolManager");
  });

  test("requires HTTPS RPC", async () => {
    await expect(readBnbInfinityDeploymentStatus({
      rpcUrl: "http://example.invalid"
    })).rejects.toThrow("HTTPS");
  });
});
