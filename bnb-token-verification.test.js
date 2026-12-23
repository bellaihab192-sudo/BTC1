import { describe, expect, test } from "bun:test";
import { readBnbTokenStatus } from "./bnb-token-verification.js";

function word(value) { return BigInt(value).toString(16).padStart(64, "0"); }
function abiString(value) {
  const bytes = [...new TextEncoder().encode(value)].map(x => x.toString(16).padStart(2, "0")).join("");
  const padded = bytes.padEnd(Math.ceil(bytes.length / 64) * 64, "0");
  return "0x" + word(32) + word(bytes.length / 2) + padded;
}
function rpcFetch(results) {
  return async (_url, init) => {
    const request = JSON.parse(init.body);
    const result = results[request.method + ":" + (request.params?.[0]?.data || "")];
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  };
}

describe("BNB Mainnet BTC token read-only verification", () => {
  test("reads chain, deployed code and BEP-20 metadata without signing", async () => {
    const fetchImpl = rpcFetch({
      "eth_chainId:": "0x38",
      "eth_blockNumber:": "0x1234",
      "eth_getCode:": "0x60016000",
      "eth_call:0x06fdde03": abiString("Bitcoin"),
      "eth_call:0x95d89b41": abiString("BTC"),
      "eth_call:0x313ce567": "0x" + word(8),
      "eth_call:0x18160ddd": "0x" + word(2100000000000000n)
    });
    const status = await readBnbTokenStatus({ fetchImpl });
    expect(status.chainId).toBe(56);
    expect(status.contractAddress).toBe("0x5542ba9116f2888615be7be1f082d712896ef047");
    expect(status.tokenIdentityMatches).toBe(true);
    expect(status.name).toBe("Bitcoin");
    expect(status.symbol).toBe("BTC");
    expect(status.decimals).toBe(8);
    expect(status.totalSupplyBaseUnits).toBe("2100000000000000");
    expect(status.tradingEnabled).toBe(false);
    expect(status.poolVerified).toBe(false);
    expect(status.sourceVerified).toBe(null);
  });

  test("rejects RPC endpoints on any chain other than BNB Mainnet", async () => {
    const fetchImpl = rpcFetch({ "eth_chainId:": "0x61" });
    await expect(readBnbTokenStatus({ fetchImpl })).rejects.toThrow("chain ID 56");
  });

  test("accepts owner-designated BTC symbol with a live name and decimal precision", async () => {
    const fetchImpl = rpcFetch({
      "eth_chainId:": "0x38",
      "eth_blockNumber:": "0x1234",
      "eth_getCode:": "0x60016000",
      "eth_call:0x06fdde03": abiString("Bitcoin Mainnet"),
      "eth_call:0x95d89b41": abiString("BTC"),
      "eth_call:0x313ce567": "0x" + word(18),
      "eth_call:0x18160ddd": "0x" + word(21000000000000000000000000n)
    });
    const status = await readBnbTokenStatus({ fetchImpl });
    expect(status.name).toBe("Bitcoin Mainnet");
    expect(status.symbol).toBe("BTC");
    expect(status.decimals).toBe(18);
    expect(status.tokenIdentityMatches).toBe(true);
  });

  test("does not claim BTC identity when the owner-designated contract reports another symbol", async () => {
    const fetchImpl = rpcFetch({
      "eth_chainId:": "0x38",
      "eth_blockNumber:": "0x1234",
      "eth_getCode:": "0x60016000",
      "eth_call:0x06fdde03": abiString("Bitcoin"),
      "eth_call:0x95d89b41": abiString("OTHER"),
      "eth_call:0x313ce567": "0x" + word(8),
      "eth_call:0x18160ddd": "0x" + word(1000)
    });
    const status = await readBnbTokenStatus({ fetchImpl });
    expect(status.tokenIdentityMatches).toBe(false);
    expect(status.identityMismatchReason).toContain("symbol BTC");
  });

  test("rejects a missing contract", async () => {
    const fetchImpl = rpcFetch({
      "eth_chainId:": "0x38",
      "eth_blockNumber:": "0x1234",
      "eth_getCode:": "0x"
    });
    await expect(readBnbTokenStatus({ fetchImpl })).rejects.toThrow("no deployed contract code");
  });

  test("rejects non-HTTPS RPC URLs", async () => {
    await expect(readBnbTokenStatus({ rpcUrl: "http://example.invalid" })).rejects.toThrow("HTTPS");
  });
});
